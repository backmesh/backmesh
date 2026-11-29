// BuildKit's registry cache on the loopback server (serve.ts), for the
// image's `docker` (runner/docker.sh): `--cache-to/--cache-from
// type=registry,ref=127.0.0.1:4231/backmesh-cache:<tag>`. Under each ref,
// blobs are `docker/blobs/sha256-<hex>`, manifests `docker/manifests/<tag>`
// and `.../sha256-<hex>`, and a tag's gate `docker/gate/<tag>.json`.
//
// BuildKit fails a build whose imported manifest names a missing layer, and
// waits on a registry that doesn't answer (experiments/docker-cache), so a
// lookup answers its headers within LOOKUP_MS or misses, and a manifest is
// served only when the blobs it names are all under its ref. Once served,
// its blobs are read past the break, with the store's retries, as a miss
// would fail the build: fetched to the spool at once, while the disk keeps
// its floor, so a store that goes down later fails no build. A blob's body
// that stalls for IDLE_MS or breaks is read on from where it stopped, so
// BuildKit sees one stream. A blob goes up as soon as it's written; the job's
// manifests and gates go last, after its blobs, and a manifest only when
// all its blobs landed or were found under own. An export's existence check
// (HEAD) counts own's blobs only, so own's manifests never need another
// ref's.
//
// The gate, per tag: `GET /backmesh/build/<tag>` says `warm`, `cold` or
// `off` before a build, and `POST /backmesh/build/<tag>?ms=<n>` reports its
// time after. A warm build not 20% faster than the tag's last cold one turns
// the tag off for 7 days. Only a tag's first build in a job counts: a second
// may differ, as by its build args.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat, writeFile } from 'node:fs/promises';
import type { RequestListener, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { ReadyFile } from '../format.js';
import type { Store } from '../store.js';
import { find, RENEW_MS, type Ctx, type Limits } from './serve.js';

const DIR = 'docker/';
// A build's import reads its manifest first, once: a miss there makes the
// whole build cold, so it waits this long for a pending token.
const MANIFEST_WAIT_MS = 30_000;
const LOOKUP_MS = 20_000;
const IDLE_MS = 60_000;
// Reads of a body in a row that stall or break before it's given up.
const RESUMES = 3;
// The served manifests' blobs fetched at once; a blob BuildKit asks for
// starts at once.
const PREFETCHES = 4;
const OFF_MS = 7 * 24 * 3_600_000;
const BLOB = /^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]{64})$/;
const UPLOAD = /^\/v2\/(.+)\/blobs\/uploads\/([^/]*)$/;
const MANIFEST = /^\/v2\/(.+)\/manifests\/([^/]+)$/;
const BUILD = /^\/backmesh\/build\/([0-9a-f]{1,64})$/;

interface Manifest {
  mediaType?: string;
  config?: { digest: string };
  layers?: { digest: string }[];
}
interface Gate {
  // The tag's last cold build, ms; or off until then, epoch ms.
  cold?: number;
  off?: number;
}

const name = (ref: string) => ref.replace(':', '-');
const sha = (b: Buffer) =>
  `sha256:${createHash('sha256').update(b).digest('hex')}`;
const refs = (file: ReadyFile | undefined, ownOnly = false) =>
  file
    ? [
        ...new Set(
          (ownOnly
            ? [file.prefixes.own]
            : [file.prefixes.own, file.prefixes.base, file.prefixes.default]
          ).filter((p): p is string => !!p),
        ),
      ]
    : [];

// `first`'s body, then, after a read that stalls for `idleMs` or breaks
// before `size` bytes, `again`'s from where it stopped.
async function* readOn(
  first: Response,
  again: (from: number) => Promise<Response>,
  size: number | undefined,
  idleMs: number,
): AsyncGenerator<Uint8Array> {
  let res = first;
  let got = 0;
  for (let tries = 0; ;) {
    const reader = res.body!.getReader();
    let timer: NodeJS.Timeout | undefined;
    try {
      for (;;) {
        const read = await Promise.race([
          reader.read(),
          new Promise<never>((_, fail) => {
            timer = setTimeout(
              () => fail(new Error(`no data for ${idleMs} ms`)),
              idleMs,
            );
          }),
        ]);
        clearTimeout(timer);
        if (read.done) break;
        got += read.value.length;
        tries = 0;
        yield read.value;
      }
      if (size === undefined || got >= size) return;
      throw new Error(`ended at ${got} of ${size} bytes`);
    } catch (error) {
      if (++tries > RESUMES) throw error;
    } finally {
      clearTimeout(timer);
      reader.cancel().catch(() => undefined);
    }
    res = await again(got);
    if (got && res.status !== 206) {
      await res.body?.cancel();
      throw new Error(`read from ${got}: ${res.status}`);
    }
  }
}

export function registry(c: Ctx, limits: Limits = {}): RequestListener {
  const { lookupMs = LOOKUP_MS, idleMs = IDLE_MS } = limits;
  // The job's blobs by digest, and own's an export found: their spool file
  // until uploaded, and whether the upload failed.
  const blobs = new Map<string, { file?: string; failed?: boolean }>();
  // The blobs of the manifests served from the bucket, by digest: the ref
  // they're under.
  const served = new Map<string, string>();
  // The job's manifests by tag and digest, and gates by tag, to go last.
  const manifests = new Map<string, Buffer>();
  const gates = new Map<string, Gate>();
  // Each tag's build this job: whether its import found a manifest, or
  // `again` once it's counted or another started.
  const builds = new Map<string, 'warm' | 'cold' | 'again'>();
  const uploads = new Map<string, string>();

  // A blob's body read on past a stall or break, from `ref`.
  const body = (ref: string, digest: string, res: Response) => {
    const size = res.headers.get('content-length');
    const key = `${ref}${DIR}blobs/${name(digest)}`;
    return Readable.from(
      readOn(
        res,
        (from) => c.must((s) => s.get(key, from)),
        size === null ? undefined : Number(size),
        idleMs,
      ),
    );
  };
  // The served manifests' blobs in the spool: the file, or undefined when
  // it failed or the disk is short.
  const spooled = new Map<
    string,
    { file: Promise<string | undefined>; start: () => void }
  >();
  const waiting: (() => void)[] = [];
  let prefetching = 0;
  const next = () => {
    while (prefetching < PREFETCHES && waiting.length) waiting.shift()!();
  };
  async function fetchBlob(digest: string, ref: string) {
    if (!(await c.room(0))) return undefined;
    const res = await c.must((s) => s.get(`${ref}${DIR}blobs/${name(digest)}`));
    if (!(await c.room(Number(res.headers.get('content-length') ?? 0)))) {
      await res.body?.cancel();
      return undefined;
    }
    const file = c.newFile();
    const hash = createHash('sha256');
    try {
      await pipeline(
        body(ref, digest, res),
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(file),
      );
      if (`sha256:${hash.digest('hex')}` !== digest)
        throw new Error('digest mismatch');
      return file;
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
  }
  function prefetch(digest: string, ref: string) {
    if (spooled.has(digest)) return;
    let go!: () => void;
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      prefetching++;
      go();
    };
    const file = new Promise<void>((ok) => (go = ok))
      .then(() => fetchBlob(digest, ref))
      .catch((error: unknown) => {
        c.stats.errors++;
        c.warn('docker blob prefetch failed', digest, error);
        return undefined;
      })
      .finally(() => {
        prefetching--;
        next();
      });
    spooled.set(digest, { file, start });
    waiting.push(start);
    next();
  }

  c.last(async () => {
    const own = (await c.ready())?.prefixes.own;
    // Uploaded, or found under own by an export or an import.
    const landed = (d?: string) => {
      const b = d && blobs.get(d);
      return b ? !b.failed && !b.file : !!d && served.get(d) === own;
    };
    for (const [tag, body] of manifests) {
      const m = JSON.parse(body.toString()) as Manifest;
      if (![m.config, ...(m.layers ?? [])].every((d) => landed(d?.digest)))
        continue;
      const file = c.newFile();
      await writeFile(file, body);
      c.upload(`${DIR}manifests/${name(tag)}`, file, body.length);
    }
    for (const [tag, gate] of gates) {
      const body = JSON.stringify(gate);
      const file = c.newFile();
      await writeFile(file, body);
      c.upload(`${DIR}gate/${tag}.json`, file, body.length);
    }
  });

  // The first ref's manifest whose blobs are all there. An export leaves an
  // unchanged one as it is, so own's, read over RENEW_MS after its write,
  // goes again with the job's.
  async function lookManifest(
    s: Store,
    file: ReadyFile | undefined,
    ref: string,
  ) {
    for (const r of refs(file)) {
      const found = await find(s, [r], `${DIR}manifests/${name(ref)}`);
      if (!found) continue;
      const body = Buffer.from(await found.res.arrayBuffer());
      const m = JSON.parse(body.toString()) as Manifest;
      const listed = new Set(await s.list(`${r}${DIR}blobs/`));
      const gone = [m.config, ...(m.layers ?? [])].filter(
        (d) => !d || !listed.has(`${r}${DIR}blobs/${name(d.digest)}`),
      );
      if (gone.length) continue;
      for (const d of [m.config!, ...(m.layers ?? [])]) {
        served.set(d.digest, r);
        prefetch(d.digest, r);
      }
      const written = Date.parse(found.res.headers.get('last-modified') ?? '');
      if (r === file?.prefixes.own && Date.now() - written > RENEW_MS)
        manifests.set(ref, body);
      return body;
    }
    return undefined;
  }
  // The bucket's, read once a job.
  const fetched = new Map<string, Promise<Buffer | undefined>>();
  async function getManifest(ref: string) {
    const mine = manifests.get(ref);
    if (mine) return mine;
    if (!fetched.has(ref))
      fetched.set(
        ref,
        c
          .ready(MANIFEST_WAIT_MS)
          .then((file) => c.lookup(lookupMs, (s) => lookManifest(s, file, ref)))
          .then((body) => {
            // BuildKit reads it again by digest.
            if (body) fetched.set(sha(body), Promise.resolve(body));
            return body;
          }),
      );
    return fetched.get(ref)!;
  }
  async function getGate(tag: string): Promise<Gate> {
    const mine = gates.get(tag);
    if (mine) return mine;
    const file = await c.ready();
    const found = await c.lookup(lookupMs, async (s) => {
      const f = await find(s, refs(file), `${DIR}gate/${tag}.json`);
      return f && ((await f.res.json()) as Gate);
    });
    return found ?? {};
  }

  const end = (res: ServerResponse, status: number, headers = {}) => {
    res.writeHead(status, headers);
    res.end();
  };

  return async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname;
    let m: RegExpExecArray | null;
    if (path === '/v2/' || path === '/v2')
      return end(res, 200, {
        'docker-distribution-api-version': 'registry/2.0',
      });

    if ((m = BUILD.exec(path))) {
      const tag = m[1]!;
      const gate = await getGate(tag);
      if (req.method === 'POST') {
        const ms = Number(url.searchParams.get('ms'));
        const was = builds.get(tag);
        if (was === 'cold') gates.set(tag, { cold: ms });
        else if (was === 'warm' && gate.cold && ms > 0.8 * gate.cold)
          gates.set(tag, { off: Date.now() + OFF_MS });
        if (was) builds.set(tag, 'again');
        return end(res, 204);
      }
      let state: 'off' | 'warm' | 'cold' = 'off';
      if (!gate.off || gate.off < Date.now())
        state = (await getManifest(tag)) ? 'warm' : 'cold';
      if (state !== 'off') builds.set(tag, builds.has(tag) ? 'again' : state);
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(state);
    }

    if (
      (m = BLOB.exec(path)) &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      const digest = m[2]!;
      const mine = blobs.get(digest);
      const head = req.method === 'HEAD';
      if (mine?.file || (head && mine && !mine.failed)) {
        c.stats.hits++;
        res.writeHead(200, { 'docker-content-digest': digest });
        if (head || !mine.file) return res.end();
        return await pipeline(createReadStream(mine.file), res);
      }
      // An export's check before its upload counts own's copy only, and
      // not one written over RENEW_MS ago, which the export then writes
      // again: the sweep's 7 days run from a blob's last use.
      const key = `${DIR}blobs/${name(digest)}`;
      const at = served.get(digest);
      let found: Response | undefined;
      let ref = at;
      if (!head && at) {
        const prefetched = spooled.get(digest);
        prefetched?.start();
        const file = await prefetched?.file;
        if (file) {
          const { size } = await stat(file);
          c.stats.hits++;
          c.stats.bytesRead += size;
          res.writeHead(200, {
            'docker-content-digest': digest,
            'content-type': 'application/octet-stream',
            'content-length': size,
          });
          return await pipeline(createReadStream(file), res);
        }
        try {
          found = await c.must((s) => s.get(`${at}${key}`));
        } catch (error) {
          c.stats.errors++;
          c.warn('docker blob read failed', digest, error);
          return end(res, 502);
        }
      } else {
        const file = await c.ready();
        const look = await c.lookup(lookupMs, (s) =>
          find(s, refs(file, head), key),
        );
        found = look?.res;
        ref = look?.ref;
      }
      const written = Date.parse(found?.headers.get('last-modified') ?? '');
      if (head && found && Date.now() - written > RENEW_MS) {
        await found.body?.cancel();
        found = undefined;
      }
      if (!found) {
        c.stats.misses++;
        return end(res, 404);
      }
      // Own has it: the export uploads it no more.
      if (head && !blobs.has(digest)) blobs.set(digest, {});
      c.stats.hits++;
      const size = found.headers.get('content-length');
      res.writeHead(200, {
        'docker-content-digest': digest,
        'content-type': 'application/octet-stream',
        ...(size && { 'content-length': size }),
      });
      if (head) {
        await found.body?.cancel();
        return res.end();
      }
      c.stats.bytesRead += Number(size ?? 0);
      return await pipeline(body(ref!, digest, found), res);
    }

    if ((m = UPLOAD.exec(path))) {
      const repo = m[1]!;
      let id = m[2]!;
      if (req.method === 'POST' && !id) {
        id = randomUUID();
        uploads.set(id, c.newFile());
      }
      const staged = uploads.get(id);
      if (!staged) return end(res, 404);
      const spooled = await c.spool(req, staged);
      if (!spooled) {
        uploads.delete(id);
        return end(res, 202);
      }
      const { size } = spooled;
      const digest = url.searchParams.get('digest');
      if (req.method === 'PATCH' || (req.method === 'POST' && !digest))
        return end(res, 202, {
          location: `/v2/${repo}/blobs/uploads/${id}`,
          'docker-upload-uuid': id,
          range: `0-${Math.max(size - 1, 0)}`,
        });
      uploads.delete(id);
      const hash = createHash('sha256');
      await pipeline(createReadStream(staged), hash);
      if (`sha256:${hash.digest('hex')}` !== digest) {
        await rm(staged, { force: true });
        return end(res, 400);
      }
      if (blobs.has(digest) && !blobs.get(digest)!.failed)
        await rm(staged, { force: true });
      else {
        const b: { file?: string; failed?: boolean } = { file: staged };
        blobs.set(digest, b);
        c.upload(`${DIR}blobs/${name(digest)}`, staged, size, (ok) => {
          delete b.file;
          b.failed = !ok;
        });
      }
      return end(res, 201, {
        location: `/v2/${repo}/blobs/${digest}`,
        'docker-content-digest': digest,
      });
    }

    if ((m = MANIFEST.exec(path))) {
      const ref = m[2]!;
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        const digest = sha(body);
        // By tag for the next build's import, by digest for an index's own
        // reads.
        for (const at of new Set([ref, digest])) manifests.set(at, body);
        return end(res, 201, {
          location: `/v2/${m[1]}/manifests/${digest}`,
          'docker-content-digest': digest,
        });
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const body = await getManifest(ref);
        if (!body) {
          c.stats.misses++;
          return end(res, 404);
        }
        c.stats.hits++;
        c.stats.bytesRead += body.length;
        const type =
          (JSON.parse(body.toString()) as Manifest).mediaType ??
          'application/vnd.oci.image.manifest.v1+json';
        res.writeHead(200, {
          'content-type': type,
          'content-length': body.length,
          'docker-content-digest': sha(body),
        });
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
    }
    end(res, 405);
  };
}
