import { createHash } from 'node:crypto';
import { mkdtemp, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bucket, sign } from '../server/bucket.ts';
import { Catalog } from '../server/catalog.ts';
import type { CatalogItem } from '../shared/catalog.ts';
import { Pack } from '../src/ac/pack.ts';

it('signs like the worked example in the AWS documentation', () => {
  const query = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host';
  expect(sign({ method: 'GET', path: '/test.txt', query, headers: { host: 'examplebucket.s3.amazonaws.com' }, hash: 'UNSIGNED-PAYLOAD', stamp: '20130524T000000Z', region: 'us-east-1', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }).signature)
    .toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});
it('reads its settings, and says which are missing', () => {
  const all = { S3_ENDPOINT: 's3.eu-central-003.backblazeb2.com', S3_BUCKET: 'mods', S3_KEY_ID: 'id', S3_SECRET: 'secret' };
  expect(Bucket.fromEnv({})).toBeUndefined();
  expect(() => Bucket.fromEnv({ ...all, S3_SECRET: '' })).toThrow('S3_SECRET');
  expect(Bucket.fromEnv(all)!.link('catalog/a b')).toMatch(/^https:\/\/s3\.eu-central-003\.backblazeb2\.com\/mods\/catalog\/a%20b\?.*%2Feu-central-003%2Fs3/);
});

describe('catalogue in a bucket', () => {
  const store = new Map<string, Buffer>(), PASSWORD = 'correct horse', limits = { file: 9000, total: 9000, cache: 3500 };
  let s3: Server, bucket: Bucket, broken = 0, only = '', status = 503, puts = 0;
  const servers: Server[] = [];
  const open = async (b = bucket) => {
    const dir = await mkdtemp(join(tmpdir(), 'rbgp-')), c = new Catalog(dir, PASSWORD, limits, b);
    await c.open();
    const http = createServer((q, r) => void c.handle(q, r, q.url!, '1'));
    await new Promise<void>((ok) => http.listen(0, ok));
    servers.push(http);
    const base = `http://localhost:${(http.address() as AddressInfo).port}/api`;
    const { token } = await (await fetch(`${base}/admin/login`, { method: 'POST', body: JSON.stringify({ password: PASSWORD }) })).json() as { token: string };
    return { dir, c, base, admin: (method: string, path = '', body?: BodyInit) => fetch(`${base}/admin/catalog${path}`, { method, body, headers: { authorization: `Bearer ${token}` } }), list: async () => (await (await fetch(`${base}/catalog`)).json()) as CatalogItem[] };
  };
  const make = async (name: string) => {
    const b = new Uint8Array(await Pack.build({ kind: 'car', id: 'x', name }, [{ path: 'x.kn5', data: new Uint8Array(2000) }]).blob.arrayBuffer());
    return { b, key: createHash('sha256').update(b).digest('hex') };
  };
  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    s3 = createServer(async (q, r) => {
      const chunks: Buffer[] = [];
      for await (const c of q) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks), key = q.url!.split('?')[0]!;
      if (broken > 0 && (!only || only === q.method)) { broken--; return void r.writeHead(status).end('<Code>Trouble</Code>'); }
      if (q.method === 'PUT') {
        puts++;
        if (q.headers['x-amz-content-sha256'] !== createHash('sha256').update(body).digest('hex') || Number(q.headers['content-length']) !== body.length) return void r.writeHead(400).end();
        store.set(key, body);
        return void r.end();
      }
      if (q.method === 'DELETE') { store.delete(key); return void r.writeHead(204).end(); }
      const found = store.get(key);
      found ? r.end(found) : r.writeHead(404).end('<Code>NoSuchKey</Code>');
    });
    await new Promise<void>((ok) => s3.listen(0, ok));
    bucket = new Bucket({ endpoint: `http://localhost:${(s3.address() as AddressInfo).port}`, bucket: 'mods', keyId: 'id', secret: 'secret' });
  });
  beforeEach(() => { store.clear(); broken = 0; only = ''; status = 503; puts = 0; });
  afterAll(() => { s3.close(); servers.forEach((s) => s.close()); vi.restoreAllMocks(); });

  it('survives losing the disk, and keeps its cache small', async () => {
    const one = await open(), a = await make('A'), b = await make('B');
    for (const p of [a, b]) expect((await one.admin('PUT', `/${p.key}`, p.b)).status).toBe(201);
    await one.admin('PATCH', `/${a.key}`, '{"name":"Renamed"}');
    expect([...store.keys()].sort()).toEqual([`/mods/catalog/${a.key}`, `/mods/catalog/${b.key}`, '/mods/catalog/catalog.json'].sort());

    const two = await open();
    expect(await readdir(two.dir)).toEqual([]);
    expect((await two.list()).map((i) => i.name)).toEqual(['Renamed', undefined]);
    for (const p of [a, b]) expect(new Uint8Array(await (await fetch(`${two.base}/catalog/${p.key}`)).arrayBuffer())).toEqual(p.b);
    expect(await readdir(two.dir)).toEqual([b.key]);
    const { url } = await (await fetch(`${two.base}/catalog-link/${a.key}`)).json() as { url: string };
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(a.b);

    await two.admin('PATCH', `/${a.key}`, '{"visible":false}');
    expect((await fetch(`${two.base}/catalog-link/${a.key}`)).status).toBe(404);
    expect((await two.admin('DELETE', `/${a.key}`)).status).toBe(200);
    expect(store.has(`/mods/catalog/${a.key}`)).toBe(false);
  });
  it('rides out a hiccup, and undoes a change that could not be saved', async () => {
    const s = await open(), a = await make('A');
    broken = 2;
    expect((await s.admin('PUT', `/${a.key}`, a.b)).status).toBe(201);
    status = 403;
    only = 'PUT';
    broken = 1;
    const res = await s.admin('PATCH', `/${a.key}`, '{"name":"Lost"}');
    expect([res.status, (await res.json() as { error: string }).error]).toEqual([502, 'Not saved. Storage answered 403 Trouble']);
    expect((await s.list())[0]!.name).toBeUndefined();
    broken = 1;
    expect((await s.admin('DELETE', `/${a.key}`)).status).toBe(502);
    expect(await s.list()).toHaveLength(1);
  });
  it('builds on what another server saved, and keeps its hands off when it cannot tell', async () => {
    const one = await open(), two = await open(), a = await make('A'), b = await make('B');
    await one.admin('PUT', `/${a.key}`, a.b);
    expect((await two.admin('PUT', `/${b.key}`, b.b)).status).toBe(201);
    expect((await (await one.admin('GET')).json() as CatalogItem[]).map((i) => i.key)).toEqual([a.key, b.key]);
    status = 403; only = 'GET'; broken = 1;
    expect((await one.admin('PATCH', `/${a.key}`, '{"name":"No"}')).status).toBe(503);
    expect(JSON.parse(String(store.get('/mods/catalog/catalog.json')))).toHaveLength(2);
  });
  it('takes compressed mods, and swaps in the compressed one for a mod it had loose', async () => {
    const s = await open(), a = await make('A'), gz = gzipSync(a.b), object = `/mods/catalog/${a.key}`;
    const put = (body: Uint8Array) => s.admin('PUT', `/${a.key}`, new Uint8Array(body));
    expect((await put(gzipSync(Buffer.from('something else')))).status).toBe(400);
    expect((await put(gz.subarray(0, -9))).status).toBe(400);
    expect(store.size).toBe(0);
    // As kept before there was compression.
    store.set(object, Buffer.from(a.b));
    store.set('/mods/catalog/catalog.json', Buffer.from(JSON.stringify([{ key: a.key, size: a.b.length, manifest: { kind: 'car', id: 'x', name: 'A' }, visible: false, name: 'Mine', addedAt: 5 }])));
    expect((await s.admin('GET', '')).status).toBe(200);
    expect((await fetch(`${s.base}/catalog/${a.key}`)).status).toBe(404); // hidden
    const res = await put(gz);
    expect([res.status, await res.json()]).toEqual([200, { key: a.key, size: a.b.length, packed: gz.length, manifest: { kind: 'car', id: 'x', name: 'A' }, visible: false, name: 'Mine', addedAt: 5 }]);
    expect(new Uint8Array(gunzipSync(store.get(object)!))).toEqual(a.b);
    await s.admin('PATCH', `/${a.key}`, '{"visible":true}');
    expect(gunzipSync(await (await fetch(`${s.base}/catalog/${a.key}`)).arrayBuffer())).toEqual(Buffer.from(a.b));
  });
  it('never replaces a catalogue it could not read', async () => {
    store.set('/mods/catalog/catalog.json', Buffer.from('[]'));
    status = 403;
    broken = 99;
    const s = await open(), a = await make('A');
    expect((await s.admin('PUT', `/${a.key}`, a.b)).status).toBe(503);
    expect((await s.admin('GET')).status).toBe(503);
    expect(await s.list()).toEqual([]);
    expect(puts).toBe(0);
  });
});
