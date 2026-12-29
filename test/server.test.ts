import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentStore } from '../server/content.ts';
import { timing } from '../server/lobby.ts';
import { LobbyManager } from '../server/rooms.ts';
import { decodeState, encodeState, type ClientMessage, type LobbyState, type ServerMessage } from '../shared/protocol.ts';

const car = { key: 'builtin-car', name: 'Starter GT' };
Object.assign(timing, { reconnectMs: 60, lightsMs: 20, finishWaitMs: 60 });

function client(m: LobbyManager, ip = '1.1.1.1') {
  const inbox: ServerMessage[] = [], frames: Uint8Array[] = [];
  const s = m.connect({ send: (d) => { typeof d === 'string' ? inbox.push(JSON.parse(d)) : frames.push(d); }, close() {}, buffered: () => 0 }, ip);
  const last = <T extends ServerMessage['t']>(t: T) => inbox.findLast((x) => x.t === t) as Extract<ServerMessage, { t: T }>;
  return {
    frames, last, close: () => s.close(), binary: s.binary, send: (msg: ClientMessage) => s.text(JSON.stringify(msg)),
    get state(): LobbyState { return (inbox.findLast((x) => x.t === 'state' || x.t === 'joined') as { state: LobbyState }).state; },
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function pair(password?: string) {
  const m = new LobbyManager(), a = client(m), b = client(m);
  a.send({ t: 'create', name: 'Ana', car, password });
  b.send({ t: 'join', code: a.state.code, name: 'Ana', car, password });
  return { m, a, b, code: a.state.code };
}

describe('private lobbies', () => {
  it('needs the code and password, and throttles guessing', () => {
    const { m, code } = pair('secret'), c = client(m, '9.9.9.9');
    c.send({ t: 'join', code: 'ZZZZZZ', name: 'x', car });
    expect(c.last('error').code).toBe('not-found');
    c.send({ t: 'join', code, name: 'x', car, password: 'nope' });
    expect(c.last('error').code).toBe('password');
    for (let i = 0; i < 20; i++) c.send({ t: 'join', code, name: 'x', car, password: `${i}` });
    c.send({ t: 'join', code, name: 'x', car, password: 'secret' });
    expect(c.last('error').code).toBe('slow-down');
    expect(c.last('joined')).toBeUndefined();
  });
  it('gives settings, kicking and starting to the host only', () => {
    const { a, b } = pair();
    expect(b.state.players.map((p) => p.name)).toEqual(['Ana', 'Ana 2']);
    b.send({ t: 'settings', settings: { ...b.state.settings, laps: 9 } });
    expect(a.state.settings.laps).toBe(3);
    a.send({ t: 'start' });
    expect(a.state.phase).toBe('lobby'); // Bo is not ready
    a.send({ t: 'kick', id: b.last('joined').id });
    expect(b.last('error').code).toBe('kicked');
    expect(a.state.players).toHaveLength(1);
  });
  it('lets the host choose time of day and weather for everyone, now and later', () => {
    const { m, a, b, code } = pair(), set = (s: object) => { a.send({ t: 'settings', settings: { ...a.state.settings, ...s } }); return b.state.settings; };
    expect(b.state.settings).toMatchObject({ time: 'day', weather: 'clear' });
    b.send({ t: 'settings', settings: { ...b.state.settings, weather: 'rain' } });
    expect(a.state.settings.weather).toBe('clear');
    expect(set({ time: 'sunset', weather: 'rain' })).toMatchObject({ time: 'sunset', weather: 'rain' });
    const late = client(m, '2.2.2.2');
    late.send({ t: 'join', code, name: 'Cy', car });
    expect(late.state.settings).toMatchObject({ time: 'sunset', weather: 'rain' });
    b.close();
    const again = client(m);
    again.send({ t: 'resume', code, token: b.last('joined').token });
    expect(again.state.settings).toMatchObject({ time: 'sunset', weather: 'rain' });
    set({ time: 'midnight', weather: { snow: 1 } });
    expect(a.state.settings).toMatchObject({ time: 'day', weather: 'clear' });
    // A browser from before there was weather leaves both out.
    a.send({ t: 'settings', settings: { ...a.state.settings, weather: 'overcast' } });
    const { time: _, weather: __, ...old } = a.state.settings;
    a.send({ t: 'settings', settings: old as never });
    expect(a.state.settings).toMatchObject({ time: 'day', weather: 'clear', laps: 3 });
  });
  it('keeps a dropped seat briefly, then hands the lobby over and cleans up', async () => {
    const { m, a, b, code } = pair();
    b.close();
    expect(a.state.players[1]!.connected).toBe(false);
    const again = client(m);
    again.send({ t: 'resume', code, token: b.last('joined').token });
    expect(a.state.players[1]!.connected).toBe(true);
    a.close();
    await wait(90);
    expect(again.state.hostId).toBe(b.last('joined').id);
    again.send({ t: 'leave' });
    expect(m.rooms.size).toBe(0);
  });
  it('runs a race: lights, relay, unfinished drivers, results', async () => {
    const { a, b } = pair();
    b.send({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    a.send({ t: 'gridded' });
    expect(a.state.startAt).toBeNull();
    b.send({ t: 'gridded' });
    expect(a.state.startAt).toBeGreaterThan(0);
    const s = { time: 5, x: 1.5, y: 2, z: -3, qx: 0, qy: 1, qz: 0, qw: 0, vx: 50, vy: 0, vz: -1, steer: 0.3, rpm: 4000, gear: -1, braking: true, sliding: false, throttle: true, done: true, progress: 0.5 };
    b.binary(new Uint8Array(encodeState(s)));
    await wait(60);
    const got = decodeState(new DataView(a.frames[0]!.buffer), 1)!;
    expect(a.frames[0]![0]).toBe(1);
    expect(got).toMatchObject({ x: 1.5, z: -3, vx: 50, rpm: 4000, gear: -1, braking: true, throttle: true, done: true, progress: 0.5 });
    expect(b.frames).toHaveLength(0);
    a.send({ t: 'lap', laps: 3, best: 60, total: 190, finished: true });
    await wait(90);
    expect(a.state.phase).toBe('results');
    expect(a.state.results.map((r) => r.time)).toEqual([190, null]);
  });
  it('keeps race types and their lengths within reason', () => {
    const { a } = pair(), set = (s: object) => { a.send({ t: 'settings', settings: { ...a.state.settings, ...s } }); return a.state.settings; };
    expect(a.state.settings).toMatchObject({ mode: 'laps', laps: 3 });
    expect(set({ mode: 'endurance', minutes: 1440 })).toMatchObject({ mode: 'endurance', minutes: 1440, laps: 3 });
    expect(set({ mode: 'rally' }).mode).toBe('rally');
    expect(set({ mode: 'drag', minutes: 1e9 })).toMatchObject({ mode: 'laps', minutes: 20 });
  });
  const start = (mode: 'laps' | 'endurance' | 'rally' | 'drift') => {
    const p = pair();
    p.a.send({ t: 'settings', settings: { ...p.a.state.settings, mode } });
    p.b.send({ t: 'ready', ready: true });
    p.a.send({ t: 'start' });
    return p;
  };
  it('ranks endurance by laps first, then by who finished them sooner', async () => {
    const { a, b } = start('endurance');
    b.send({ t: 'lap', laps: 9, best: 100, total: 1210, finished: true });
    a.send({ t: 'lap', laps: 10, best: 100, total: 1290, finished: true });
    expect(a.state.results.map((r) => [r.name, r.laps])).toEqual([['Ana', 10], ['Ana 2', 9]]);
    const c = start('endurance');
    c.a.send({ t: 'lap', laps: 5, best: 0.01, total: 0.05, finished: false }); // never gets round again
    c.b.send({ t: 'lap', laps: 3, best: 0.01, total: 0.06, finished: true });
    await wait(90);
    expect(c.a.state.results.map((r) => [r.name, r.time])).toEqual([['Ana', null], ['Ana 2', 0.06]]);
  });
  it('waits in endurance for the lap everyone is on', async () => {
    const { a, b } = start('endurance');
    b.send({ t: 'lap', laps: 5, best: 0.1, total: 0.5, finished: true });
    await wait(100); // longer than the usual wait, shorter than one and a half laps
    expect(a.state.phase).toBe('race');
    await wait(90);
    expect(a.state.phase).toBe('results');
  });
  it('ranks a rally stage by time and waits for those who set off later', async () => {
    const { a, b } = start('rally');
    a.send({ t: 'lap', laps: 1, best: 200, total: 200, finished: true });
    await wait(150);
    expect(a.state.phase).toBe('race');
    b.send({ t: 'lap', laps: 1, best: 190, total: 190, finished: true });
    expect(a.state.results.map((r) => r.time)).toEqual([190, 200]);
  });
  it('judges a drift event by the best run, then the second best', () => {
    const { a, b } = start('drift'), lap = (x: typeof a, laps: number, runs: unknown, total = laps * 60) => x.send({ t: 'lap', laps, total, finished: laps === 3, runs: runs as number[] });
    a.send({ t: 'gridded' }); b.send({ t: 'gridded' });
    lap(a, 1, [2000]); lap(a, 2, [2000, 900]); lap(a, 3, [2000, 900, 100]);
    expect(a.state.phase).toBe('race');
    lap(b, 1, [500]);
    lap(b, 2, [9000, 9000]); // the first run was worth 500
    lap(b, 2, [500, 1e9]); // nobody is that quick
    lap(b, 9, Array(9).fill(500)); // three runs were agreed
    lap(b, 2, [500, 2000]); lap(b, 3, [500, 2000, 1000]);
    expect(a.state.phase).toBe('results');
    expect(a.state.results.map((r) => [r.name, r.runs, r.bestLap])).toEqual([['Ana 2', [500, 2000, 1000], null], ['Ana', [2000, 900, 100], null]]);
    a.send({ t: 'back' });
    b.send({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    lap(b, 1, [70]); // starts from nothing again
    lap(b, 2, [70, 0]);
    b.send({ t: 'leave' });
    lap(a, 3, [0, 0, 0]);
    expect(a.state.results.map((r) => r.runs)).toEqual([[0, 0, 0]]);
  });
  it('ends a drift event some time after the first is done, and keeps the runs of the others', async () => {
    const { a, b } = start('drift');
    b.send({ t: 'lap', laps: 1, total: 0.02, finished: false, runs: [3000] });
    a.send({ t: 'lap', laps: 3, total: 0.03, finished: true }); // an older page knows nothing of points
    expect(a.state.phase).toBe('race');
    await wait(90);
    expect(a.state.results.map((r) => [r.name, r.runs, r.time])).toEqual([['Ana 2', [3000], null], ['Ana', [0, 0, 0], 0.03]]);
  });
  it('qualifies, lines the grid up by best lap, then races', () => {
    const { m, a, b, code } = pair(), ids = () => a.state.grid.map((id) => a.state.players.find((p) => p.id === id)!.name);
    const races = () => a.state.heat;
    a.send({ t: 'settings', settings: { ...a.state.settings, qualifying: 2 } });
    b.send({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    expect(a.state).toMatchObject({ phase: 'race', qualifying: true, heat: 1 });
    b.send({ t: 'lap', laps: 1, best: 58, total: 58, finished: false });
    expect(a.state.players.map((p) => p.best)).toEqual([null, 58]);
    a.send({ t: 'lap', laps: 2, best: 60, total: 121, finished: true, penalty: 5 });
    b.send({ t: 'lap', laps: 2, best: 58, total: 130, finished: true });
    expect(a.state).toMatchObject({ phase: 'grid', qualifying: false });
    expect(a.state.results.map((r) => [r.name, r.bestLap, r.penalty])).toEqual([['Ana 2', 58, 0], ['Ana', 60, 0]]);
    expect(ids()).toEqual(['Ana 2', 'Ana']);
    const c = client(m);
    c.send({ t: 'join', code, name: 'Cy', car });
    expect(ids()).toEqual(['Ana 2', 'Ana', 'Cy']);
    for (const x of [a, b]) x.send({ t: 'loading', value: 1 });
    b.send({ t: 'start' }); a.send({ t: 'start' });
    expect(races()).toBe(1); // only the host starts, and not while someone is still loading
    c.send({ t: 'loading', value: 1 });
    b.send({ t: 'car', car: { key: 'f'.repeat(64), name: 'Faster' } });
    expect(ids()).toEqual(['Ana', 'Ana 2', 'Cy']); // gave up pole
    for (const x of [a, b, c]) x.send({ t: 'loading', value: 1 });
    a.send({ t: 'start' });
    expect(a.state).toMatchObject({ phase: 'race', qualifying: false, heat: 2 });
    expect(a.state.players.map((p) => p.best)).toEqual([null, null, null]);
    for (const x of [a, b, c]) x.send({ t: 'lap', laps: 3, best: 60, total: 190, finished: true });
    expect(a.state.phase).toBe('results');
    a.send({ t: 'back' });
    expect(ids()).toEqual(['Ana', 'Ana 2', 'Cy']);
  });
  it('passes a setup on within its limits, and none for cars that drive as before', () => {
    const { a, b } = pair(), mine = () => b.state.players[0]!.car.setup;
    expect(mine()).toBeUndefined();
    a.send({ t: 'car', car: { ...car, setup: { power: 99, diff: 0.5, lock: 'x', wings: 3 } } as never });
    expect(mine()).toEqual({ power: 1.6, diff: 0.5 });
    a.send({ t: 'car', car: { ...car, setup: {} } });
    expect(mine()).toEqual({});
    for (const setup of [null, [], 'yes']) { a.send({ t: 'car', car: { ...car, setup } as never }); expect(mine()).toBeUndefined(); }
  });
  it('has no qualifying for rally stages', () => {
    const { a, b } = pair();
    a.send({ t: 'settings', settings: { ...a.state.settings, mode: 'rally', qualifying: 3 } });
    b.send({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    expect(a.state.qualifying).toBe(false);
  });
  it('has no qualifying for drifting either', () => {
    const { a, b } = pair();
    a.send({ t: 'settings', settings: { ...a.state.settings, mode: 'drift', laps: 500, qualifying: 3 } });
    expect(a.state.settings).toMatchObject({ mode: 'drift', laps: 3 });
    b.send({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    expect(a.state).toMatchObject({ phase: 'race', qualifying: false });
  });
  it('ignores malformed input', () => {
    const { a } = pair();
    for (const bad of ['', 'null', '[]', '{"t":"settings"}', '{"t":"car","car":{"key":"../../etc"}}', '{"t":"lap","laps":"x"}']) a.send(bad as never);
    expect(a.state.players[0]!.car.key).toBe('builtin-car');
  });
});

describe('mod sharing', () => {
  const lobbies = new LobbyManager();
  let http: Server, base = '';
  beforeAll(async () => {
    const store = new ContentStore(await mkdtemp(join(tmpdir(), 'rbgp-')), lobbies, { file: 1000, total: 1500, ttl: 1000 });
    await store.open();
    http = createServer((q, r) => void store.handle(q, r, q.url!.slice(1)));
    await new Promise<void>((ok) => http.listen(0, ok));
    base = `http://localhost:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => { http.close(); });
  it('only serves lobby members, only what the lobby uses, only if the hash matches', async () => {
    const a = client(lobbies), out = client(lobbies);
    a.send({ t: 'create', name: 'a', car });
    out.send({ t: 'create', name: 'b', car });
    const auth = (c: typeof a) => ({ 'x-lobby': c.state.code, 'x-token': c.last('joined').token });
    const data = randomBytes(900), key = createHash('sha256').update(data).digest('hex');
    const put = (k: string, body: Buffer, headers = auth(a)) => fetch(`${base}/${k}`, { method: 'PUT', body: new Uint8Array(body), headers }).then((r) => r.status);
    expect(await put(key, data, { 'x-lobby': 'NOPE22', 'x-token': 'x' })).toBe(403);
    expect(await put('0'.repeat(64), data)).toBe(400);
    expect(await put(key, data)).toBe(201);
    expect(await put(createHash('sha256').update('big').digest('hex'), randomBytes(1001))).toBe(413);
    expect(await put(createHash('sha256').update('more').digest('hex'), randomBytes(800))).toBe(507);
    const get = (c: typeof a) => fetch(`${base}/${key}`, { headers: auth(c) });
    expect((await get(a)).status).toBe(403);
    a.send({ t: 'car', car: { key, name: 'Mod' } });
    expect(Buffer.from(await (await get(a)).arrayBuffer())).toEqual(data);
    expect((await get(out)).status).toBe(403);
  });
});
