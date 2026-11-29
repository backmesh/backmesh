import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { serve, type Limits } from '../../../src/cache/auto/serve.js';
import { refPrefix, type ReadyFile } from '../../../src/cache/format.js';
import type { Store } from '../../../src/cache/store.js';
import { memoryStore } from './memory-store.js';

const OWN = refPrefix(7, 'refs/heads/feature');
const DEF = refPrefix(7, 'refs/heads/main');

const dirs: string[] = [];
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((c) => c()));
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

const tokenFile = (prefixes: ReadyFile['prefixes']): ReadyFile => ({
  v: 1,
  state: 'ready',
  cloud: 'aws',
  bucket: 'b',
  region: 'us-east-2',
  prefixes,
  tokens: [],
  expiresAt: Date.now() + 9e5,
});

// A server on a free port over an in-memory bucket; `put` stands in for
// the bucket's writes. A read takes the token first, as the store's do.
async function server(
  state: 'ready' | 'pending' = 'ready',
  prefixes: ReadyFile['prefixes'] = { own: OWN, default: DEF },
  put?: Store['put'],
  get?: Store['get'],
  list?: Store['list'],
  limits?: Limits,
) {
  const dir = await mkdtemp(join(tmpdir(), 'bm-serve-'));
  dirs.push(dir);
  const token = join(dir, 'token');
  const ready = () => writeFile(token, JSON.stringify(tokenFile(prefixes)));
  if (state === 'ready') await ready();
  else await writeFile(token, '{"v":1,"state":"pending"}');
  const bucket = memoryStore();
  const store = {
    ...bucket.store,
    ...(put && { put }),
    ...(get && { get }),
    ...(list && { list }),
  };
  const s = await serve(
    token,
    dir,
    { sccache: 0, docker: 0 },
    (tokens) => ({
      ...store,
      get: async (key, from) => (await tokens(), store.get(key, from)),
    }),
    2_000,
    limits,
  );
  let closed = false;
  const close = async () => {
    if (closed) return undefined;
    closed = true;
    return s.close();
  };
  closing.push(close);
  const url = (path: string) => `http://127.0.0.1:${s.ports.sccache}/${path}`;
  const docker = (path: string) => `http://127.0.0.1:${s.ports.docker}${path}`;
  return { dir, token, ready, objects: bucket.objects, url, docker, close };
}

const settle = () => new Promise((ok) => setTimeout(ok, 50));

describe('the sccache server', () => {
  it('says it serves, answers a write at once and uploads it to own', async () => {
    const s = await server();
    expect(await readFile(join(s.dir, 'serving'), 'utf8')).toBe(
      `${process.pid}\n`,
    );
    const put = await fetch(s.url('a/b/c'), { method: 'PUT', body: 'obj' });
    expect(put.status).toBe(201);
    // Read back before and after the upload.
    expect(await (await fetch(s.url('a/b/c'))).text()).toBe('obj');
    const prop = await fetch(s.url('a/b/c'), { method: 'PROPFIND' });
    expect(prop.status).toBe(207);
    expect(await prop.text()).toContain('<D:getcontentlength>3<');
    const { sccache: stats } = (await s.close())!;
    expect(s.objects.get(`${OWN}sccache/a/b/c`)?.toString()).toBe('obj');
    expect(stats).toMatchObject({ writes: 1, bytesWritten: 3, hits: 1 });
    expect(await readdir(s.dir)).not.toContain('serving');
    expect(await readFile(join(s.dir, 'sccache'), 'utf8')).toBe(
      'backmesh cache: auto sccache 1 hits, 0 misses, 1 written (0 MB)\n',
    );
  });

  it('reads own, then the default ref, and misses on neither', async () => {
    const s = await server();
    s.objects.set(`${DEF}sccache/x`, Buffer.from('default'));
    s.objects.set(`${OWN}sccache/y`, Buffer.from('own'));
    s.objects.set(`${DEF}sccache/y`, Buffer.from('default'));
    expect(await (await fetch(s.url('x'))).text()).toBe('default');
    expect(await (await fetch(s.url('y'))).text()).toBe('own');
    expect((await fetch(s.url('z'))).status).toBe(404);
    expect((await fetch(s.url('z'), { method: 'PROPFIND' })).status).toBe(404);
    expect((await fetch(s.url('d/'), { method: 'MKCOL' })).status).toBe(201);
    expect((await s.close())!.sccache).toMatchObject({
      hits: 2,
      misses: 1,
      errors: 0,
    });
  });

  it('misses before the token, and uploads its writes once it comes', async () => {
    const s = await server('pending');
    expect((await fetch(s.url('x'))).status).toBe(404);
    await fetch(s.url('w'), { method: 'PUT', body: 'early' });
    await settle();
    expect(s.objects.size).toBe(0);
    await s.ready();
    const stats = (await s.close())!.sccache;
    expect(s.objects.get(`${OWN}sccache/w`)?.toString()).toBe('early');
    expect(stats).toMatchObject({ misses: 1, writes: 1, dropped: 0 });
  });

  it('drops the writes on a read-only ref, or with no token when the job ends', async () => {
    const ro = await server('ready', { default: DEF });
    await fetch(ro.url('w'), { method: 'PUT', body: 'x' });
    expect((await ro.close())!.sccache).toMatchObject({
      writes: 0,
      dropped: 1,
    });
    expect(ro.objects.size).toBe(0);
    const never = await server('pending');
    await fetch(never.url('w'), { method: 'PUT', body: 'x' });
    expect((await never.close())!.sccache).toMatchObject({
      writes: 0,
      dropped: 1,
    });
  });

  it('counts a failed upload as dropped', async () => {
    const s = await server('ready', undefined, async () => {
      throw new Error('PUT k: 500 no');
    });
    await fetch(s.url('w'), { method: 'PUT', body: 'x' });
    expect((await s.close())!.sccache).toMatchObject({
      writes: 0,
      dropped: 1,
      errors: 1,
    });
  });

  it('ends an upload still running at the drain’s end', async () => {
    const s = await server(
      'ready',
      undefined,
      () => new Promise<void>(() => undefined),
    );
    await fetch(s.url('w'), { method: 'PUT', body: 'x' });
    const started = Date.now();
    const stats = (await s.close())!.sccache;
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(stats).toMatchObject({ writes: 0 });
  });
});

// An OCI blob upload as BuildKit makes one: POST, PATCH, then PUT with the
// digest.
async function pushBlob(base: (p: string) => string, data: string) {
  const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`;
  const start = await fetch(base('/v2/backmesh-cache/blobs/uploads/'), {
    method: 'POST',
  });
  const at = start.headers.get('location')!;
  await fetch(base(at), { method: 'PATCH', body: data });
  const put = await fetch(base(`${at}?digest=${digest}`), { method: 'PUT' });
  return { digest, status: put.status };
}
const manifestOf = (...digests: string[]) =>
  JSON.stringify({
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { digest: digests[0] },
    layers: digests.slice(1).map((digest) => ({ digest })),
  });
const blobKey = (ref: string, d: string) =>
  `${ref}docker/blobs/${d.replace(':', '-')}`;

describe('the sccache server on a failing store', () => {
  it('answers sccache’s startup check itself, while the store stalls', async () => {
    const s = await server(
      'ready',
      undefined,
      undefined,
      () => new Promise<Response>(() => undefined),
    );
    // sccache reads it before it writes it.
    const check = s.url('.sccache_check');
    const started = Date.now();
    expect((await fetch(check)).status).toBe(404);
    await fetch(check, { method: 'PUT', body: 'ok' });
    expect(await (await fetch(check)).text()).toBe('ok');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect((await s.close())!.sccache).toMatchObject({
      hits: 0,
      misses: 0,
      writes: 0,
    });
  });

  it('stops reading after 5 reads in a row fail, each a miss', async () => {
    let gets = 0;
    const s = await server('ready', undefined, undefined, async (key) => {
      gets++;
      throw new Error(`GET ${key}: 500 down`);
    });
    for (let i = 0; i < 8; i++)
      expect((await fetch(s.url(`x/${i}`))).status).toBe(404);
    expect(gets).toBe(5);
    expect((await s.close())!.sccache).toMatchObject({ misses: 8, errors: 5 });
  });

  it('writes own’s object again on a hit 3 days after its write, and answers a HEAD without its body', async () => {
    const old = new Date(Date.now() - 4 * 24 * 3_600_000).toUTCString();
    const s = await server('ready', undefined, undefined, async (key) => {
      if (!key.endsWith('/x') && !key.endsWith('/y'))
        throw new Error(`GET ${key}: 404`);
      return new Response(key.startsWith(OWN) ? 'mine' : 'theirs', {
        headers: { 'last-modified': old },
      });
    });
    expect(await (await fetch(s.url('x'))).text()).toBe('mine');
    const head = await fetch(s.url('y'), { method: 'HEAD' });
    expect([head.status, await head.text()]).toEqual([200, '']);
    // A renewal isn't a write of the job's.
    expect((await s.close())!.sccache).toMatchObject({
      writes: 0,
      bytesWritten: 0,
    });
    expect([...s.objects.keys()]).toEqual([`${OWN}sccache/x`]);
    expect(s.objects.get(`${OWN}sccache/x`)?.toString()).toBe('mine');
  });

  it('writes nothing again with the disk under its floor', async () => {
    const old = new Date(Date.now() - 4 * 24 * 3_600_000).toUTCString();
    const s = await server(
      'ready',
      undefined,
      undefined,
      async () => new Response('mine', { headers: { 'last-modified': old } }),
      undefined,
      { freeMin: Number.MAX_SAFE_INTEGER },
    );
    expect(await (await fetch(s.url('x'))).text()).toBe('mine');
    await s.close();
    expect([...s.objects.keys()]).toEqual([]);
  });
});

describe('the Docker registry', () => {
  it('takes a build’s blobs and manifest, serves them back, and uploads the manifest last', async () => {
    const s = await server();
    const build = await fetch(s.docker('/backmesh/build/ab12'));
    expect(await build.text()).toBe('cold');
    const config = await pushBlob(s.docker, 'config');
    const layer = await pushBlob(s.docker, 'layer');
    expect([config.status, layer.status]).toEqual([201, 201]);
    const body = manifestOf(config.digest, layer.digest);
    const put = await fetch(s.docker('/v2/backmesh-cache/manifests/ab12'), {
      method: 'PUT',
      body,
    });
    expect(put.status).toBe(201);
    // The same job's next build reads them back.
    const got = await fetch(s.docker('/v2/backmesh-cache/manifests/ab12'));
    expect(await got.text()).toBe(body);
    const blob = await fetch(
      s.docker(`/v2/backmesh-cache/blobs/${layer.digest}`),
    );
    expect(await blob.text()).toBe('layer');
    expect(
      (
        await fetch(s.docker('/backmesh/build/ab12?ms=1000'), {
          method: 'POST',
        })
      ).status,
    ).toBe(204);
    await s.close();
    expect(s.objects.get(blobKey(OWN, layer.digest))?.toString()).toBe('layer');
    expect(s.objects.get(`${OWN}docker/manifests/ab12`)?.toString()).toBe(body);
    expect(
      JSON.parse(s.objects.get(`${OWN}docker/gate/ab12.json`)!.toString()),
    ).toEqual({
      cold: 1000,
    });
  });

  it('serves a manifest only when every blob it names is under its ref', async () => {
    const s = await server();
    const [a, b] = ['sha256:' + 'a'.repeat(64), 'sha256:' + 'b'.repeat(64)];
    s.objects.set(`${DEF}docker/manifests/a1`, Buffer.from(manifestOf(a, b)));
    s.objects.set(blobKey(DEF, a), Buffer.from('a'));
    expect(
      (await fetch(s.docker('/v2/backmesh-cache/manifests/a1'))).status,
    ).toBe(404);
    expect(await (await fetch(s.docker('/backmesh/build/a1'))).text()).toBe(
      'cold',
    );
    s.objects.set(`${DEF}docker/manifests/a2`, Buffer.from(manifestOf(a)));
    expect(await (await fetch(s.docker('/backmesh/build/a2'))).text()).toBe(
      'warm',
    );
    // An export's check counts own's blobs only; an import reads any ref's.
    const url = s.docker(`/v2/backmesh-cache/blobs/${a}`);
    expect((await fetch(url, { method: 'HEAD' })).status).toBe(404);
    expect(await (await fetch(url)).text()).toBe('a');
    await s.close();
  });

  it('has an export write again an own blob 3 days after its write', async () => {
    const old = new Date(Date.now() - 4 * 24 * 3_600_000).toUTCString();
    const s = await server(
      'ready',
      undefined,
      undefined,
      async () => new Response('blob', { headers: { 'last-modified': old } }),
    );
    const url = s.docker(`/v2/backmesh-cache/blobs/sha256:${'a'.repeat(64)}`);
    expect((await fetch(url, { method: 'HEAD' })).status).toBe(404);
    expect(await (await fetch(url)).text()).toBe('blob');
    await s.close();
  });

  it('writes own’s manifest again when an import reads it 3 days after its write', async () => {
    const old = new Date(Date.now() - 4 * 24 * 3_600_000).toUTCString();
    const a = 'sha256:' + 'a'.repeat(64);
    const body = manifestOf(a);
    const s = await server(
      'ready',
      undefined,
      undefined,
      async (key) => {
        if (key === `${OWN}docker/manifests/a1`)
          return new Response(body, { headers: { 'last-modified': old } });
        throw new Error(`GET ${key}: 404`);
      },
      async () => [blobKey(OWN, a)],
    );
    expect(await (await fetch(s.docker('/backmesh/build/a1'))).text()).toBe(
      'warm',
    );
    await s.close();
    expect(s.objects.get(`${OWN}docker/manifests/a1`)?.toString()).toBe(body);
  });

  it('keeps back a manifest whose blob failed to upload or is unknown', async () => {
    const bucket = new Map<string, string>();
    const s = await server('ready', undefined, async (key, body) => {
      const text = await body.text();
      if (text === 'failing') throw new Error(`PUT ${key}: 500 no`);
      bucket.set(key, text);
    });
    const failing = await pushBlob(s.docker, 'failing');
    const landed = await pushBlob(s.docker, 'landed');
    const unknown = 'sha256:' + 'e'.repeat(64);
    for (const [tag, d] of [
      ['af', failing.digest],
      ['c1', unknown],
      ['d2', landed.digest],
    ])
      await fetch(s.docker(`/v2/backmesh-cache/manifests/${tag}`), {
        method: 'PUT',
        body: manifestOf(landed.digest, d!),
      });
    expect((await s.close())!.docker).toMatchObject({ errors: 1 });
    const d2 = manifestOf(landed.digest, landed.digest);
    // The manifests upload in either order.
    expect([...bucket.keys()].sort()).toEqual(
      [
        blobKey(OWN, landed.digest),
        `${OWN}docker/manifests/d2`,
        blobKey(
          OWN,
          `sha256:${createHash('sha256').update(d2).digest('hex')}`,
        ).replace('/blobs/', '/manifests/'),
      ].sort(),
    );
  });

  it('keeps back a manifest whose blob is still uploading at the end', async () => {
    const bucket = new Map<string, string>();
    const s = await server('ready', undefined, async (key, body) => {
      const text = await body.text();
      if (text === 'slow') return new Promise<void>(() => undefined);
      bucket.set(key, text);
    });
    const slow = await pushBlob(s.docker, 'slow');
    await fetch(s.docker('/v2/backmesh-cache/manifests/b0'), {
      method: 'PUT',
      body: manifestOf(slow.digest),
    });
    await s.close();
    expect([...bucket.keys()]).toEqual([]);
  });

  it('streams a blob for longer than its lookup’s limit, which ends one stalled before its headers', async () => {
    const chunks = ['a', 'b', 'c', 'd'];
    const s = await server(
      'ready',
      undefined,
      undefined,
      async (key) => {
        if (key.includes('stall')) return new Promise<Response>(() => {});
        if (!key.startsWith(OWN)) throw new Error(`GET ${key}: 404`);
        return new Response(
          new ReadableStream({
            async pull(ctl) {
              await new Promise((ok) => setTimeout(ok, 150));
              const next = chunks.shift();
              if (next) ctl.enqueue(new TextEncoder().encode(next));
              else ctl.close();
            },
          }),
        );
      },
      undefined,
      { lookupMs: 200 },
    );
    const started = Date.now();
    const blob = await fetch(
      s.docker(`/v2/backmesh-cache/blobs/sha256:${'a'.repeat(64)}`),
    );
    expect(await blob.text()).toBe('abcd');
    expect(Date.now() - started).toBeGreaterThan(600);
    const stalled = await fetch(s.docker('/backmesh/build/5a11'));
    expect(await stalled.text()).toBe('cold');
    await s.close();
  });

  it('reads a served manifest’s blobs past the break and without a token, and its manifest again by digest', async () => {
    const a = 'sha256:' + 'a'.repeat(64);
    const body = manifestOf(a);
    const s = await server('ready', undefined, undefined, async (key) => {
      if (key.includes('/sccache/')) throw new Error(`GET ${key}: 500 down`);
      if (key === `${DEF}docker/manifests/a1`) return new Response(body);
      if (key === blobKey(DEF, a)) return new Response('a');
      throw new Error(`GET ${key}: 404`);
    });
    s.objects.set(blobKey(DEF, a), Buffer.from('a'));
    expect(await (await fetch(s.docker('/backmesh/build/a1'))).text()).toBe(
      'warm',
    );
    for (let i = 0; i < 5; i++) await fetch(s.url(`x/${i}`));
    await rm(s.token);
    const blob = s.docker(`/v2/backmesh-cache/blobs/${a}`);
    expect(await (await fetch(blob)).text()).toBe('a');
    const other = s.docker(`/v2/backmesh-cache/blobs/sha256:${'b'.repeat(64)}`);
    expect((await fetch(other)).status).toBe(404);
    const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    const again = await fetch(
      s.docker(`/v2/backmesh-cache/manifests/${digest}`),
    );
    expect(await again.text()).toBe(body);
    await s.close();
  });

  it('reads a blob on from where its body stalled or broke, as one stream', async () => {
    const a = 'stalls'.repeat(1_000);
    const b = 'breaks'.repeat(1_000);
    const sha = (d: string) =>
      `sha256:${createHash('sha256').update(d).digest('hex')}`;
    const [da, db] = [sha(a), sha(b)];
    const froms: number[] = [];
    const half = (
      data: string,
      end: (ctl: ReadableStreamDefaultController) => void,
    ) =>
      new ReadableStream({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode(data.slice(0, 500)));
          end(ctl);
        },
      });
    const s = await server(
      'ready',
      undefined,
      undefined,
      async (key, from) => {
        if (key === `${DEF}docker/manifests/c1`)
          return new Response(manifestOf(da));
        const data =
          key === blobKey(DEF, da) ? a : key === blobKey(OWN, db) ? b : '';
        if (!data) throw new Error(`GET ${key}: 404`);
        const length = { 'content-length': String(data.length - (from ?? 0)) };
        if (from) {
          froms.push(from);
          return new Response(data.slice(from), {
            status: 206,
            headers: {
              ...length,
              'content-range': `bytes ${from}-${data.length - 1}/${data.length}`,
            },
          });
        }
        // A serves half, then stalls; B half, then its connection breaks.
        return new Response(
          half(
            data,
            (ctl) =>
              data === b && setTimeout(() => ctl.error(new Error('reset')), 20),
          ),
          { headers: length },
        );
      },
      undefined,
      { idleMs: 100 },
    );
    s.objects.set(blobKey(DEF, da), Buffer.from(a));
    expect(await (await fetch(s.docker('/backmesh/build/c1'))).text()).toBe(
      'warm',
    );
    for (const [d, data] of [
      [da, a],
      [db, b],
    ] as const)
      expect(
        await (await fetch(s.docker(`/v2/backmesh-cache/blobs/${d}`))).text(),
      ).toBe(data);
    expect(froms).toEqual([500, 500]);
    await s.close();
  });

  it('serves a served manifest’s blobs from the spool once the store goes down', async () => {
    const a = 'layer'.repeat(100);
    const da = `sha256:${createHash('sha256').update(a).digest('hex')}`;
    let down = false;
    let gets = 0;
    const s = await server('ready', undefined, undefined, async (key) => {
      if (down) throw new Error(`GET ${key}: 503 down`);
      if (key === `${DEF}docker/manifests/d1`)
        return new Response(manifestOf(da));
      if (key === blobKey(DEF, da)) return (gets++, new Response(a));
      throw new Error(`GET ${key}: 404`);
    });
    s.objects.set(blobKey(DEF, da), Buffer.from(a));
    expect(await (await fetch(s.docker('/backmesh/build/d1'))).text()).toBe(
      'warm',
    );
    await settle();
    down = true;
    for (let i = 0; i < 2; i++)
      expect(
        await (await fetch(s.docker(`/v2/backmesh-cache/blobs/${da}`))).text(),
      ).toBe(a);
    expect(gets).toBe(1);
    await s.close();
  });

  it('fetches no blob ahead with the disk under its floor, and streams it when asked', async () => {
    const a = 'layer';
    const da = `sha256:${createHash('sha256').update(a).digest('hex')}`;
    let gets = 0;
    const s = await server(
      'ready',
      undefined,
      undefined,
      async (key) => {
        if (key === `${DEF}docker/manifests/e1`)
          return new Response(manifestOf(da));
        if (key === blobKey(DEF, da)) return (gets++, new Response(a));
        throw new Error(`GET ${key}: 404`);
      },
      undefined,
      { freeMin: Number.MAX_SAFE_INTEGER },
    );
    s.objects.set(blobKey(DEF, da), Buffer.from(a));
    expect(await (await fetch(s.docker('/backmesh/build/e1'))).text()).toBe(
      'warm',
    );
    await settle();
    expect(gets).toBe(0);
    expect(
      await (await fetch(s.docker(`/v2/backmesh-cache/blobs/${da}`))).text(),
    ).toBe(a);
    expect(gets).toBe(1);
    await s.close();
  });

  it('fails a resumed read that isn’t a 206 from where it stopped', async () => {
    const data = 'x'.repeat(1_000);
    const [p, q] = [`sha256:${'b'.repeat(64)}`, `sha256:${'c'.repeat(64)}`];
    const s = await server(
      'ready',
      undefined,
      undefined,
      async (key, from) => {
        if (!key.startsWith(OWN)) throw new Error(`GET ${key}: 404`);
        const headers = { 'content-length': String(data.length) };
        if (!from)
          return new Response(
            new ReadableStream({
              start: (ctl) => ctl.enqueue(new TextEncoder().encode('x')),
            }),
            { headers },
          );
        // P answers the range with the whole body, Q with a range from 0.
        return key === blobKey(OWN, p)
          ? new Response(data, { headers })
          : new Response(data, {
              status: 206,
              headers: { 'content-range': `bytes 0-999/1000` },
            });
      },
      undefined,
      { idleMs: 100 },
    );
    for (const d of [p, q]) {
      const res = await fetch(s.docker(`/v2/backmesh-cache/blobs/${d}`));
      await expect(res.text()).rejects.toThrow();
    }
    await s.close();
  });

  it('gives a body up after 3 reads on in a row stall', async () => {
    let gets = 0;
    const s = await server(
      'ready',
      undefined,
      undefined,
      async (key, from) => {
        if (!key.startsWith(OWN)) throw new Error(`GET ${key}: 404`);
        gets++;
        return new Response(
          new ReadableStream({
            start: (ctl) => {
              if (!from) ctl.enqueue(new TextEncoder().encode('x'));
            },
          }),
          from
            ? { status: 206, headers: { 'content-range': `bytes 1-9/10` } }
            : { headers: { 'content-length': '10' } },
        );
      },
      undefined,
      { idleMs: 50 },
    );
    const res = await fetch(
      s.docker(`/v2/backmesh-cache/blobs/sha256:${'a'.repeat(64)}`),
    );
    await expect(res.text()).rejects.toThrow();
    expect(gets).toBe(4);
    await s.close();
  });

  it('drops a prefetched blob whose digest doesn’t match, and reads it from the store when asked', async () => {
    const da = `sha256:${'a'.repeat(64)}`;
    let gets = 0;
    const s = await server('ready', undefined, undefined, async (key) => {
      if (key === `${DEF}docker/manifests/f1`)
        return new Response(manifestOf(da));
      if (key === blobKey(DEF, da)) return (gets++, new Response('other'));
      throw new Error(`GET ${key}: 404`);
    });
    s.objects.set(blobKey(DEF, da), Buffer.from('other'));
    expect(await (await fetch(s.docker('/backmesh/build/f1'))).text()).toBe(
      'warm',
    );
    await settle();
    expect(await readdir(join(s.dir, 'spool'))).toEqual([]);
    expect(
      await (await fetch(s.docker(`/v2/backmesh-cache/blobs/${da}`))).text(),
    ).toBe('other');
    expect(gets).toBe(2);
    expect((await s.close())!.docker).toMatchObject({ errors: 1 });
  });

  it('prefetches one blob at a time, and streams one asked for mid-prefetch as it’s written', async () => {
    const sha = (d: string) =>
      `sha256:${createHash('sha256').update(d).digest('hex')}`;
    const [dx, dy] = [sha('aabb'), sha('y')];
    let ctl!: ReadableStreamDefaultController;
    const gets: string[] = [];
    const s = await server('ready', undefined, undefined, async (key) => {
      if (key === `${DEF}docker/manifests/a2`)
        return new Response(manifestOf(dx, dy));
      gets.push(key);
      if (key === blobKey(DEF, dy)) return new Response('y');
      if (key !== blobKey(DEF, dx)) throw new Error(`GET ${key}: 404`);
      return new Response(
        new ReadableStream({
          start(c) {
            ctl = c;
            c.enqueue(new TextEncoder().encode('aa'));
          },
        }),
        { headers: { 'content-length': '4' } },
      );
    });
    for (const d of [dx, dy]) s.objects.set(blobKey(DEF, d), Buffer.from('-'));
    expect(await (await fetch(s.docker('/backmesh/build/a2'))).text()).toBe(
      'warm',
    );
    await settle();
    expect(gets.filter((k) => k.includes('/blobs/'))).toEqual([
      blobKey(DEF, dx),
    ]);
    const res = await fetch(s.docker(`/v2/backmesh-cache/blobs/${dx}`));
    const reader = res.body!.getReader();
    const decode = (v?: Uint8Array) => new TextDecoder().decode(v);
    expect(decode((await reader.read()).value)).toBe('aa');
    ctl.enqueue(new TextEncoder().encode('bb'));
    ctl.close();
    let rest = '';
    for (let r = await reader.read(); !r.done; r = await reader.read())
      rest += decode(r.value);
    expect(rest).toBe('bb');
    await settle();
    expect(gets.filter((k) => k.includes('/blobs/'))).toEqual([
      blobKey(DEF, dx),
      blobKey(DEF, dy),
    ]);
    await s.close();
  });

  it('counts only a tag’s first build in a job towards its gate', async () => {
    const s = await server();
    for (const ms of [1000, 5000]) {
      expect(await (await fetch(s.docker('/backmesh/build/5e'))).text()).toBe(
        'cold',
      );
      await fetch(s.docker(`/backmesh/build/5e?ms=${ms}`), { method: 'POST' });
    }
    await s.close();
    expect(
      JSON.parse(s.objects.get(`${OWN}docker/gate/5e.json`)!.toString()),
    ).toEqual({ cold: 1000 });
  });

  it('turns a tag off for 7 days when its warm build isn’t 20% faster than its cold one', async () => {
    const s = await server();
    const a = 'sha256:' + 'a'.repeat(64);
    s.objects.set(`${OWN}docker/manifests/5104`, Buffer.from(manifestOf(a)));
    s.objects.set(blobKey(OWN, a), Buffer.from('a'));
    s.objects.set(`${OWN}docker/gate/5104.json`, Buffer.from('{"cold":1000}'));
    expect(await (await fetch(s.docker('/backmesh/build/5104'))).text()).toBe(
      'warm',
    );
    await fetch(s.docker('/backmesh/build/5104?ms=900'), { method: 'POST' });
    expect(await (await fetch(s.docker('/backmesh/build/5104'))).text()).toBe(
      'off',
    );
    await s.close();
    const gate = JSON.parse(
      s.objects.get(`${OWN}docker/gate/5104.json`)!.toString(),
    );
    expect(gate.off).toBeGreaterThan(Date.now() + 6 * 24 * 3_600_000);
  });
});
