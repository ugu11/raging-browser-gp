import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { LobbyManager } from '../server/lobby.ts';
import type { ClientMessage, LobbyState, ServerMessage } from '../shared/protocol.ts';
import { loadCar } from '../src/ac/car.ts';
import type { Surface } from '../src/ac/collider.ts';
import { Spline } from '../src/ac/spline.ts';
import { parseIni } from '../src/ac/text.ts';
import { loadTrack, surfaceTable, type Track } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { boundary, onTrack, TrackLimits } from '../src/game/limits.ts';
import { CarPhysics, STEP } from '../src/game/physics.ts';
import { LapTracker } from '../src/game/tracker.ts';
import { autopilot, gpu, limits as gpuLimits, type Model } from './helpers.ts';

let track: Track, model: Model;
beforeAll(async () => {
  track = await loadTrack(buildBuiltinTrack(), '', gpu, gpuLimits, () => {});
  model = await loadCar(buildBuiltinCar(), 'Cobalt', gpu, gpuLimits);
});
const surface = (kind: Surface['kind'], valid?: boolean): Surface => ({ kind, grip: 1, drag: 0, valid });
const road = surface('road'), kerb = surface('kerb'), grass = surface('grass');
type Under = (Surface | null)[];
const four = (s: Surface | null): Under => [s, s, s, s];

/** A car carried along the line, `side` metres to its left, with its wheels on whatever the test says. */
function carried(rule: 'off' | 'lap' | 'race' = 'race', on = track, laps = 3, start = on.startS + 20) {
  const line = on.spline!, p = line.sample(start), at = new THREE.Vector3(p.x, p.y, p.z);
  const tracker = new LapTracker(on, { position: at, heading: p.heading }, laps), limits = new TrackLimits(on, tracker, rule);
  tracker.start(0);
  let s = start, t = 0;
  const car = { position: at.clone(), rotation: new THREE.Quaternion(), velocity: new THREE.Vector3(), heading: 0, shape: model.shape, under: four(road) };
  const go = (seconds: number, under: Under, o: { speed?: number; side?: number } = {}) => {
    const { speed = 40, side = 0 } = o, times: number[] = [];
    for (let i = 0; i < Math.round(seconds / STEP); i++) {
      s += speed * STEP;
      const q = line.sample(s);
      car.heading = q.heading;
      car.position.set(q.x + Math.cos(q.heading) * side, q.y, q.z - Math.sin(q.heading) * side);
      car.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), q.heading);
      car.velocity.set(0, 0, speed);
      car.under = under;
      const lap = limits.step(car, (t += STEP), STEP);
      if (lap !== null) times.push(lap);
    }
    return times;
  };
  /** Straight across the grass from one place on the line to another. */
  const across = (a: number, b: number, speed = 40) => {
    const p = line.sample(a), q = line.sample(b), from = new THREE.Vector3(p.x, p.y, p.z), to = new THREE.Vector3(q.x, q.y, q.z), n = Math.round(from.distanceTo(to) / speed / STEP);
    car.under = four(grass);
    car.velocity.set(0, 0, speed);
    for (let i = 1; i <= n; i++) { car.position.lerpVectors(from, to, i / n); limits.step(car, (t += STEP), STEP); }
    s = b;
  };
  return { tracker, limits, go, across, jump: (to: number) => { s = to; } };
}
/** Start of a bend where going straight for `length` metres of line saves between `min` and `max`. */
function bend(length: number, min: number, max: number) {
  const line = track.spline!;
  for (let s = 100; s < line.length - length; s += 2) {
    const p = line.sample(s), q = line.sample(s + length), saved = length - Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
    if (saved > min && saved < max) return s;
  }
  throw new Error('No such bend');
}

describe('what is off the track', () => {
  it('needs all four wheels outside; road and kerbs are inside', () => {
    const { limits, tracker, go } = carried();
    go(1, four(road)); go(2, four(kerb)); go(2, [grass, grass, grass, road]); go(2, [kerb, grass, grass, grass]);
    expect([tracker.lapValid, limits.warnings]).toEqual([true, 0]);
    go(1, four(grass)); go(1, four(road));
    expect([tracker.lapValid, limits.warnings]).toEqual([false, 1]);
    expect(limits.note).toBe('Track limits 1/3');
  });
  it('forgives a moment, and counts one excursion once', () => {
    const { limits, go } = carried();
    go(1, four(road));
    for (let i = 0; i < 5; i++) { go(0.2, four(grass)); go(0.1, four(road)); }
    expect(limits.warnings).toBe(0);
    for (let i = 0; i < 5; i++) { go(0.4, four(grass)); go(0.1, four(road)); }
    go(1, four(road));
    expect(limits.warnings).toBe(1);
  });
  it('ignores wheels in the air', () => {
    const { limits, tracker, go } = carried();
    go(1, four(road)); go(1.5, four(null)); go(1, [null, null, grass, grass]); go(1, four(road));
    expect([tracker.lapValid, limits.warnings]).toEqual([true, 0]);
    go(0.1, four(grass)); go(0.1, four(null)); go(1, [null, grass, grass, grass]); go(1, four(road));
    expect(limits.warnings).toBe(1);
  });
  it('honours the mod: run-off can be invalid, grass can be valid, the pit lane always is', () => {
    const t = surfaceTable(parseIni('[SURFACE_0]\nKEY=ROAD\nIS_VALID_TRACK=1\n[SURFACE_1]\nKEY=ROAD-RUNOFF\nIS_VALID_TRACK=0\n[SURFACE_2]\nKEY=GRASSCRETE\nIS_VALID_TRACK=1\n[SURFACE_3]\nKEY=PITLANE\nIS_VALID_TRACK=0\nIS_PITLANE=1\n[SURFACE_4]\nKEY=ASTRO'));
    const ok = (n: string) => onTrack(t.surfaces[t.find(n)]!);
    expect(['1ROAD_a', '1ROAD-RUNOFF_a', '1GRASSCRETE', '1PITLANE', '1ASTRO', '1KERB', '1GRASS', '1SAND'].map(ok)).toEqual([true, false, true, true, true, true, false, false]);
    const { limits, go } = carried();
    go(1, four(road)); go(1, four(t.surfaces[t.find('1ROAD-RUNOFF_a')]!)); go(1, four(road));
    expect(limits.warnings).toBe(1);
  });
  it('does not mind starting on the grass', () => {
    const { limits, tracker, go } = carried();
    go(1, four(grass)); go(1, four(road));
    expect([tracker.lapValid, limits.warnings]).toEqual([true, 0]);
  });
});

describe('tracks without useful surfaces', () => {
  const plain = (edges: boolean, kind: Surface = road): Track => {
    const spline = new Spline({ ...track.spline!.line, edges });
    return { ...track, spline, collider: { cast: (_o: unknown, _d: unknown, _f: number, out: { surface: Surface }) => { out.surface = kind; return true; } } as never };
  };
  it('picks surfaces, then the edges in the AI line, then nothing', () => {
    expect(track.spline!.line.edges).toBe(true);
    expect(boundary(track)).toBe('surfaces');
    expect(boundary(plain(true))).toBe('edges');
    expect(boundary(plain(false))).toBe('none');
    expect(boundary(plain(false, grass))).toBe('none'); // even the racing line is "grass"
  });
  it('uses the edges when the mod has them', () => {
    const { limits, go } = carried('race', plain(true));
    go(1, four(road)); go(1, four(road), { side: 7 }); go(1, four(road), { side: -7 });
    expect(limits.warnings).toBe(0);
    go(1, four(road), { side: 12 }); go(1, four(road));
    go(1, four(road), { side: -12 }); go(1, four(road));
    expect(limits.warnings).toBe(2);
  });
  it('never penalises when it cannot tell', () => {
    const { limits, tracker, go } = carried('race', plain(false));
    go(1, four(grass), { side: 12 }); go(1, four(road));
    expect([tracker.lapValid, limits.warnings]).toEqual([true, 0]);
  });
});

describe('laps and penalties', () => {
  it('does not take an invalid lap as the best', () => {
    const { tracker, go } = carried('lap'), L = track.spline!.length;
    go(1, four(road)); go(1, four(grass));
    go(L / 60, four(road), { speed: 60 });
    expect(tracker.lapsValid).toEqual([false]);
    expect(tracker.best).toBeUndefined();
    go(L / 50, four(road), { speed: 50 });
    expect(tracker.lapsValid).toEqual([false, true]);
    expect(tracker.best).toBe(tracker.lapTimes[1]);
    expect(tracker.best).toBeGreaterThan(tracker.lapTimes[0]!);
  });
  it('spoils both laps, but warns once, when off across the line', () => {
    const { tracker, limits, go } = carried('race', track, 3);
    go((track.spline!.length - 80) / 60, four(road), { speed: 60 }); go(3, four(grass)); go(1, four(road));
    expect([tracker.laps, tracker.lapsValid[0], tracker.lapValid, limits.warnings]).toEqual([1, false, false, 1]);
  });
  it('gives three warnings, then five seconds each time', () => {
    const { limits, go } = carried();
    const notes = [0, 1, 2, 3, 4].map(() => { go(1, four(road)); go(0.5, four(grass)); go(0.5, four(road)); return `${limits.note} ${limits.penalty}`; });
    expect(notes).toEqual(['Track limits 1/3 0', 'Track limits 2/3 0', 'Track limits 3/3 0', 'Track limits. 5 second penalty 5', 'Track limits. 5 second penalty 10']);
  });
  it('settles an excursion that is still going on at the finish', () => {
    const { tracker, limits, go } = carried('race', track, 1);
    go((track.spline!.length - 70) / 60, four(road), { speed: 60 }); go(2, four(grass));
    expect([tracker.finished, limits.warnings]).toEqual([true, 1]);
  });
  it('only spoils the lap in practice, and does nothing when switched off', () => {
    const practice = carried('lap'), off = carried('off');
    for (const { go } of [practice, off]) for (let i = 0; i < 5; i++) { go(1, four(road)); go(0.5, four(grass)); go(0.5, four(road)); }
    expect([practice.tracker.lapValid, practice.limits.warnings, practice.limits.penalty]).toEqual([false, 0, 0]);
    expect([off.tracker.lapValid, off.limits.warnings, off.limits.penalty, off.limits.note]).toEqual([true, 0, 0, '']);
  });
  it('does not warn a driver who gained nothing', () => {
    const slow = carried(), pushed = carried(), reset = carried(), at = bend(140, 12, 25), cutter = carried('race', track, 3, at - 40);
    slow.go(1, four(road)); slow.go(1, four(grass)); slow.go(1, four(grass), { speed: 20 }); slow.go(1, four(road));
    pushed.go(1, four(road)); pushed.limits.touched(); pushed.go(0.5, four(road)); pushed.go(1, four(grass)); pushed.go(1, four(road));
    reset.go(1, four(road)); reset.go(1, four(grass)); reset.tracker.respawn(); reset.limits.reset(); reset.go(1, four(road));
    // Slowing down does not excuse coming out further along.
    cutter.go(1, four(road)); cutter.across(at, at + 60); cutter.across(at + 60, at + 140, 20); cutter.go(1, four(road));
    expect([slow, pushed, reset, cutter].map((c) => c.limits.warnings)).toEqual([0, 0, 0, 1]);
    expect([slow, pushed, reset, cutter].every((c) => !c.tracker.lapValid)).toBe(true);
  });
});

describe('no ground won by cheating', () => {
  it('puts the car back where it left the track', () => {
    const at = bend(140, 12, 25), { tracker, limits, go, across } = carried('race', track, 3, at - 40);
    go(1, four(road));
    const before = tracker.progress, s = tracker.s;
    across(at, at + 140);
    expect(tracker.progress).toBeGreaterThan(before);
    const p = tracker.respawn(), q = track.spline!.sample(s);
    limits.reset();
    expect(p.position.distanceTo(new THREE.Vector3(q.x, q.y, q.z))).toBeLessThan(0.5);
    expect(tracker.progress).toBeCloseTo(before, 3);
  });
  it('refuses a long shortcut until the car has gone back', () => {
    const at = bend(240, 50, 90), { tracker, limits, go, across, jump } = carried('race', track, 3, at - 40);
    go(1, four(road));
    const before = tracker.progress;
    across(at, at + 240); go(2, four(road));
    expect(limits.warnings).toBe(0); // having to go back is enough
    expect(tracker.cut).toBe(true);
    expect(tracker.progress).toBeCloseTo(before, 2);
    jump(at); go(1, four(road));
    expect(tracker.cut).toBe(false);
    expect(tracker.progress * track.spline!.length).toBeCloseTo(before * track.spline!.length + 40, -1);
  });
  it('does not complete a lap by hopping over the line on the grass', () => {
    const at = bend(240, 50, 90), L = track.spline!.length, { tracker, go, across } = carried('race', { ...track, startS: at + 200 }, 3, at + 220);
    go((L - 220) / 60, four(road), { speed: 60 });
    expect(tracker.progress).toBeCloseTo(1 - 200 / L, 1);
    across(at, at + 240); go(1, four(road));
    expect([tracker.laps, tracker.cut]).toEqual([0, true]);
  });
  it('does not count shuttling over a single gate', () => {
    const gate = { left: new THREE.Vector3(10, 0, 0), right: new THREE.Vector3(-10, 0, 0) };
    const laps = new LapTracker({ ...track, spline: null, gates: [gate] }, { position: new THREE.Vector3(0, 0, -20), heading: 0 }, 0);
    laps.start(0);
    let t = 0;
    const go = (z: number, x = 0) => laps.update(new THREE.Vector3(x, 0, z), 0, 50, true, ++t);
    for (let i = 0; i < 4; i++) { go(200); go(-200); }
    expect(laps.laps).toBe(0);
    go(200); go(200, 100); go(-200, 100); go(-200); go(200);
    expect(laps.laps).toBe(1);
  });
});

describe('driving the starter track', () => {
  const drive = (route: Track, until: (t: LapTracker) => boolean) => {
    const c = new CarPhysics(model.shape, model.specs, track.collider), spawn = track.spawns[0]!;
    c.place(spawn.position, spawn.heading);
    const tracker = new LapTracker(track, spawn, 2), limits = new TrackLimits(track, tracker, 'race');
    tracker.start(0);
    for (let t = 0; t < 300 && !until(tracker);) {
      c.step(autopilot(route, c.position, c.heading, c.forwardSpeed));
      limits.step(c, (t += STEP), STEP);
    }
    return { tracker, limits };
  };
  it('finds nothing wrong with clean laps', () => {
    const { tracker, limits } = drive(track, (t) => t.finished);
    expect(tracker.lapsValid).toEqual([true, true]);
    expect([limits.warnings, limits.penalty]).toEqual([0, 0]);
  });
  it('catches a corner cut on purpose', () => {
    const line = track.spline!, L = line.length;
    // Aim well inside the kerb through the first corner.
    const turn = (s: number) => { const d = line.sample(s + 15).heading - line.sample(s - 15).heading; return Math.atan2(Math.sin(d), Math.cos(d)); };
    let apex = 0;
    for (let s = 150; s < L * 0.4; s += 5) if (Math.abs(turn(track.startS + s)) > Math.abs(turn(track.startS + apex))) apex = s;
    const inside = Math.sign(turn(track.startS + apex)) * 13;
    const cut = { locate: line.locate.bind(line), sample: (s: number) => {
      const p = line.sample(s), d = Math.abs(line.wrap(s - track.startS) - apex);
      return d > 70 ? p : { ...p, x: p.x + Math.cos(p.heading) * inside, z: p.z - Math.sin(p.heading) * inside };
    } };
    const { tracker, limits } = drive({ ...track, spline: cut as never }, (t) => t.progress > 0.6);
    expect(tracker.lapValid).toBe(false);
    expect(limits.warnings).toBe(1);
  });
});

describe('on the server', () => {
  const car = { key: 'builtin-car', name: 'Starter GT' };
  const client = (m: LobbyManager) => {
    const inbox: ServerMessage[] = [], s = m.connect({ send: (d) => { if (typeof d === 'string') inbox.push(JSON.parse(d)); }, close() {}, buffered: () => 0 }, '1.1.1.1');
    return { send: (msg: ClientMessage | object) => s.text(JSON.stringify(msg)), get state(): LobbyState { return (inbox.findLast((x) => x.t === 'state' || x.t === 'joined') as { state: LobbyState }).state; } };
  };
  const race = (limits?: boolean) => {
    const m = new LobbyManager(), a = client(m), b = client(m);
    a.send({ t: 'create', name: 'Ana', car });
    b.send({ t: 'join', code: a.state.code, name: 'Bo', car });
    if (limits !== undefined) a.send({ t: 'settings', settings: { ...a.state.settings, limits } });
    b.send({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    return { a, b };
  };
  it('lets only the host switch track limits, and takes a missing setting as on', () => {
    const m = new LobbyManager(), a = client(m), b = client(m);
    a.send({ t: 'create', name: 'Ana', car });
    b.send({ t: 'join', code: a.state.code, name: 'Bo', car });
    expect(b.state.settings.limits).toBe(true);
    b.send({ t: 'settings', settings: { ...b.state.settings, limits: false } });
    expect(a.state.settings.limits).toBe(true);
    a.send({ t: 'settings', settings: { ...a.state.settings, limits: false } });
    expect(b.state.settings.limits).toBe(false);
    const { limits: _, ...old } = a.state.settings;
    a.send({ t: 'settings', settings: old });
    expect(b.state.settings.limits).toBe(true);
  });
  it('ranks by time including the penalty, and accepts a race without a valid lap', () => {
    const { a, b } = race();
    a.send({ t: 'lap', laps: 3, total: 190, finished: true, penalty: 10 });
    b.send({ t: 'lap', laps: 3, best: 61, total: 195, finished: true }); // an older client
    expect(a.state.phase).toBe('results');
    expect(a.state.results.map((r) => [r.name, r.time, r.penalty, r.bestLap])).toEqual([['Bo', 195, 0, 61], ['Ana', 200, 10, null]]);
  });
  it('ignores nonsense, and penalties that shrink', () => {
    const { a, b } = race();
    a.send({ t: 'lap', laps: 1, best: 60, total: 60, finished: false, penalty: 10 });
    for (const bad of [{ penalty: 5 }, { penalty: -5 }, { penalty: 12 }, { penalty: '15' }, { penalty: null }, { penalty: 1e9 }, { penalty: 10, best: -1 }, { penalty: 10, best: 'x' }, { penalty: 10, total: 'x' }]) {
      a.send({ t: 'lap', laps: 3, best: 50, total: 180, finished: true, ...bad });
    }
    b.send({ t: 'lap', laps: 3, best: 61, total: 195, finished: true });
    expect(a.state.phase).toBe('race');
    a.send({ t: 'lap', laps: 3, total: 180, finished: true, penalty: 10 });
    expect(a.state.results.map((r) => [r.name, r.time, r.bestLap])).toEqual([['Ana', 190, 60], ['Bo', 195, 61]]);
  });
  it('drops penalties when track limits are off', () => {
    const { a, b } = race(false);
    a.send({ t: 'lap', laps: 3, best: 60, total: 190, finished: true, penalty: 10 });
    b.send({ t: 'lap', laps: 3, best: 61, total: 195, finished: true });
    expect(a.state.results.map((r) => [r.time, r.penalty])).toEqual([[190, 0], [195, 0]]);
  });
});
