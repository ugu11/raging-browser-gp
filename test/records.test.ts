import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { Accounts, boardOf } from '../server/accounts.ts';
import { Firestore, type Write } from '../server/firestore.ts';
import type { CarRecord, Records, SignedIn } from '../shared/accounts.ts';
import { fakeFirestore } from './fake-firestore.ts';

const servers: Server[] = [], PASSWORD = 'correct horse', SPA = { key: 'a'.repeat(64), layout: '', name: 'Spa' }, RING = { key: 'b'.repeat(64), layout: 'gp', name: 'Ring, GP' };
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } vi.restoreAllMocks(); });
const listen = async (s: Server) => { servers.push(s); await new Promise<void>((ok) => s.listen(0, ok)); return `http://localhost:${(s.address() as AddressInfo).port}`; };

async function start() {
  const db = new Firestore({ project: 'demo', base: await listen(fakeFirestore()) }), accounts = new Accounts(db), reads = vi.spyOn(db, 'lowest');
  const base = await listen(createServer((q, r) => void accounts.handle(q, r, new URL(q.url!, 'http://x'), '1', () => q.headers.authorization === 'Bearer admin')));
  const call = async <T>(method: string, path: string, body?: unknown, token = '') => (await (await fetch(`${base}/api/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} })).json()) as T;
  return {
    db, call, reads: () => { const n = reads.mock.calls.length; reads.mockClear(); return n; },
    join: (name: string) => call<SignedIn>('POST', 'accounts', { name, password: PASSWORD }),
    drive: (who: SignedIn, track: object, time: number, car: string) => call('POST', 'times', { track, time, car }, who.token),
    all: () => call<Records>('GET', 'records'), of: async (car: string) => (await call<{ records: CarRecord[] }>('GET', `records?car=${encodeURIComponent(car)}`)).records,
  };
}

it('lists the record of every track, and of a car on every track', async () => {
  const { join, drive, all, of } = await start();
  expect(await all()).toEqual({ tracks: [], cars: [], more: false });
  const [a, b] = [await join('Ana'), await join('Ben')];
  await drive(a, SPA, 60_000, 'Fast'); await drive(a, SPA, 70_000, 'Slow'); await drive(b, SPA, 65_000, 'fast'); await drive(b, RING, 90_000, 'Fast');
  const r = await all();
  expect(r.cars).toEqual(['Fast', 'Slow']); // Slow is nobody's best, so only its own board knows it
  expect(r.tracks).toMatchObject([{ track: RING.key, layout: 'gp', name: 'Ring, GP', drivers: 1, cars: [0], best: { name: 'Ben', time: 90_000 } }, { name: 'Spa', drivers: 2, cars: [0, 1], best: { name: 'Ana', time: 60_000, car: 'Fast' } }]);
  expect((await of('FAST')).map((x) => [x.name, x.best.name, x.best.time])).toEqual([['Ring, GP', 'Ben', 90_000], ['Spa', 'Ana', 60_000]]);
  expect(await of('slow')).toMatchObject([{ name: 'Spa', best: { name: 'Ana', time: 70_000 } }]);
  expect(await of('No such car')).toEqual([]);
});

it('only reads again what changed', async () => {
  const { join, drive, all, of, reads } = await start(), a = await join('Ana');
  await drive(a, SPA, 60_000, 'Fast'); await drive(a, RING, 90_000, 'Fast');
  reads();
  await Promise.all([all(), all(), all()]);
  expect(reads()).toBe(4); // tracks, cars, and two boards, however many ask at once
  await all(); await of('Fast'); await of('Fast');
  expect(reads()).toBe(2);
  await drive(a, SPA, 59_000, 'Fast');
  reads();
  expect((await all()).tracks[1]!.best.time).toBe(59_000);
  expect(reads()).toBe(1);
  await drive(a, { ...SPA, layout: 'new', name: 'Spa, new' }, 50_000, 'Other');
  const r = await all();
  expect([r.tracks.map((t) => t.name), r.cars]).toEqual([['Ring, GP', 'Spa', 'Spa, new'], ['Fast', 'Other']]);
});

it('leaves out tracks and cars whose times are all gone', async () => {
  const { call, join, drive, all, of } = await start(), [a, b] = [await join('Ana'), await join('Ben')];
  await drive(a, SPA, 60_000, 'Fast'); await drive(a, RING, 80_000, 'Fast'); await drive(a, RING, 85_000, 'Slow'); await drive(b, RING, 90_000, 'Fast');
  expect((await all()).cars).toEqual(['Fast', 'Slow']);
  await call('DELETE', 'admin/drivers/ana/times', undefined, 'admin');
  const r = await all();
  expect(r.cars).toEqual(['Fast']);
  expect(r.tracks).toMatchObject([{ name: 'Ring, GP', drivers: 1, best: { name: 'Ben' }, cars: [0] }]);
  expect([(await of('Fast')).length, await of('Slow')]).toEqual([1, []]);
});

it('finds times from before cars had boards, and counts beyond the rows it reads', async () => {
  const { db, join, drive, all, of } = await start(), a = await join('Ana'), at = `boards/${boardOf(SPA.key, '')}/times`;
  await drive(a, SPA, 60_000, 'Classic');
  await db.commit([{ path: `${at}/old`, data: { name: 'Old', time: 50_000, car: 'classic', at: 1 } }, ...Array.from({ length: 60 }, (_, i) => ({ path: `${at}/d${i}`, data: { name: `D${i}`, time: 51_000 + i, car: 'Vintage', at: 1 } }))]);
  await drive(a, SPA, 59_000, 'Classic');
  expect(await all()).toMatchObject({ cars: ['classic', 'Vintage'], tracks: [{ drivers: 62, best: { name: 'Old' } }] });
  expect((await of('Classic'))[0]!.best.name).toBe('Old');
  expect((await of('vintage'))[0]!.best).toMatchObject({ name: 'D0', time: 51_000 });
});

it('stops at two hundred tracks, and tries again after a failure', async () => {
  const { db, all } = await start(), real = Firestore.prototype.lowest.bind(db);
  await db.commit(Array.from({ length: 205 }, (_, i): Write[] => { const track = `${i}`.padStart(64, '0'); return [{ path: `boards/${boardOf(track, '')}`, data: { track, layout: '', name: `T${1000 + i}` } }, { path: `boards/${boardOf(track, '')}/times/x`, data: { name: 'X', time: 60_000, car: 'C', at: 1 } }]; }).flat());
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let fail = true;
  vi.spyOn(db, 'lowest').mockImplementation(async (...a) => { if (fail && a[0]) { fail = false; throw new Error('down'); } return real(...a); });
  expect(await all()).toHaveProperty('error');
  const r = await all();
  expect([r.tracks.length, r.tracks[0]!.name, r.more]).toEqual([200, 'T1000', true]);
});
