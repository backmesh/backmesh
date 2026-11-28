import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { serve } from '../../../src/cache/auto/serve.js';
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
// the bucket's writes.
async function server(
  state: 'ready' | 'pending' = 'ready',
  prefixes: ReadyFile['prefixes'] = { own: OWN, default: DEF },
  put?: Store['put'],
  get?: Store['get'],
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
  };
  const s = await serve(token, dir, { sccache: 0 }, () => store, 2_000);
  let closed = false;
  const close = async () => {
    if (closed) return undefined;
    closed = true;
    return s.close();
  };
  closing.push(close);
  const url = (path: string) => `http://127.0.0.1:${s.ports.sccache}/${path}`;
  return { dir, ready, objects: bucket.objects, url, close };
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
