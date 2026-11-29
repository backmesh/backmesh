// The automatic caches' loopback server, started by runner-job with the
// restorer, before the runner: one process over the job's cache token, with
// sccache's WebDAV storage on 127.0.0.1:4230, for the image's rustc wrapper
// (runner/rustc-wrapper.sh), and BuildKit's registry cache on :4231, for
// the image's `docker` (registry.ts). A read looks under the own, then the
// base, then the default ref; a write is answered at once, spooled to disk
// and uploaded to own in the background, once the token is ready. Each
// request reads the token file again. TERM stops it: it drains the uploads,
// for up to DRAIN_MS, logs its counts and exits.
import { createWriteStream, openAsBlob } from 'node:fs';
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { ReadyFile } from '../format.js';
import { openStore, read, type Store } from '../store.js';
import { registry } from './registry.js';

export const PORTS = { sccache: 4230, docker: 4231 };
const UPLOADS = 8;
const DRAIN_MS = 240_000;
// A read past this is a miss: a stalled one would hold rustc. A store
// that's slow but answers within it costs a compile up to this much on each
// read, as only failed or stalled reads count towards the break.
const READ_MS = 10_000;
// How long `must` waits for a token file that isn't ready.
const MUST_WAIT_MS = 30_000;
// After this many reads in a row fail or stall, the job reads no more.
const BREAK_AFTER = 5;
// The disk the spool leaves free; a write that would take more is dropped.
const FREE_MIN = 2e9;
// A hit on own's object older than this writes it again, so the sweep's
// 7 days count from its last use.
export const RENEW_MS = 3 * 24 * 3_600_000;

export interface Stats {
  hits: number;
  misses: number;
  bytesRead: number;
  writes: number;
  bytesWritten: number;
  dropped: number;
  errors: number;
}
const newStats = (): Stats => ({
  hits: 0,
  misses: 0,
  bytesRead: 0,
  writes: 0,
  bytesWritten: 0,
  dropped: 0,
  errors: 0,
});

// The summary line the job-completed hook prints.
export const statsLine = (kind: string, s: Stats) =>
  `backmesh cache: auto ${kind} ${s.hits} hits, ${s.misses} misses, ` +
  `${s.writes} written (${(s.bytesWritten / 1e6).toFixed(0)} MB)` +
  (s.dropped ? `, ${s.dropped} dropped` : '') +
  (s.errors ? `, ${s.errors} errors` : '');

// What a kind's handler shares with the others.
export interface Ctx {
  stats: Stats;
  // The token file while it's ready; `waitMs` waits that long for a pending
  // one.
  ready(waitMs?: number): Promise<ReadyFile | undefined>;
  // `f` on a store whose requests end if `f` takes over `ms`, a body `f`
  // returns unread left to stream: undefined when it fails or stalls, and at
  // once after BREAK_AFTER of those in a row. `f` returns undefined for a
  // missing object.
  lookup<T>(ms: number, f: (s: Store) => Promise<T>): Promise<T | undefined>;
  // `f`, for a read the build fails without, past the break and with the
  // store's own retries and limits, on the last ready token while the file
  // isn't ready.
  must<T>(f: (s: Store) => Promise<T>): Promise<T>;
  // A new spool file's path.
  newFile(): string;
  // The request's body in a new spool file, or appended to `file`, and the
  // file's size; undefined, with the body read and dropped, when nothing
  // can be written (an off token, a read-only ref) or the disk is short.
  spool(
    req: IncomingMessage,
    file?: string,
  ): Promise<{ file: string; size: number } | undefined>;
  // Whether the spool can take `size` bytes and leave the disk's floor free.
  room(size: number): Promise<boolean>;
  // Writes `body` to `key` under own again, uncounted, if the disk has room.
  renew(key: string, body: Buffer): Promise<void>;
  // Queues `file` for `key` under own, and removes it once done.
  upload(
    key: string,
    file: string,
    size: number,
    done?: (ok: boolean) => void,
  ): void;
  // Run once the uploads drain at the end, to queue what must land last.
  last(f: () => Promise<void>): void;
  warn(msg: string, path: string, error: unknown): void;
}

// A missing object: 404, or 403 where the token can't list.
export const missing = (error: unknown) => /: 40[34]\b/.test(String(error));
// The object under the first of `at` that has it.
export async function find(s: Store, at: readonly string[], key: string) {
  for (const ref of new Set(at))
    try {
      return { ref, res: await s.get(`${ref}${key}`) };
    } catch (error) {
      if (!missing(error)) throw error;
    }
  return undefined;
}

// sccache's WebDAV storage: `sccache/<path>`.
function webdav(c: Ctx): RequestListener {
  // The job's writes by path: their size, and their spool file until the
  // upload is done. It also answers OpenDAL's read-back (PROPFIND).
  const written = new Map<string, { size: number; file?: string }>();
  // sccache's startup check, `.sccache_check`, answered here, a miss
  // before its write: sccache reads it, then writes it, and fails the build
  // when its server's start waits on a slow store.
  const checks = new Map<string, Buffer>();
  async function get(path: string, head: boolean) {
    const mine = written.get(path)?.file;
    const data = mine && (await readFile(mine).catch(() => undefined));
    if (data) return data;
    const file = await c.ready();
    if (!file) return undefined;
    const { own, base, default: dflt } = file.prefixes;
    const key = `sccache/${path}`;
    return c.lookup(READ_MS, async (s) => {
      const found = await find(
        s,
        [own, base, dflt].filter(Boolean) as string[],
        key,
      );
      if (!found) return undefined;
      if (head) {
        await found.res.body?.cancel();
        return Buffer.alloc(0);
      }
      const body = Buffer.from(await found.res.arrayBuffer());
      const at = Date.parse(found.res.headers.get('last-modified') ?? '');
      if (found.ref === own && Date.now() - at > RENEW_MS)
        await c.renew(key, body);
      return body;
    });
  }
  return async (req, res) => {
    const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname)
      .replace(/^\/+/, '')
      .replace(/\.\./g, '');
    const check = path.endsWith('.sccache_check');
    if (check && (req.method === 'GET' || req.method === 'HEAD')) {
      const data = checks.get(path);
      res.writeHead(data ? 200 : 404);
      return res.end(req.method === 'HEAD' ? undefined : data);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const data = await get(path, req.method === 'HEAD');
      if (data) {
        c.stats.hits++;
        c.stats.bytesRead += data.length;
        if (req.method === 'HEAD') res.writeHead(200);
        else res.writeHead(200, { 'content-length': data.length });
        return res.end(req.method === 'HEAD' ? undefined : data);
      }
      c.stats.misses++;
      res.writeHead(404);
      return res.end();
    }
    if (req.method === 'PUT') {
      if (check) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        checks.set(path, Buffer.concat(chunks));
      } else {
        // A write that fails is dropped: sccache carries on.
        const w: { size: number; file?: string } | undefined = await c
          .spool(req)
          .catch((error) => {
            c.stats.errors++;
            c.stats.dropped++;
            c.warn('sccache write failed', path, error);
            return undefined;
          });
        if (w && written.get(path)?.file) await rm(w.file!, { force: true });
        else if (w) {
          written.set(path, w);
          c.upload(`sccache/${path}`, w.file!, w.size, () => delete w.file);
        }
      }
      res.writeHead(201);
      return res.end();
    }
    // OpenDAL makes each parent directory before a write: an object store
    // has none, so every collection exists.
    if (req.method === 'MKCOL') {
      res.writeHead(201);
      return res.end();
    }
    // And reads a file's metadata back after writing it: the job's own
    // writes are the only files it answers for.
    if (req.method === 'PROPFIND') {
      const dir = !path || path.endsWith('/');
      const size = written.get(path)?.size;
      if (!dir && size === undefined) {
        res.writeHead(404);
        return res.end();
      }
      const prop = dir
        ? '<D:resourcetype><D:collection/></D:resourcetype>'
        : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength>`;
      res.writeHead(207, { 'content-type': 'application/xml' });
      return res.end(
        `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/${path}</D:href><D:propstat><D:prop>${prop}<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
      );
    }
    res.writeHead(405);
    res.end();
  };
}

type Kind = keyof typeof PORTS;
interface Serving {
  close: () => Promise<Record<Kind, Stats>>;
  ports: Record<Kind, number>;
}

// The tests' limits: the registry's (registry.ts) and the disk's floor.
export interface Limits {
  lookupMs?: number;
  idleMs?: number;
  freeMin?: number;
}

// `token` is the token file, `state` the restorer's directory. `storeOf`
// opens a store whose requests a signal ends.
export async function serve(
  token: string,
  state: string,
  ports: Record<Kind, number> = PORTS,
  storeOf = (tokens: () => Promise<ReadyFile>, signal?: AbortSignal): Store =>
    openStore(tokens, globalThis.fetch, signal),
  drainMs = DRAIN_MS,
  limits: Limits = {},
): Promise<Serving> {
  const { freeMin = FREE_MIN } = limits;
  const spoolDir = join(state, 'spool');
  await mkdir(spoolDir, { recursive: true });
  // The last ready token file, for `must`.
  let held: ReadyFile | undefined;
  const latest = async () => {
    const file = await read(token).catch(() => undefined);
    if (file?.state === 'ready') held = file;
    return file;
  };
  const readyWithin = async (waitMs: number) => {
    const until = Date.now() + waitMs;
    let file = await latest();
    while (file?.state === 'pending' && Date.now() < until) {
      await sleep(200);
      file = await latest();
    }
    return file?.state === 'ready' ? file : undefined;
  };
  const tokens = async () => {
    const file = await latest();
    if (file?.state !== 'ready') throw new Error('no cache token yet');
    return file;
  };
  const queue: (() => Promise<void>)[] = [];
  const lasts: (() => Promise<void>)[] = [];
  let seq = 0;
  const newFile = () => join(spoolDir, String(seq++));
  // Reads failed or stalled in a row, across the kinds.
  let broken = 0;
  let stopping = false;
  // The drain's end: the uploads still waiting are dropped, and those
  // running ended.
  const drained = new AbortController();
  const warn = (msg: string, path: string, error: unknown) =>
    console.log(
      JSON.stringify({ msg, path, error: String(error).slice(0, 300) }),
    );

  const lines = new Map<string, string>();
  const note = async (kind: Kind, s: Stats) => {
    const line = statsLine(kind, s);
    if (lines.get(kind) === line) return;
    lines.set(kind, line);
    const path = join(state, kind);
    await writeFile(`${path}.new`, `${line}\n`).catch(() => undefined);
    await rename(`${path}.new`, path).catch(() => undefined);
  };

  let active = 0;
  const idle: (() => void)[] = [];
  function pump() {
    while (active < UPLOADS && queue.length) {
      active++;
      void queue.shift()!().finally(() => {
        active--;
        pump();
        if (!active && !queue.length) idle.splice(0).forEach((f) => f());
      });
    }
  }

  const ctxOf = (kind: Kind): Ctx => {
    const stats = newStats();
    // An upload waits for a pending token while the job runs; a token
    // that's off, a ref with no own prefix, or the drain's end drops it.
    const send = async (
      key: string,
      file: string,
      size: number,
      count: boolean,
    ) => {
      let f = await latest();
      while (f?.state === 'pending' && !stopping) {
        await sleep(200);
        f = await latest();
      }
      const own = f?.state === 'ready' ? f.prefixes.own : undefined;
      if (!own || drained.signal.aborted) {
        stats.dropped++;
        return false;
      }
      await storeOf(tokens, drained.signal).put(
        `${own}${key}`,
        await openAsBlob(file),
      );
      if (count) {
        stats.writes++;
        stats.bytesWritten += size;
      }
      return true;
    };
    const queueUpload = (
      key: string,
      file: string,
      size: number,
      count: boolean,
      done?: (ok: boolean) => void,
    ) => {
      queue.push(async () => {
        let ok = false;
        try {
          ok = await send(key, file, size, count);
        } catch (error) {
          stats.errors++;
          if (count) stats.dropped++;
          warn(`${kind} upload failed`, key, error);
        } finally {
          // Reads go to the store before the file goes.
          done?.(ok);
          await rm(file, { force: true });
          void note(kind, stats);
        }
      });
      pump();
    };
    const roomFor = async (size: number) => {
      const { bavail, bsize } = await statfs(spoolDir);
      return bavail * bsize - size >= freeMin;
    };
    return {
      stats,
      ready: (waitMs = 0) => readyWithin(waitMs),
      async lookup(ms, f) {
        if (broken >= BREAK_AFTER) return undefined;
        const limit = new AbortController();
        const timer = setTimeout(() => limit.abort(), ms);
        try {
          const found = await f(storeOf(tokens, limit.signal));
          broken = 0;
          return found;
        } catch (error) {
          stats.errors++;
          if (++broken === BREAK_AFTER)
            warn(
              `${kind} reads stopped`,
              `${BREAK_AFTER} failed in a row`,
              error,
            );
          else warn(`${kind} read failed`, '', error);
          return undefined;
        } finally {
          clearTimeout(timer);
        }
      },
      must: (f) =>
        f(
          storeOf(async () => {
            const file = (await readyWithin(MUST_WAIT_MS)) ?? held;
            if (!file) throw new Error('no cache token');
            return file;
          }, drained.signal),
        ),
      newFile,
      room: roomFor,
      async spool(req, file = newFile()) {
        const f = await latest();
        const writable =
          f?.state === 'pending' || !!(f?.state === 'ready' && f.prefixes.own);
        const length = Number(req.headers['content-length'] ?? 0);
        if (!writable || !(await roomFor(length))) {
          req.resume();
          await new Promise((r) => req.once('end', r).once('error', r));
          await rm(file, { force: true });
          stats.dropped++;
          return undefined;
        }
        try {
          await pipeline(req, createWriteStream(file, { flags: 'a' }));
        } catch (error) {
          await rm(file, { force: true });
          throw error;
        }
        return { file, size: (await stat(file)).size };
      },
      async renew(key, body) {
        if (!(await roomFor(body.length))) return;
        const file = newFile();
        await writeFile(file, body);
        queueUpload(key, file, body.length, false);
      },
      upload: (key, file, size, done) =>
        queueUpload(key, file, size, true, done),
      last: (f) => void lasts.push(f),
      warn,
    };
  };

  const ctxs = { sccache: ctxOf('sccache'), docker: ctxOf('docker') };
  const handlers = {
    sccache: webdav(ctxs.sccache),
    docker: registry(ctxs.docker, limits),
  };
  const servers: Server[] = [];
  const bound = { ...ports };
  for (const kind of ['sccache', 'docker'] as const) {
    const c = ctxs[kind];
    const server = createServer(async (req, res) => {
      try {
        await handlers[kind](req, res);
      } catch (error) {
        // A write that failed to spool is dropped; the build carries on.
        c.stats.errors++;
        if (req.method !== 'GET' && req.method !== 'HEAD') c.stats.dropped++;
        c.warn(`${kind} ${req.method} failed`, req.url ?? '', error);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      } finally {
        void note(kind, c.stats);
      }
    });
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(ports[kind], '127.0.0.1', resolve),
    );
    bound[kind] = (server.address() as { port: number }).port;
    servers.push(server);
  }
  // The wrappers' sign that the storage answers: written once listening,
  // with the pid they check is alive.
  await writeFile(join(state, 'serving'), `${process.pid}\n`);
  return {
    ports: bound,
    async close() {
      await rm(join(state, 'serving'), { force: true });
      stopping = true;
      for (const s of servers) s.close();
      const end = new AbortController();
      const deadline = Date.now() + drainMs;
      const wait = (ms: number) =>
        Promise.race([
          new Promise<void>((r) =>
            active || queue.length ? idle.push(r) : r(),
          ),
          sleep(Math.max(ms, 0), undefined, { signal: end.signal }).catch(
            () => undefined,
          ),
        ]);
      // The uploads, then what must land after them, within the drain; then
      // a second for the uploads it ends.
      await wait(drainMs);
      for (const f of lasts) await f();
      await wait(deadline - Date.now());
      drained.abort();
      await wait(1_000);
      end.abort();
      await rm(spoolDir, { recursive: true, force: true });
      for (const kind of ['sccache', 'docker'] as const)
        if (lines.has(kind)) await note(kind, ctxs[kind].stats);
      return { sccache: ctxs.sccache.stats, docker: ctxs.docker.stats };
    },
  };
}
