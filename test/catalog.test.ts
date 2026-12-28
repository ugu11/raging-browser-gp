import { createHash } from 'node:crypto';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Catalog } from '../server/catalog.ts';
import { effectiveManifest, type CatalogItem } from '../shared/catalog.ts';
import { Pack } from '../src/ac/pack.ts';

const PASSWORD = 'correct horse', limits = { file: 5000, total: 6000 };
const pack = (name: string, size = 100) => Pack.build({ kind: 'car', id: 'x', name, specs: { mass: 1000, power: 200e3, topSpeed: 70, drive: 'RWD', gears: 6, maxRpm: 7000 } }, [{ path: 'x.kn5', data: new Uint8Array(size) }]);
const bytesOf = async (p: Pack) => new Uint8Array(await p.blob.arrayBuffer());
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('admin catalogue', () => {
  let http: Server, base = '', dir = '', catalog: Catalog, token = '';
  const serve = (c: Catalog, ip = () => '1.1.1.1') => new Promise<[Server, string]>((ok) => {
    const s = createServer((q, r) => void c.handle(q, r, q.url!, ip()));
    s.listen(0, () => ok([s, `http://localhost:${(s.address() as AddressInfo).port}/api`]));
  });
  const admin = (method: string, path = '', body?: BodyInit, auth = token) => fetch(`${base}/admin/catalog${path}`, { method, body, headers: { authorization: `Bearer ${auth}` } });
  const visible = async () => (await (await fetch(`${base}/catalog`)).json()) as CatalogItem[];
  let ip = '1.1.1.1';
  const login = (password: unknown, to = base) => fetch(`${to}/admin/login`, { method: 'POST', body: JSON.stringify({ password }) });
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'rbgp-'));
    catalog = new Catalog(dir, PASSWORD, limits);
    await catalog.open();
    [http, base] = await serve(catalog, () => ip);
    token = ((await (await login(PASSWORD)).json()) as { token: string }).token;
  });
  afterAll(() => { http.close(); });

  it('is off without a password worth the name', async () => {
    for (const p of ['', 'short']) {
      const c = new Catalog(await mkdtemp(join(tmpdir(), 'rbgp-')), p, limits);
      await c.open();
      const [s, url] = await serve(c);
      expect((await login(p, url)).status).toBe(403);
      expect((await fetch(`${url}/admin/catalog`)).status).toBe(403);
      expect(await (await fetch(`${url}/catalog`)).json()).toEqual([]);
      s.close();
    }
  });
  it('refuses every admin action without a session', async () => {
    const b = await bytesOf(pack('No')), key = hash(b);
    for (const auth of ['', 'undefined', 'f'.repeat(64)]) for (const [m, body] of [['GET'], ['PUT', b], ['PATCH', '{}'], ['DELETE']] as const) {
      expect((await admin(m, m === 'GET' ? '' : `/${key}`, body, auth)).status).toBe(401);
    }
    expect(await visible()).toEqual([]);
  });
  it('slows down password guessing per address', async () => {
    ip = '6.6.6.6';
    for (const p of [null, 5, '', 'a', 'b', 'c', 'd', 'e']) expect((await login(p)).status).toBe(401);
    expect((await login(PASSWORD)).status).toBe(429);
    ip = '1.1.1.1';
    expect((await login(PASSWORD)).status).toBe(200);
  });
  it('rejects damaged, foreign and oversized files and keeps nothing of them', async () => {
    const b = await bytesOf(pack('Car')), junk = new Uint8Array(50).fill(7), big = await bytesOf(pack('Big', 6000));
    expect((await admin('PUT', `/${'0'.repeat(64)}`, b)).status).toBe(400);
    expect((await admin('PUT', `/${hash(junk)}`, junk)).status).toBe(400);
    expect((await admin('PUT', `/${hash(big)}`, big)).status).toBe(413);
    expect((await admin('PUT', '/..%2f..%2fetc', b)).status).toBe(400);
    expect(await readdir(dir)).toEqual([]);
  });
  it('adds, retunes, hides and deletes, and remembers it after a restart', async () => {
    const b = await bytesOf(pack('Car', 3000)), key = hash(b), more = await bytesOf(pack('More', 4000));
    expect((await admin('PUT', `/${key}`, b)).status).toBe(201);
    expect((await admin('PUT', `/${key}`, b)).status).toBe(200);
    expect((await admin('PUT', `/${hash(more)}`, more)).status).toBe(507);
    expect(new Uint8Array(await (await fetch(`${base}/catalog/${key}`)).arrayBuffer())).toEqual(b);

    await admin('PATCH', `/${key}`, JSON.stringify({ name: ' Fast\u0000 car ', specs: { mass: 1, grip: 1.4, power: 'lots', drive: 'AWD', gears: 99 }, outlines: { '': '<script>' }, key: 'x' }));
    const [item] = await visible();
    expect(effectiveManifest(item!)).toMatchObject({ name: 'Fast car', specs: { mass: 300, grip: 1.4, power: 200e3, drive: 'AWD', gears: 6 } });
    expect(item!.outlines).toEqual({});
    await admin('PATCH', `/${key}`, JSON.stringify({ specs: { engine: { cylinders: 8, layout: 'V', flatPlane: true, aspiration: 'turbo', idle: 1, x: 1 } } }));
    expect(effectiveManifest((await visible())[0]!).specs!.engine).toEqual({ cylinders: 8, layout: 'V', flatPlane: true, aspiration: 'turbo' });
    for (const engine of ['V8', { cylinders: 1e9, layout: 'V', aspiration: 'toString' }, null, []]) {
      await admin('PATCH', `/${key}`, JSON.stringify({ specs: { engine } }));
      expect((await visible())[0]!.specs).toBeUndefined();
    }
    // The class, also as an admin page from before there were classes sends it, and as it was stored then.
    const kind = async (specs: object) => { await admin('PATCH', `/${key}`, JSON.stringify({ specs })); const i = (await visible())[0]!; return [i.specs, effectiveManifest(i).specs!.class]; };
    expect(await kind({ class: 'formula' })).toEqual([{ class: 'formula' }, 'formula']);
    expect(await kind({ race: true })).toEqual([{ race: true }, 'gt']);
    expect(await kind({ race: false })).toEqual([{ race: false }, 'sports']);
    for (const bad of ['toString', 'spaceship', 5]) expect(await kind({ class: bad })).toEqual([undefined, 'sports']);
    // More power or an old "race car" edit on a car that already knows its class.
    expect(await kind({ power: 1000e3 })).toEqual([{ power: 1000e3 }, 'sports']);
    const known = { ...(await visible())[0]!, specs: { race: true } };
    known.manifest = { ...known.manifest, specs: { ...known.manifest.specs!, class: 'road' } };
    expect(effectiveManifest(known).specs!.class).toBe('gt');
    await admin('PATCH', `/${key}`, JSON.stringify({ specs: {} }));
    expect(effectiveManifest((await visible())[0]!).specs!.mass).toBe(1000);

    await admin('PATCH', `/${key}`, JSON.stringify({ visible: false }));
    expect(await visible()).toEqual([]);
    expect((await fetch(`${base}/catalog/${key}`)).status).toBe(404);
    expect(await catalog.pathOf(key)).toBe(join(dir, key)); // a lobby already using it carries on

    await writeFile(join(dir, `${key}.aa.part`), 'left over');
    const again = new Catalog(dir, PASSWORD, limits);
    await again.open();
    expect(await again.pathOf(key)).toBeTruthy();
    expect((await readdir(dir)).sort()).toEqual([key, 'catalog.json'].sort());

    expect((await admin('DELETE', `/${key}`)).status).toBe(200);
    expect(await readdir(dir)).toEqual(['catalog.json']);
  });
});
