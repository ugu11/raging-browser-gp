import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeState, encodeState, SEND_HZ, type CarState } from '../shared/protocol.ts';
import { loadCar } from '../src/ac/car.ts';
import { Collider } from '../src/ac/collider.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { CarPhysics, collideCars, STEP, type Controls } from '../src/game/physics.ts';
import { RemoteCar } from '../src/game/remote.ts';
import { CARS, flat, shape } from './bench.ts';
import { gpu, limits, type Model } from './helpers.ts';

let track: Track, model: Model;
beforeAll(async () => {
  track = await loadTrack(buildBuiltinTrack(), '', gpu, limits, () => {});
  model = await loadCar(buildBuiltinCar(), 'Cobalt', gpu, limits);
});
type Line = [x0: number, z0: number, x1: number, z1: number];
type Start = { x: number; z: number; heading?: number; v: number; mass?: number; keys?: Partial<Controls> };
const keys = (k: Partial<Controls> = {}): Controls => ({ throttle: 0, brake: 0, steer: 0, handbrake: false, ...k });

/** Flat or sloping ground with walls 1 m high standing on the given lines, each cut into pieces. */
function world(walls: Line[], { slope = 0, piece = 1e9 } = {}) {
  const p: number[] = [], S = 3000;
  const quad = (...q: number[][]) => p.push(...[0, 1, 2, 0, 2, 3].flatMap((i) => [q[i]![0]!, q[i]![1]! + q[i]![2]! * slope, q[i]![2]!]));
  quad([-S, 0, -S], [-S, 0, S], [S, 0, S], [S, 0, -S]);
  for (const [x0, z0, x1, z1] of walls) {
    const n = Math.ceil(Math.hypot(x1 - x0, z1 - z0) / piece), x = (i: number) => x0 + ((x1 - x0) * i) / n, z = (i: number) => z0 + ((z1 - z0) * i) / n;
    for (let i = 0; i < n; i++) quad([x(i), -0.3, z(i)], [x(i + 1), -0.3, z(i + 1)], [x(i + 1), 1, z(i + 1)], [x(i), 1, z(i)]);
  }
  return new Collider(new Float32Array(p), new Uint8Array(p.length / 9), [{ kind: 'road', grip: 1, drag: 0 }]);
}
function drive({ x, z, heading = 0, v, mass = 1240 }: Start, ground: Collider = flat(), body = shape()) {
  const c = new CarPhysics(body, { ...CARS.gt!, mass }, ground);
  c.place(new THREE.Vector3(x, 0, z), heading);
  c.velocity.set(Math.sin(heading), 0, Math.cos(heading)).multiplyScalar(v);
  return c;
}
const run = (c: CarPhysics, k: Partial<Controls>, seconds: number, each?: () => void) => { for (let t = 0; t < seconds; t += STEP) { c.step(keys(k)); each?.(); } };
/** Corners of the bodywork, a hand's width inside the mirrors. */
const corners = (c: CarPhysics) => [[1, 1], [-1, 1], [1, -1], [-1, -1]].map(([i, k]) => new THREE.Vector3(i! * (c.shape.halfWidth - 0.1), 0, k! > 0 ? c.shape.front : c.shape.rear).applyQuaternion(c.rotation).add(c.position));

describe('starter track', () => {
  it('has barriers no part of the car gets through, at any speed or angle', () => {
    const line = track.spline!;
    for (const v of [20, 60, 90]) for (const angle of [0.1, 0.4, 0.9, 1.57]) for (let s = 0; s < line.length; s += 130) for (const side of [1, -1]) {
      const p = line.sample(s), at = side * (angle < 0.5 ? 13 : 8), heading = p.heading + side * angle;
      const c = drive({ x: p.x + Math.cos(p.heading) * at, z: p.z - Math.sin(p.heading) * at, heading, v }, track.collider, model.shape);
      c.position.y = c.previousPosition.y = p.y;
      let out = 0, i = 0;
      run(c, { throttle: 1 }, 1, () => { if (i++ % 4 === 0) for (const q of corners(c)) out = Math.max(out, line.locate(q.x, q.y, q.z, s, 150).distance); });
      expect(out, `${v} m/s, ${angle} rad, at ${s} m`).toBeLessThan(17.75);
    }
  });
  it('has a start gantry that stops a car', () => {
    const p = track.spline!.sample(track.startS - 25), c = drive({ x: p.x + Math.cos(p.heading) * 8.5, z: p.z - Math.sin(p.heading) * 8.5, heading: p.heading, v: 30 }, track.collider, model.shape);
    c.position.y = c.previousPosition.y = p.y;
    run(c, {}, 2);
    expect(c.impact).toBeGreaterThan(20);
    expect(c.velocity.length()).toBeLessThan(6);
  });
});

describe('car against wall', () => {
  it.each([[3, 0.93], [10, 0.88], [25, 0.72]])('scrapes along at %d degrees and keeps going', (degrees, kept) => {
    const heading = (degrees * Math.PI) / 180, ends: number[] = [];
    // The same wall in one piece and in many: the joints must not be felt.
    for (const piece of [1e9, 4, 0.4]) {
      const c = drive({ x: 0, z: 0, heading, v: 60 }, world([[4, -50, 4, 900]], { piece }));
      let scrape = 0, out = 0;
      run(c, {}, 1, () => { scrape = Math.max(scrape, c.scrape); for (const q of corners(c)) out = Math.max(out, q.x); });
      expect(out).toBeLessThan(4.01);
      expect(scrape).toBeGreaterThan(0.5);
      expect(c.velocity.length() / 60).toBeGreaterThan(kept);
      expect(Math.abs(c.heading)).toBeLessThan(0.1);
      ends.push(c.position.z);
      c.place(new THREE.Vector3(-20, 0, 0), 0);
      run(c, {}, 0.1);
      expect(c.scrape).toBe(0);
    }
    expect(Math.max(...ends) - Math.min(...ends)).toBeLessThan(0.5);
  });
  it('spins off a wall end hit off centre, away from the side that hit', () => {
    const c = drive({ x: 0, z: 0, v: 20 }, world([[0.4, 8, 5, 8]]));
    run(c, {}, 0.5);
    expect(c.yawRate).toBeGreaterThan(0.1); // the left front stopped, so the right side comes round
    const d = drive({ x: 0, z: 0, v: 20 }, world([[0.85, 8, 5, 8]]));
    run(d, {}, 1);
    expect(d.position.z).toBeGreaterThan(9); // only just caught it: slides past
    expect(d.velocity.length()).toBeGreaterThan(13);
  });
  it('stops dead head-on without bouncing back into the race', () => {
    const c = drive({ x: 0, z: 0, v: 90 }, world([[-50, 30, 50, 30]]));
    let back = 0;
    run(c, {}, 1, () => { back = Math.min(back, c.velocity.z); });
    expect(c.impact).toBeGreaterThan(80);
    expect(back).toBeGreaterThan(-4);
  });
  const traps: [string, Line[]][] = [
    ['a corner', [[-50, 10, 5, 10], [5, 10, 5, -50]]], ['a V', [[-5, 0, 0, 10], [5, 0, 0, 10]]],
    ['a dead end', [[-1, 0, -1, 20], [1, 0, 1, 20], [-1, 12, 1, 12]]], ['a funnel', [[-3, -4, -0.8, 8], [3, -4, 0.8, 8]]],
  ];
  it.each(traps)('rests in %s without shaking and can back out', (name, walls) => {
    const narrow = name === 'a dead end'; // start inside, and no room to steer on the way out
    for (const v of [5, 60]) for (const heading of narrow ? [0] : [0, 0.14]) for (const steer of [0, 1]) for (const back of narrow ? [0] : [-1, 0, 1]) {
      const c = drive({ x: 0, z: narrow ? 3 : -6, heading, v }, world(walls)), first = new THREE.Vector3();
      run(c, { throttle: 1, steer }, 9);
      first.copy(c.position);
      let shake = 0, turn = 0;
      run(c, { throttle: 1, steer }, 0.5, () => { shake = Math.max(shake, c.position.distanceTo(c.previousPosition)); turn = Math.max(turn, Math.abs(c.yawRate)); });
      expect(c.position.z).toBeLessThan(10.5);
      expect(Math.abs(c.position.y)).toBeLessThan(0.05);
      expect(shake).toBeLessThan(0.005);
      expect(turn).toBeLessThan(0.2);
      run(c, { brake: 1, steer: back }, 2.5);
      expect(c.position.distanceTo(first)).toBeGreaterThan(2);
    }
  });
  it('can steer away after leaning on a wall', () => {
    const c = drive({ x: 0, z: 0, heading: 0.1, v: 25 }, world([[2, -50, 2, 900]]));
    run(c, { throttle: 1, steer: 0.3 }, 1.5);
    run(c, { throttle: 1, steer: -1 }, 1);
    expect(c.position.x).toBeLessThan(-1);
  });
  it.each([0.15, -0.15, 0.3])('is not thrown up or through the ground by a wall on a %d slope', (slope) => {
    for (const heading of [0, 0.8]) {
      const c = drive({ x: 0, z: 0, heading, v: 40 }, world([[-60, 30, 60, 30], [6, -100, 6, 100]], { slope }));
      c.rotation.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, -slope).normalize()).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), heading));
      c.velocity.y = c.velocity.z * slope;
      let high = 0, low = 0;
      run(c, { throttle: 1 }, 2, () => { const d = c.position.y - c.position.z * slope; high = Math.max(high, d); low = Math.min(low, d); });
      expect(high).toBeLessThan(0.4);
      expect(low).toBeGreaterThan(-0.15);
      expect(c.position.x).toBeLessThan(6);
      expect(c.position.z).toBeLessThan(30);
    }
  });
});

/** Two cars stepping together, each computing its own half from what the other was doing before the step. */
function crash(a: CarPhysics, b: CarPhysics, seconds: number, k: Partial<Controls> = {}) {
  const body = (c: CarPhysics) => ({ position: c.position.clone(), rotation: c.rotation.clone(), velocity: c.velocity.clone(), yawRate: c.yawRate, shape: c.shape, mass: c.specs.mass });
  let before = 0, after = 0;
  for (let t = 0; t < seconds; t += STEP) {
    a.step(keys(k)); b.step(keys(k));
    const p = a.velocity.clone().multiplyScalar(a.specs.mass).addScaledVector(b.velocity, b.specs.mass), [sa, sb] = [body(a), body(b)], hit = a.impact;
    collideCars(a, sb); collideCars(b, sa);
    if (a.impact > hit) { before += p.length(); after += a.velocity.clone().multiplyScalar(a.specs.mass).addScaledVector(b.velocity, b.specs.mass).distanceTo(p); }
  }
  return after / before;
}
const turned = (c: CarPhysics, from = 0) => Math.abs(Math.atan2(Math.sin(c.heading - from), Math.cos(c.heading - from)));

describe('car against car', () => {
  it.each([[1240, 1240], [2000, 1000], [700, 1600]])('shares momentum by weight, %d kg into %d kg', (m, n) => {
    const a = drive({ x: 0, z: -8, v: 20, mass: m }), b = drive({ x: 0, z: 0, v: 0, mass: n });
    expect(crash(a, b, 0.35)).toBeLessThan(0.01);
    const common = (20 * m) / (m + n);
    expect(b.velocity.z).toBeGreaterThan(common * 0.95);
    expect(b.velocity.z).toBeLessThan(common * 1.25);
    expect(a.velocity.z).toBeLessThan(common);
    expect(a.velocity.z).toBeGreaterThan(common * 0.6);
  });
  it('turns a car hit behind its middle, and only pushes one hit in the middle', () => {
    const quarter = Math.PI / 2, square = [drive({ x: 0, z: -8, v: 20 }), drive({ x: 0, z: 0, heading: quarter, v: 0 })] as const;
    crash(...square, 0.6);
    expect(turned(square[1], quarter)).toBeLessThan(0.1);
    expect(square[1].velocity.z).toBeGreaterThan(3);
    const tail = [drive({ x: -1.4, z: -8, v: 20 }), drive({ x: 0, z: 0, heading: quarter, v: 0 })] as const;
    crash(...tail, 0.6);
    expect(turned(tail[1], quarter)).toBeGreaterThan(0.3);
  });
  it('rubs side by side without losing speed or getting stuck', () => {
    const a = drive({ x: 1.1, z: 0, heading: -0.04, v: 45 }), b = drive({ x: -1.1, z: 0, heading: 0.04, v: 48 });
    let scrape = 0;
    for (let i = 0; i < 10; i++) { crash(a, b, 0.1, { throttle: 1 }); scrape = Math.max(scrape, a.scrape); }
    expect(a.position.x - b.position.x).toBeGreaterThan(1.75);
    expect(Math.min(a.velocity.length(), b.velocity.length())).toBeGreaterThan(44);
    expect(Math.max(turned(a), turned(b))).toBeLessThan(0.1);
    expect(scrape).toBeGreaterThan(0.05);
  });
  it('lets a car through that appeared on top of it, until they are apart', () => {
    const c = drive({ x: 0, z: 0, v: 0 }), other = { position: new THREE.Vector3(0.3, 0, 0.5), rotation: new THREE.Quaternion(), velocity: new THREE.Vector3(), shape: c.shape, mass: 1240, ghost: false };
    collideCars(c, other);
    expect(c.position.length()).toBe(0);
    other.position.set(1.7, 0, 0);
    collideCars(c, other);
    expect(c.position.length()).toBe(0);
    other.position.set(2.5, 0, 0);
    collideCars(c, other);
    other.position.set(1.7, 0, 0);
    collideCars(c, other);
    expect(c.position.x).toBeLessThan(0);
  });
});

/** Two browsers with their own clocks, frame times and cars, connected by a slow line. */
function online(starts: [Start, Start], latency: number, jitter: number, seconds: number) {
  let seed = 5;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const stateOf = (c: CarPhysics, time: number) => {
    const { position: p, rotation: q, velocity: v } = c;
    return decodeState(new DataView(encodeState({ time, x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w, vx: v.x, vy: v.y, vz: v.z, steer: 0, rpm: 0, gear: 1, braking: false, sliding: false, throttle: false, progress: 0 })), 0)!;
  };
  const cars = starts.map((s) => drive(s, flat(), model.shape));
  const sides = cars.map((car, i) => {
    const o = cars[1 - i]!, remote = new RemoteCar({ ...model, specs: o.specs }, '', { position: o.position, heading: o.heading });
    remote.push(stateOf(o, 0));
    return { car, remote, now: i * 5, send: i * 11, rest: 0, mail: [] as { at: number; state: CarState }[], keys: keys(starts[i]!.keys), fastest: 0 };
  });
  for (let t = 0; t < seconds * 1000; t++) for (const [i, me] of sides.entries()) {
    if (t < me.now) continue;
    const dt = (0.8 + random() * 0.4) / 60, to = sides[1 - i]!.mail;
    me.now += dt * 1000;
    while (me.mail[0] && me.mail[0].at <= me.now) me.remote.push(me.mail.shift()!.state);
    me.remote.update(me.now, dt);
    for (me.rest += dt; me.rest >= STEP;) { me.rest -= STEP; me.car.step(me.keys); collideCars(me.car, me.remote.ahead, -me.rest); }
    me.fastest = Math.max(me.fastest, me.car.velocity.length());
    if (me.now >= me.send) { me.send += 1000 / SEND_HZ; to.push({ at: Math.max(to.at(-1)?.at ?? 0, me.now + latency + random() * jitter), state: stateOf(me.car, me.now - me.rest * 1000) }); }
  }
  return sides;
}

describe('collisions over the network', () => {
  it.each([[30, 0], [70, 15], [130, 50]])('gives both drivers the same crash at %d ms plus %d ms jitter', (latency, jitter) => {
    for (const [m, n] of [[1240, 1240], [2000, 1000], [700, 1600]] as const) {
      const [a, b] = online([{ x: 0, z: -12, v: 40, mass: m }, { x: 0, z: 0, v: 25, mass: n }], latency, jitter, 0.9);
      const common = (40 * m + 25 * n) / (m + n), total = (m * a!.car.velocity.z + n * b!.car.velocity.z) / (m + n);
      expect(total / common).toBeGreaterThan(0.93);
      expect(total / common).toBeLessThan(1.03);
      expect(b!.fastest).toBeLessThan(common + 4);
      expect(a!.car.velocity.z).toBeLessThan(b!.car.velocity.z + 1);
    }
  });
  it('does not fling cars apart head-on', () => {
    const [a, b] = online([{ x: 0, z: -20, v: 40 }, { x: 0, z: 20, heading: Math.PI, v: 30 }], 70, 15, 1.2);
    expect(Math.max(a!.car.velocity.length(), b!.car.velocity.length())).toBeLessThan(15);
    expect(a!.car.position.z).toBeLessThan(b!.car.position.z);
  });
  it('races door to door and nose to tail without drama', () => {
    for (const starts of [
      [{ x: 1.3, z: 0, heading: -0.05, v: 45, keys: { throttle: 1 } }, { x: -1.3, z: 0, heading: 0.05, v: 45, keys: { throttle: 1 } }],
      [{ x: 0, z: -4.7, v: 45, keys: { throttle: 1 } }, { x: 0, z: 0, v: 45, keys: { throttle: 0.3 } }],
    ] as [Start, Start][]) for (const s of online(starts, 70, 15, 2)) {
      expect(s.car.velocity.length()).toBeGreaterThan(44);
      expect(turned(s.car)).toBeLessThan(0.1);
      expect(Math.abs(s.car.position.x)).toBeLessThan(3);
    }
  });
  it('shows a rival where it is, smoothly, through a bend', () => {
    const r = new RemoteCar(model, '', { position: new THREE.Vector3(100, 0, 0), heading: 0 }), v = 40, w = v / 100, mail: { at: number; s: CarState }[] = [];
    const at = (t: number) => ({ x: 100 * Math.cos(w * t), z: 100 * Math.sin(w * t) });
    let seed = 9, worst = 0, uneven = 0, lastStep = 0;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647, before = new THREE.Vector3();
    for (let f = 0; f < 240; f++) {
      const t = f / 60, p = at(t);
      if (f % 2 === 0) mail.push({ at: Math.max(mail.at(-1)?.at ?? 0, t + 0.06 + random() * 0.05), s: { time: t * 1000, ...p, y: 0, qx: 0, qy: Math.sin((-w * t) / 2), qz: 0, qw: Math.cos((-w * t) / 2), vx: -v * Math.sin(w * t), vy: 0, vz: v * Math.cos(w * t), steer: 0, rpm: 0, gear: 3, braking: false, sliding: false, throttle: true, progress: 0 } });
      while (mail[0] && mail[0].at <= t) r.push(mail.shift()!.s);
      before.copy(r.position);
      r.update(t * 1000, 1 / 60);
      const step = r.position.distanceTo(before);
      if (f > 60) { worst = Math.max(worst, Math.hypot(r.position.x - p.x, r.position.z - p.z)); uneven = Math.max(uneven, Math.abs(step - lastStep)); }
      lastStep = step;
    }
    expect(worst).toBeLessThan(0.2);
    expect(uneven).toBeLessThan(0.06); // a tenth of a frame's travel
  });
  it('drives through cars that were just reset or have gone quiet, and hits them again after', () => {
    const r = new RemoteCar(model, '', { position: new THREE.Vector3(), heading: 0 }), c = drive({ x: 0, z: 0, v: 0 });
    const say = (time: number, z: number) => r.push({ time, x: 0, y: 0, z, qx: 0, qy: 0, qz: 0, qw: 1, vx: 0, vy: 0, vz: 0, steer: 0, rpm: 0, gear: 1, braking: false, sliding: false, throttle: false, progress: 0 });
    say(0, 30); r.update(0, 0.016);
    say(33, 3.9); r.update(33, 0.016); // back to the track, right in front of us
    collideCars(c, r.ahead);
    expect(c.position.z).toBe(0);
    let now = 33;
    for (; now < 2400; now += 33) { say(now, 6); r.update(now, 0.033); collideCars(c, r.ahead); }
    say(now, 3.9); r.update(now, 0.033);
    for (let i = 0; i < 10; i++) { say(now += 33, 3.9); r.update(now, 0.033); collideCars(c, r.ahead); }
    expect(c.position.z).toBeLessThan(0);
    c.position.z = 0;
    r.update(now + 1500, 0.033);
    collideCars(c, r.ahead);
    expect(c.position.z).toBe(0);
    c.untouchable = 1; // and nobody touches us after our own reset
    say(now + 1600, 3.9); r.update(now + 1600, 0.033);
    collideCars(c, r.ahead);
    expect(c.position.z).toBe(0);
  });
});
