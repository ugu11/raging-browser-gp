// Lobbies spread over two servers that share a Redis. Skipped where redis-server is not installed.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { timing } from '../server/lobby.ts';
import { RedisLobbies } from '../server/redis.ts';
import { LobbyManager } from '../server/rooms.ts';
import { decodeState, encodeState, type ClientMessage, type LobbyState, type ServerMessage } from '../shared/protocol.ts';

Object.assign(timing, { reconnectMs: 400, lightsMs: 20, finishWaitMs: 300 });
const car = { key: 'builtin-car', name: 'Starter GT' }, all: { session: { close(): void } }[] = [];
function client(m: LobbyManager) {
  const inbox: ServerMessage[] = [], frames: Uint8Array[] = [];
  let closed = false;
  const s = m.connect({ send: (d) => { typeof d === 'string' ? inbox.push(JSON.parse(d)) : frames.push(d); }, close() { closed = true; s.close(); }, buffered: () => 0 }, '1.1.1.1');
  const last = <T extends ServerMessage['t']>(t: T) => inbox.findLast((x) => x.t === t) as Extract<ServerMessage, { t: T }>;
  const c = {
    inbox, frames, last, session: s, send: (msg: ClientMessage) => s.text(JSON.stringify(msg)), get closed() { return closed; },
    get state(): LobbyState | undefined { return (inbox.findLast((x) => x.t === 'state' || x.t === 'joined') as { state: LobbyState } | undefined)?.state; },
  };
  all.push(c);
  return c;
}
const until = (what: () => unknown) => expect.poll(what, { timeout: 3000, interval: 10 }).toBeTruthy();
const drive = (x: number) => new Uint8Array(encodeState({ time: 5, x, y: 2, z: -3, qx: 0, qy: 1, qz: 0, qw: 0, vx: 50, vy: 0, vz: -1, steer: 0, rpm: 4000, gear: 1, braking: false, sliding: false, throttle: true, done: false, progress: 0.5 }));

describe.skipIf(spawnSync('redis-server', ['--version']).status !== 0)('lobbies on two servers', () => {
  let redis: ChildProcess, one: LobbyManager, two: LobbyManager;
  const stores: RedisLobbies[] = [], url = () => `redis://127.0.0.1:${port}`;
  let port = 0;
  const server = (lifetime?: number) => { const s = new RedisLobbies(url()); stores.push(s); return new LobbyManager(s, lifetime); };
  beforeAll(async () => {
    const probe = createServer().listen(0);
    port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    redis = spawn('redis-server', ['--port', String(port), '--save', '', '--bind', '127.0.0.1'], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((ok) => redis.stdout!.on('data', (d) => { if (/Ready to accept/.test(d)) ok(); }));
    [one, two] = [server(), server()];
  });
  afterEach(() => { for (const c of all.splice(0)) c.session.close(); });
  afterAll(() => { stores.forEach((s) => s.close()); redis.kill(); });

  async function pair(password?: string) {
    const a = client(one), b = client(two);
    a.send({ t: 'create', name: 'Ana', car, password });
    await until(() => a.state);
    b.send({ t: 'join', code: a.state!.code, name: 'Bo', car, password });
    await until(() => a.state!.players.length === 2 && b.state);
    return { a, b, code: a.state!.code };
  }
  async function racing() {
    const p = await pair();
    p.b.send({ t: 'ready', ready: true });
    await until(() => p.a.state!.players[1]!.ready);
    p.a.send({ t: 'start' });
    await until(() => p.a.last('race') && p.b.last('race'));
    p.a.send({ t: 'gridded' }); p.b.send({ t: 'gridded' });
    await until(() => p.a.state!.startAt && p.a.state!.startAt === p.b.state!.startAt);
    return p;
  }

  it('joins across servers, and still wants the password', async () => {
    const { a, b, code } = await pair('box'), c = client(two);
    c.send({ t: 'join', code, name: 'x', car });
    await until(() => c.last('error'));
    expect(c.last('error').code).toBe('password');
    expect(b.state!.players.map((p) => p.name)).toEqual(['Ana', 'Bo']);
    a.send({ t: 'kick', id: b.last('joined').id });
    await until(() => b.closed);
    expect(b.last('error').code).toBe('kicked');
  });
  it('loses nothing when everyone talks at once', async () => {
    const { a, b } = await pair();
    for (let i = 1; i <= 20; i++) { a.send({ t: 'loading', value: i / 20 }); b.send({ t: 'loading', value: i / 20 }); }
    await until(() => a.state!.players.every((p) => p.loading === 1) && b.state!.players.every((p) => p.loading === 1));
  });
  it('runs a race: one start, cars both ways, results once the wait is over', async () => {
    const { a, b } = await racing();
    expect(a.inbox.filter((m) => m.t === 'race')).toHaveLength(1);
    a.session.binary(drive(1)); b.session.binary(drive(2));
    await until(() => a.frames.length && b.frames.length);
    const seen = (c: typeof a) => [c.frames[0]![0], decodeState(new DataView(c.frames[0]!.buffer, c.frames[0]!.byteOffset), 1)!.x];
    expect([seen(a), seen(b)]).toEqual([[1, 2], [0, 1]]);
    b.send({ t: 'lap', laps: 3, best: 60, total: 190, finished: true });
    await until(() => a.state!.phase === 'results' && b.state!.phase === 'results');
    expect(a.state!.results.map((r) => [r.name, r.time])).toEqual([['Bo', 190], ['Ana', null]]);
  });
  it('moves a driver to a new connection on another server mid-race without anyone noticing', async () => {
    const { a, b, code } = await racing(), from = b.inbox.length, again = client(one);
    again.send({ t: 'resume', code, token: b.last('joined').token });
    await until(() => again.state && b.closed);
    expect(b.inbox.slice(from).filter((m) => m.t === 'error')).toEqual([]);
    expect(again.last('race')).toBeUndefined(); // already on track
    expect(a.inbox.some((m) => m.t === 'state' && m.state.players.some((p) => !p.connected))).toBe(false);
    again.session.binary(drive(7));
    await until(() => a.frames.length);
  });
  it('carries on when the server everyone was on is gone', async () => {
    const { a, b, code } = await racing(), three = server(), [x, y] = [client(three), client(three)];
    a.session.close(); b.session.close();
    await Promise.all([a.session.settled(), b.session.settled()]);
    x.send({ t: 'resume', code, token: a.last('joined').token });
    y.send({ t: 'resume', code, token: b.last('joined').token });
    await until(() => x.state && y.state?.players.every((p) => p.connected));
    expect(x.state).toMatchObject({ phase: 'race', hostId: a.last('joined').id });
    for (const c of [x, y]) c.send({ t: 'lap', laps: 3, best: 60, total: 190, finished: true });
    await until(() => x.state!.phase === 'results');
  });
  it('frees the seat of someone who does not come back, and forgets empty lobbies', async () => {
    const { a, b, code } = await pair();
    a.session.close();
    await until(() => b.state!.players.length === 1);
    expect(b.state!.hostId).toBe(b.last('joined').id);
    b.send({ t: 'leave' });
    await b.session.settled();
    expect(await one.find(code)).toBeNull();
    await until(() => !one.rooms.size && !two.rooms.size);
  });
  it('gives up the seat of a server that was cut off without a word', async () => {
    const cut = server(-30_000 + 200), a = client(one), b = client(cut);
    a.send({ t: 'create', name: 'Ana', car });
    await until(() => a.state);
    b.send({ t: 'join', code: a.state!.code, name: 'Bo', car });
    await until(() => a.state!.players.length === 2);
    await until(() => a.state!.players.length === 1);
  });
  it('says so when the store is out of reach', async () => {
    const lost = new RedisLobbies('redis://127.0.0.1:1'), c = client(new LobbyManager(lost));
    c.send({ t: 'create', name: 'x', car });
    await expect.poll(() => c.last('error')?.code, { timeout: 12_000 }).toBe('offline');
    lost.close();
  }, 15_000);
});
