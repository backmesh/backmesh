// The automatic caches' loopback server, started by runner-job with the
// restorer, before the runner: sccache's WebDAV storage on 127.0.0.1:4230,
// for the image's rustc wrapper (runner/rustc-wrapper.sh), over the job's
// cache token. A read looks under the own, then the base, then the default
// ref's `sccache/`; a write is answered at once, spooled to disk and
// uploaded to own in the background, once the token is ready. Each request
// reads the token file again. TERM stops it: it drains the uploads, for up
// to DRAIN_MS, logs its counts and exits.
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { ReadyFile } from '../format.js';
import { openStore, read, type Store } from '../store.js';

export const SCCACHE_PORT = 4230;
const DIR = 'sccache/';
const UPLOADS = 8;
const DRAIN_MS = 240_000;
// A read past this is a miss: a stalled one would hold rustc.
const READ_MS = 60_000;
// Spooled bytes past this are dropped, not queued.
const SPOOL_MAX = 4e9;

export interface Stats {
  hits: number;
  misses: number;
  bytesRead: number;
  writes: number;
  bytesWritten: number;
  dropped: number;
  errors: number;
}

// The summary line the job-completed hook prints.
export const statsLine = (s: Stats) =>
  `backmesh cache: auto sccache ${s.hits} hits, ${s.misses} misses, ` +
  `${s.writes} written (${(s.bytesWritten / 1e6).toFixed(0)} MB)` +
  (s.dropped ? `, ${s.dropped} dropped` : '') +
  (s.errors ? `, ${s.errors} errors` : '');

interface Serving {
  close: () => Promise<Stats>;
  port: number;
}

// `token` is the token file, `state` the restorer's directory. `storeOf`
// opens a store whose requests a signal ends.
export async function serve(
  token: string,
  state: string,
  port = SCCACHE_PORT,
  storeOf = (tokens: () => Promise<ReadyFile>, signal?: AbortSignal): Store =>
    openStore(tokens, globalThis.fetch, signal),
  drainMs = DRAIN_MS,
): Promise<Serving> {
  const spool = join(state, 'spool');
  await mkdir(spool, { recursive: true });
  const stats: Stats = {
    hits: 0,
    misses: 0,
    bytesRead: 0,
    writes: 0,
    bytesWritten: 0,
    dropped: 0,
    errors: 0,
  };
  const latest = () => read(token).catch(() => undefined);
  const ready = async () => {
    const file = await latest();
    return file?.state === 'ready' ? file : undefined;
  };
  const tokens = async () => {
    const file = await ready();
    if (!file) throw new Error('no cache token yet');
    return file;
  };
  // The job's writes by path: their size, and their spool file until the
  // upload is done. `written` also answers OpenDAL's read-back (PROPFIND).
  const written = new Map<string, { size: number; file?: string }>();
  const queue: string[] = [];
  let spooled = 0;
  let seq = 0;
  let stopping = false;
  // The drain's end: the uploads still waiting are dropped, and those
  // running ended.
  const drained = new AbortController();
  const over = () => drained.signal.aborted;

  const warn = (msg: string, path: string, error: unknown) =>
    console.log(
      JSON.stringify({ msg, path, error: String(error).slice(0, 300) }),
    );
  let summary = '';
  const note = async () => {
    const line = statsLine(stats);
    if (line === summary) return;
    summary = line;
    const path = join(state, 'sccache');
    await writeFile(`${path}.new`, `${line}\n`).catch(() => undefined);
    await rename(`${path}.new`, path).catch(() => undefined);
  };

  // An upload waits for a pending token while the job runs; a token that's
  // off, a ref with no own prefix, or the drain's end drops it.
  async function upload(path: string) {
    const w = written.get(path)!;
    try {
      let file = await latest();
      while (file?.state === 'pending' && !stopping) {
        await sleep(200);
        file = await latest();
      }
      const own = file?.state === 'ready' ? file.prefixes.own : undefined;
      if (!own || over()) {
        stats.dropped++;
        return;
      }
      await storeOf(tokens, drained.signal).put(
        `${own}${DIR}${path}`,
        await openAsBlob(w.file!),
      );
      stats.writes++;
      stats.bytesWritten += w.size;
    } catch (error) {
      stats.errors++;
      stats.dropped++;
      warn('sccache upload failed', path, error);
    } finally {
      await rm(w.file!, { force: true });
      spooled -= w.size;
      delete w.file;
      void note();
    }
  }
  let active = 0;
  const idle: (() => void)[] = [];
  function pump() {
    while (active < UPLOADS && queue.length) {
      active++;
      void upload(queue.shift()!).finally(() => {
        active--;
        pump();
        if (!active && !queue.length) idle.splice(0).forEach((f) => f());
      });
    }
  }

  async function get(path: string) {
    const mine = written.get(path);
    if (mine?.file) {
      const data = await readFile(mine.file).catch(() => undefined);
      if (data) return data;
    }
    const file = await ready();
    if (!file) return undefined;
    const store = storeOf(tokens, AbortSignal.timeout(READ_MS));
    const { own, base, default: dflt } = file.prefixes;
    for (const at of new Set([own, base, dflt].filter(Boolean)))
      try {
        const res = await store.get(`${at}${DIR}${path}`);
        return Buffer.from(await res.arrayBuffer());
      } catch (error) {
        // A missing object: 404, or 403 where the token can't list.
        if (!/: 40[34]\b/.test(String(error))) throw error;
      }
    return undefined;
  }

  async function put(path: string, req: IncomingMessage) {
    const file = join(spool, String(seq++));
    await pipeline(req, createWriteStream(file));
    const { size } = await stat(file);
    const prior = written.get(path);
    if (prior?.file) return void (await rm(file, { force: true }));
    if (stopping || spooled + size > SPOOL_MAX) {
      stats.dropped++;
      return void (await rm(file, { force: true }));
    }
    spooled += size;
    written.set(path, { size, file });
    queue.push(path);
    pump();
  }

  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname)
      .replace(/^\/+/, '')
      .replace(/\.\./g, '');
    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const data = await get(path).catch((error) => {
          stats.errors++;
          warn('sccache read failed', path, error);
          return undefined;
        });
        if (data) {
          stats.hits++;
          stats.bytesRead += data.length;
          res.writeHead(200, { 'content-length': data.length });
          return res.end(req.method === 'HEAD' ? undefined : data);
        }
        stats.misses++;
        res.writeHead(404);
        return res.end();
      }
      if (req.method === 'PUT') {
        await put(path, req);
        res.writeHead(201);
        return res.end();
      }
      // OpenDAL makes each parent directory before a write: an object
      // store has none, so every collection exists.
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
    } catch (error) {
      // A write that failed to spool is dropped; sccache carries on.
      stats.errors++;
      if (req.method === 'PUT') stats.dropped++;
      warn(`sccache ${req.method} failed`, path, error);
      if (!res.headersSent) res.writeHead(req.method === 'PUT' ? 201 : 500);
      res.end();
    } finally {
      void note();
    }
  });
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(port, '127.0.0.1', resolve),
  );
  const bound = (server.address() as { port: number }).port;
  // The wrapper's sign that sccache's storage answers: written once
  // listening, with the pid it checks is alive.
  await writeFile(join(state, 'serving'), `${process.pid}\n`);
  return {
    port: bound,
    async close() {
      await rm(join(state, 'serving'), { force: true });
      stopping = true;
      server.close();
      const done = new Promise<void>((r) =>
        active || queue.length ? idle.push(r) : r(),
      );
      // Within the drain, then a second for the uploads it ends.
      const end = new AbortController();
      const wait = (ms: number) =>
        Promise.race([
          done,
          sleep(ms, undefined, { signal: end.signal }).catch(() => undefined),
        ]);
      await wait(drainMs);
      drained.abort();
      await wait(1_000);
      end.abort();
      await rm(spool, { recursive: true, force: true });
      await note();
      return stats;
    },
  };
}
