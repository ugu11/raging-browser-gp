import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Accounts } from '../server/accounts.ts';
import { Firestore, readServiceAccount } from '../server/firestore.ts';
import { encodeLap } from '../shared/lap.ts';
import { checkName, type Board, type SignedIn } from '../shared/accounts.ts';
import { fakeFirestore } from './fake-firestore.ts';

const listen = async (s: Server) => { await new Promise<void>((ok) => s.listen(0, ok)); return `http://localhost:${(s.address() as AddressInfo).port}`; };
const PASSWORD = 'correct horse', servers: Server[] = [];
afterAll(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

it('accepts names people have and refuses look-alikes', () => {
  for (const ok of ['Ana', 'João Ávila', 'max_33', 'A-B', ' Zoë ']) expect(checkName(ok)).toEqual({ name: ok.trim() });
  for (const bad of ['ab', 'x'.repeat(21), 'Аna' /* Cyrillic А */, 'a  b', '../x', 'a/b', '_x_', 'a\u200bb', 7, null]) expect(checkName(bad)).toHaveProperty('problem');
});

describe('service account', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const file = (token_uri = 'https://oauth2.googleapis.com/token') => ({ project_id: 'p', client_email: 'a@b', private_key: privateKey, token_uri });
  it('is read however it was pasted, and never repeated in an error', () => {
    const json = JSON.stringify(file());
    for (const t of [json, JSON.stringify(file(), null, 2), json.replaceAll('\\n', '\n'), Buffer.from(json).toString('base64')]) expect(readServiceAccount(t).private_key).toBe(privateKey);
    expect(() => readServiceAccount('{"private_key":"hush"')).toThrow(/^(?!.*hush).*Paste the whole JSON file/);
    expect(Firestore.fromEnv({})).toBeUndefined();
  });
  it('signs in with a valid token once and reuses it', async () => {
    let signIns = 0, asked = '', claims: Record<string, unknown> = {};
    const google = createServer(async (q, r) => {
      let text = '';
      for await (const c of q) text += c;
      if (q.url === '/token') {
        const [h, c, s] = new URLSearchParams(text).get('assertion')!.split('.') as [string, string, string];
        claims = JSON.parse(Buffer.from(c, 'base64url').toString());
        signIns++;
        return void r.end(JSON.stringify(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, s, 'base64url') ? { access_token: 'yes' } : { error: 'invalid_grant' }));
      }
      asked = q.url!;
      if (q.headers.authorization !== 'Bearer yes') return void r.writeHead(401).end('{}');
      r.writeHead(404).end('{"error":{"status":"NOT_FOUND","message":"Document \\"projects/p/databases/(default)/documents/x/y\\" not found."}}');
    });
    servers.push(google);
    const base = await listen(google), db = new Firestore({ project: 'p', base, account: file(`${base}/token`) });
    expect(await Promise.all([db.get('x/y'), db.get('x/y')])).toEqual([null, null]);
    expect(signIns).toBe(1);
    expect(asked).toBe('/v1/projects/p/databases/raging-browser-gp/documents/x/y');
    await new Firestore({ project: 'p', database: '(default)', base, account: file(`${base}/token`) }).get('x/y');
    expect(asked).toBe('/v1/projects/p/databases/(default)/documents/x/y');
    expect(claims).toMatchObject({ iss: 'a@b', aud: `${base}/token`, scope: 'https://www.googleapis.com/auth/datastore' });
  });
});

// Runs against the real emulator when FIRESTORE_EMULATOR_HOST names one.
describe('accounts and leaderboards', () => {
  let base = '', db: Firestore, ip = 0;
  const run = Date.now().toString(36).slice(-5), named = (n: string) => `${n}-${run}`, TRACK = { key: 'builtin-track', layout: run, name: 'Starter Raceway' };
  const call = async (method: string, path: string, body?: unknown, token = '', from = `${++ip}`) => {
    const res = await fetch(`${base}/api/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'x-ip': from, ...(token && { authorization: `Bearer ${token}` }) } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const join = async (n: string) => (await call('POST', 'accounts', { name: named(n), password: PASSWORD })).body as SignedIn;
  const drive = (who: SignedIn, time: unknown, track: unknown = TRACK) => call('POST', 'times', { track, time, car: 'Starter GT' }, who.token);
  const board = async (token = '', layout = TRACK.layout) => (await call('GET', `times?track=builtin-track&layout=${layout}`, undefined, token)).body as Board;
  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    if (process.env.FIRESTORE_EMULATOR_HOST) db = Firestore.fromEnv(process.env)!;
    else { const f = fakeFirestore(); servers.push(f); db = new Firestore({ project: 'demo', base: await listen(f) }); }
    const accounts = new Accounts(db);
    const http = createServer((q, r) => void accounts.handle(q, r, new URL(q.url!, 'http://x'), String(q.headers['x-ip']), () => q.headers.authorization === 'Bearer admin'));
    servers.push(http);
    base = await listen(http);
  });

  it('makes an account once per name, whatever the capitals', async () => {
    const both = await Promise.all([call('POST', 'accounts', { name: named('Ana'), password: PASSWORD }), call('POST', 'accounts', { name: named('ANA'), password: PASSWORD })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await call('POST', 'accounts', { name: named('Bo'), password: 'short' })).body.error).toContain('8 characters');
    const saved = JSON.stringify(await db.get(`accounts/${named('ana')}`)), { token } = both.find((r) => r.status === 201)!.body;
    expect(saved).not.toContain(PASSWORD);
    expect(saved).not.toContain(token.split('.')[1]);
    expect((await call('GET', 'accounts/me', undefined, token)).body.name.toLowerCase()).toBe(named('ana'));
  });
  it('signs in and out', async () => {
    const a = await join('Cid'), name = named('cid');
    expect((await call('POST', 'accounts/session', { name, password: 'wrong wrong' })).status).toBe(403);
    expect((await call('POST', 'accounts/session', { name: named('nobody'), password: PASSWORD })).body).toEqual({ error: 'Wrong name or password' });
    const b = (await call('POST', 'accounts/session', { name, password: PASSWORD })).body as SignedIn;
    expect(b.name).toBe(named('Cid'));
    await call('DELETE', 'accounts/session', undefined, a.token);
    expect((await call('GET', 'accounts/me', undefined, a.token)).status).toBe(401);
    expect((await call('GET', 'accounts/me', undefined, b.token)).status).toBe(200);
    for (const bad of ['', 'x', `${b.token}x`, `${Buffer.from('../boards').toString('base64url')}.${'a'.repeat(43)}`]) expect((await call('GET', 'accounts/me', undefined, bad)).status).toBe(401);
  });
  it('slows down guessing', async () => {
    await join('Dee');
    const guess = (password: string) => call('POST', 'accounts/session', { name: named('Dee'), password }, '', 'guesser');
    for (let i = 0; i < 10; i++) expect((await guess(`guess number ${i}`)).status).toBe(403);
    expect((await guess(PASSWORD)).status).toBe(429);
    expect((await call('POST', 'accounts/session', { name: named('Dee'), password: PASSWORD })).status).toBe(200);
  });
  it('changes the password and ends the other sessions', async () => {
    const a = await join('Eva');
    expect((await call('PATCH', 'accounts/me', { password: 'not the one', next: 'battery staple' }, a.token)).status).toBe(403);
    const b = (await call('PATCH', 'accounts/me', { password: PASSWORD, next: 'battery staple' }, a.token)).body as SignedIn;
    expect((await call('GET', 'accounts/me', undefined, a.token)).status).toBe(401);
    expect((await call('GET', 'accounts/me', undefined, b.token)).status).toBe(200);
    expect((await call('POST', 'accounts/session', { name: named('Eva'), password: PASSWORD })).status).toBe(403);
  });
  it('keeps a board for each car, and the lap behind every record', async () => {
    const TR = { ...TRACK, layout: `${run}-cars` }, [a, b] = await Promise.all([join('Mia'), join('Ned')]);
    const lap = (seconds: number) => Buffer.from(encodeLap(Array.from({ length: Math.ceil(seconds * 10) + 1 }, (_, i) => ({ x: i, y: 0, z: seconds, qx: 0, qy: 0, qz: 0, qw: 1, part: i / (seconds * 10) })), 0.1, seconds)).toString('base64');
    const go = async (who: SignedIn, time: number, car: string, with_: unknown = lap(time / 1000)) => (await call('POST', 'times', { track: TR, time, car, carKey: `key-of-${car}`.replaceAll(' ', '-'), lap: with_ }, who.token)).body;
    const get = async (what: 'times' | 'ghost', car?: string, token = '') => (await call('GET', `${what}?${new URLSearchParams({ track: TR.key, layout: TR.layout, ...(car && { car }) })}`, undefined, token)).body;
    expect(await get('ghost')).toEqual({ ghost: null });
    expect(await go(a, 60_000, 'Fast car')).toMatchObject({ improved: true, rank: 1, car: { improved: true, rank: 1, time: 60_000 } });
    // Slower than their best lap, but the best with this car.
    expect(await go(a, 70_000, 'Slow car')).toEqual({ improved: false, rank: 1, time: 60_000, car: { improved: true, rank: 1, time: 70_000 } });
    expect(await go(b, 69_000, 'slow CAR')).toEqual({ improved: true, rank: 2, time: 69_000, car: { improved: true, rank: 1, time: 69_000 } });
    expect((await get('times')).rows.map((r: any) => [r.name, r.time])).toEqual([[a.name, 60_000], [b.name, 69_000]]);
    expect(await get('times', 'Slow Car', a.token)).toMatchObject({ total: 2, rows: [{ name: b.name, time: 69_000 }, { name: a.name, time: 70_000 }], mine: { rank: 2, time: 70_000 } });
    expect((await get('ghost')).ghost).toEqual({ name: a.name, time: 60_000, car: 'Fast car', carKey: 'key-of-Fast-car', lap: lap(60) });
    expect((await get('ghost', 'slow car')).ghost).toMatchObject({ name: b.name, time: 69_000 });
    // A lap that is not one does not cost the driver the time, and an old lap is never shown for it.
    expect(await go(b, 68_000, 'Slow car', 'bm90IGEgbGFw')).toMatchObject({ car: { rank: 1, time: 68_000 } });
    expect(await get('ghost', 'slow car')).toEqual({ ghost: null });
    expect((await call('GET', `admin/drivers/${encodeURIComponent(b.name)}`, undefined, 'admin')).body.times).toBe(1);
    // Times go with their driver, from every board.
    await call('DELETE', 'accounts/me', { password: PASSWORD }, a.token);
    expect((await get('times')).rows.map((r: any) => r.name)).toEqual([b.name]);
    expect((await get('times', 'fast car')).rows).toEqual([]);
    expect(await get('ghost')).toEqual({ ghost: null });
  });
  it('counts times from before cars had their own boards', async () => {
    const TR = { ...TRACK, layout: `${run}-old` }, { createHash } = await import('node:crypto'), id = createHash('sha256').update(`${TR.key}|${TR.layout}`).digest('hex').slice(0, 40), a = await join('Oli');
    await db.commit([{ path: `boards/${id}/times/old`, data: { name: 'Old', time: 50_000, car: 'Classic', at: 1 } }, { path: `boards/${id}/times/other`, data: { name: 'Other', time: 40_000, car: 'Modern', at: 1 } }]);
    expect((await call('POST', 'times', { track: TR, time: 55_000, car: 'Classic' }, a.token)).body.car).toMatchObject({ rank: 2 });
    expect((await call('GET', `times?track=${TR.key}&layout=${TR.layout}&car=classic`)).body.rows.map((r: any) => r.name)).toEqual(['Old', a.name]);
  });
  it('keeps the best lap of each driver, per layout', async () => {
    const [a, b] = await Promise.all([join('Fay'), join('Gus')]);
    expect((await drive(a, 62_345)).body).toEqual({ improved: true, rank: 1, time: 62_345, car: { improved: true, rank: 1, time: 62_345 } });
    expect((await drive(b, 61_000)).body).toEqual({ improved: true, rank: 1, time: 61_000, car: { improved: true, rank: 1, time: 61_000 } });
    expect((await drive(a, 63_000)).body).toEqual({ improved: false, rank: 2, time: 62_345, car: { improved: false, rank: 2, time: 62_345 } });
    expect((await board()).rows.map((r) => [r.name, r.time, r.car])).toEqual([[b.name, 61_000, 'Starter GT'], [a.name, 62_345, 'Starter GT']]);
    expect((await drive(a, 60_500)).body.rank).toBe(1);
    expect(await board(b.token)).toMatchObject({ total: 2, mine: { rank: 2, time: 61_000 }, rows: [{ name: a.name, time: 60_500 }, { name: b.name }] });
    expect(await board('', `${run}-other`)).toEqual({ rows: [], total: 0, mine: null });
  });
  it('gives the best of each sector, and takes laps without', async () => {
    const TR = { ...TRACK, layout: `${run}-sectors` }, [a, b, c] = await Promise.all([join('Pia'), join('Quin'), join('Rui')]);
    const go = (who: SignedIn, time: number, sectors?: unknown) => call('POST', 'times', { track: TR, time, car: 'Starter GT', sectors }, who.token);
    await go(a, 60_000);
    expect((await board('', TR.layout)).sectors).toBeUndefined();
    // Sectors that do not add up do not cost the driver the time.
    expect((await go(b, 61_000, [20_000, 20_000, 20_000])).body.improved).toBe(true);
    expect((await board('', TR.layout)).sectors).toBeUndefined();
    await go(b, 60_900, [20_000, 21_000, 19_900]); await go(c, 62_000, [22_000, 20_500, 19_500]);
    expect(await board('', TR.layout)).toMatchObject({ total: 3, sectors: [20_000, 20_500, 19_500] });
    expect((await call('GET', `times?track=${TR.key}&layout=${TR.layout}&car=starter%20gt`)).body.sectors).toEqual([20_000, 20_500, 19_500]);
    // They go with the lap they belong to.
    await go(c, 59_000);
    expect((await board('', TR.layout)).sectors).toEqual([20_000, 21_000, 19_900]);
  });
  it('ranks drivers beyond the visible rows', async () => {
    const TR = { ...TRACK, layout: `${run}-full` }, a = await join('Hal');
    await drive(a, 90_000, TR);
    const { createHash } = await import('node:crypto'), id = createHash('sha256').update(`${TR.key}|${TR.layout}`).digest('hex').slice(0, 40);
    await db.commit(Array.from({ length: 60 }, (_, i) => ({ path: `boards/${id}/times/d${i}`, data: { name: `D${i}`, time: 70_000 + i, car: 'x', at: 1 } })));
    expect((await drive(a, 80_000, TR)).body.rank).toBe(61);
    const b = await board(a.token, TR.layout);
    expect([b.rows.length, b.total, b.mine]).toEqual([50, 61, { rank: 61, time: 80_000 }]);
  });
  it('refuses times that cannot be', async () => {
    const a = await join('Ivo');
    for (const t of [0, 4000, 60_000.5, '60000', null, 4e6, -1]) expect((await drive(a, t)).status).toBe(400);
    for (const t of [null, { key: 'builtin-car', layout: '' }, { key: '../accounts', layout: '' }, { key: 'builtin-track' }]) expect((await drive(a, 60_000, t)).status).toBe(400);
    expect((await call('POST', 'times', { track: TRACK, time: 60_000 })).status).toBe(401);
  });
  it('survives laps from two devices at once', async () => {
    const a = await join('Jan'), TR = { ...TRACK, layout: `${run}-rush` };
    await Promise.all([71_000, 70_000, 72_000].map((t) => drive(a, t, TR)));
    const { rows, mine } = await board(a.token, TR.layout);
    expect(rows.map((r) => r.time)).toEqual([70_000]);
    expect(mine).toEqual({ rank: 1, time: 70_000 });
  });
  it('deletes an account with its times', async () => {
    const a = await join('Kim'), TR = { ...TRACK, layout: `${run}-gone` };
    await drive(a, 65_000, TR);
    expect((await call('DELETE', 'accounts/me', { password: 'not the one' }, a.token)).status).toBe(403);
    expect((await call('DELETE', 'accounts/me', { password: PASSWORD }, a.token)).status).toBe(200);
    expect((await board('', TR.layout)).rows).toEqual([]);
    expect(await db.get(`accounts/${named('kim')}`)).toBeNull();
    expect((await call('POST', 'accounts', { name: named('Kim'), password: PASSWORD })).status).toBe(201);
  });
  it('lets the admin, and nobody else, reset passwords and clear times', async () => {
    const a = await join('Leo'), path = `admin/drivers/${encodeURIComponent(named('leo'))}`, TR = { ...TRACK, layout: `${run}-admin` };
    await drive(a, 20_000, TR);
    expect((await call('GET', path, undefined, a.token)).status).toBe(401);
    expect((await call('GET', path, undefined, 'admin')).body).toMatchObject({ name: a.name, times: 1 });
    await call('DELETE', `${path}/times`, undefined, 'admin');
    expect((await board('', TR.layout)).rows).toEqual([]);
    expect((await call('PATCH', path, { password: 'fresh start' }, 'admin')).status).toBe(200);
    expect((await call('GET', 'accounts/me', undefined, a.token)).status).toBe(401);
    expect((await call('POST', 'accounts/session', { name: a.name, password: 'fresh start' })).status).toBe(200);
    expect((await call('GET', 'admin/drivers/nobody-here', undefined, 'admin')).status).toBe(404);
  });
  it('says so when accounts are off or the database is out of reach', async () => {
    const at = async (a: Accounts) => { const s = createServer((q, r) => void a.handle(q, r, new URL(q.url!, 'http://x'), '1', () => false)); servers.push(s); return listen(s); };
    const off = await at(new Accounts(undefined));
    expect(await (await fetch(`${off}/api/accounts`)).json()).toEqual({ enabled: false });
    expect((await fetch(`${off}/api/times?track=builtin-track`)).status).toBe(403);
    const down = await at(new Accounts(new Firestore({ project: 'x', base: 'http://localhost:1' })));
    const r = await fetch(`${down}/api/times?track=builtin-track`);
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([502, 'Accounts cannot be reached right now. Try again in a moment']);
  });
});
