import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCar } from '../src/ac/car.ts';
import { parseKn5, walk } from '../src/ac/kn5.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { CarPhysics, collideCars, STEP, type Controls } from '../src/game/physics.ts';
import { Spline } from '../src/ac/spline.ts';
import { runUp } from '../src/game/session.ts';
import { LapTracker } from '../src/game/tracker.ts';
import { autopilot, gpu, limits, type Model } from './helpers.ts';

let track: Track, car: Model;
const idle: Controls = { throttle: 0, brake: 0, steer: 0, handbrake: false };
beforeAll(async () => {
  track = await loadTrack(buildBuiltinTrack(), '', gpu, limits, () => {});
  car = await loadCar(buildBuiltinCar(), 'Cobalt', gpu, limits);
});
const onGrid = (slot = 0) => {
  const c = new CarPhysics(car.shape, car.specs, track.collider), s = track.spawns[slot]!;
  c.place(s.position, s.heading);
  return c;
};
const body = (c: CarPhysics) => ({ position: c.position, rotation: c.rotation, velocity: c.velocity, shape: c.shape, mass: c.specs.mass });
const run = (c: CarPhysics, input: Controls, seconds: number) => { for (let i = 0; i < seconds / STEP; i++) c.step(input); };

describe('car handling', () => {
  it('reads wheel geometry from the model', () => {
    expect(car.shape.wheelbase).toBeCloseTo(2.6);
    expect(car.shape.radius[0]).toBeCloseTo(0.33, 1);
    expect(car.shape.contacts[0]!.x).toBeGreaterThan(0);
  });
  it('sits still on the grid', () => {
    const c = onGrid(), y = c.position.y;
    run(c, idle, 3);
    expect(c.grounded).toBe(4);
    expect(c.velocity.length()).toBeLessThan(0.05);
    expect(Math.abs(c.position.y - y)).toBeLessThan(0.06);
  });
  it('accelerates, brakes and then reverses with the same key', () => {
    const c = onGrid();
    run(c, { ...idle, throttle: 1 }, 4);
    const v = c.forwardSpeed;
    expect(v).toBeGreaterThan(20);
    expect(v).toBeLessThan(60);
    run(c, { ...idle, brake: 1 }, 0.5);
    expect(c.forwardSpeed).toBeLessThan(v - 4);
    run(c, { ...idle, brake: 1 }, 7);
    expect(c.forwardSpeed).toBeLessThan(-3);
  });
  it('stays controllable at full lock, flat out', () => {
    for (const drive of ['RWD', 'FWD', 'AWD'] as const) {
      const c = new CarPhysics(car.shape, { ...car.specs, drive }, track.collider), s = track.spawns[0]!;
      c.place(s.position, s.heading);
      run(c, { ...idle, throttle: 1 }, 2.5);
      let slide = 0;
      for (let i = 0; i < 0.8 / STEP; i++) {
        c.step({ ...idle, throttle: 1, steer: 1 });
        const local = c.velocity.clone().applyQuaternion(c.rotation.clone().invert());
        slide = Math.max(slide, Math.abs(Math.atan2(local.x, local.z)));
      }
      expect(c.yawRate, drive).toBeGreaterThan(0.15); // turned left
      expect(slide, drive).toBeLessThan(0.45); // without spinning
    }
  });
  it('cannot leave through the barrier', () => {
    const c = onGrid();
    c.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), track.spawns[0]!.heading + 1.2);
    c.velocity.set(0, 0, 1).applyQuaternion(c.rotation).multiplyScalar(70);
    run(c, { ...idle, throttle: 1 }, 3);
    const at = track.spline!.locate(c.position.x, c.position.y, c.position.z);
    expect(at.distance).toBeLessThan(18);
    expect(c.position.y).toBeGreaterThan(-2);
  });
  it('separates overlapping cars', () => {
    const a = onGrid(0), b = onGrid(0);
    b.position.addScaledVector(new THREE.Vector3(1, 0, 0).applyQuaternion(b.rotation), 1);
    for (let i = 0; i < 60; i++) { a.step(idle); b.step(idle); collideCars(a, { ...body(b) }); collideCars(b, { ...body(a) }); }
    expect(a.position.distanceTo(b.position)).toBeGreaterThan(car.shape.halfWidth * 2 - 0.1);
  });
});

describe('starter track', () => {
  it('has road, verge and kerbs facing up', async () => {
    const kn5 = parseKn5((await buildBuiltinTrack().read('raceway.kn5'))!);
    walk(kn5.root, (n) => {
      if (!n.mesh || !/^(1ROAD|1GRASS|1KERB|terrain|startline)/.test(n.name)) return;
      for (let i = 1; i < n.mesh.normals.length; i += 3) expect(n.mesh.normals[i], n.name).toBeGreaterThan(0.5);
    });
  });
});

describe('racing', () => {
  it('completes two timed laps driven with on/off keys', () => {
    const c = onGrid(5), laps = new LapTracker(track, track.spawns[5]!, 2);
    laps.start(0);
    expect(laps.progress).toBeLessThan(0);
    let t = 0, off = 0, last = laps.progress;
    while (!laps.finished && t < 400) {
      c.step(autopilot(track, c.position, c.heading, c.forwardSpeed));
      t += STEP;
      laps.update(c.position, c.heading, c.forwardSpeed, c.surface.kind === 'road', t);
      if (c.surface.kind === 'grass') off++;
      expect(Number.isFinite(c.position.x)).toBe(true);
      expect(laps.progress - last).toBeLessThan(0.02);
      last = laps.progress;
    }
    console.log('laps', laps.lapTimes, 'off-track s', off * STEP);
    expect(laps.laps).toBe(2);
    expect(laps.lapTimes[0]! + laps.lapTimes[1]!).toBeCloseTo(t, 1);
    expect(laps.lapTimes[1]!).toBeGreaterThan(30);
    expect(off * STEP).toBeLessThan(15);
  });
  it('ends a timed race at the first line crossed after time is up', () => {
    const laps = new LapTracker(track, track.spawns[0]!, 0, 100), line = track.spline!, at = new THREE.Vector3(), from = laps.s;
    laps.start(0);
    // 40 seconds a lap
    for (let t = 0; t < 200 && !laps.finished; t += 0.05) { const p = line.sample(from + (line.length * t) / 40); laps.update(at.set(p.x, p.y, p.z), p.heading, 50, true, t); }
    expect([laps.laps, laps.progress]).toEqual([3, 3]);
    expect(laps.lapTimes.reduce((a, b) => a + b, 0)).toBeGreaterThan(120);
  });
  it('times a flying lap from the line', () => {
    const line = track.spline!, from = runUp(track, 3), at = new THREE.Vector3(), laps = new LapTracker(track, from, 2, 0, true), s0 = laps.s;
    laps.start(0);
    laps.invalidate(); // on the run-up, which costs nothing
    let t = 0;
    for (; t < 200 && !laps.finished; t += 0.05) {
      const p = line.sample(s0 + 50 * t);
      laps.update(at.set(p.x, p.y, p.z), p.heading, 50, true, t);
      if (t < 5) expect(laps.timed).toBe(false);
    }
    expect(laps.lapsValid).toEqual([true, true]);
    for (const l of laps.lapTimes) expect(l).toBeCloseTo(line.length / 50, 1);
  });
  it('runs a point-to-point stage once, from the first slot to the end', () => {
    const { x, y, z, left, right, ...rest } = track.spline!.line, half = (v: Float32Array) => v.slice(0, v.length >> 1);
    const road = new Spline({ ...rest, x: half(x), y: half(y), z: half(z), left: half(left), right: half(right) }), at = new THREE.Vector3();
    expect(road.closed).toBe(false);
    const p0 = road.sample(20), laps = new LapTracker({ ...track, spline: road }, { position: new THREE.Vector3(p0.x, p0.y, p0.z), heading: p0.heading }, 1);
    laps.start(0);
    let t = 0;
    for (; t < 200 && !laps.finished; t += 0.05) { const p = road.sample(20 + 30 * t); laps.update(at.set(p.x, p.y, p.z), p.heading, 30, true, t); }
    expect([laps.laps, laps.progress]).toEqual([1, 1]);
    expect(laps.lapTimes[0]!).toBeCloseTo((road.length - 23) / 30, 0);
  });
  it('does not count driving backwards over the line', () => {
    const laps = new LapTracker(track, track.spawns[0]!, 3), line = track.spline!, at = new THREE.Vector3();
    laps.start(0);
    for (let s = 0, t = 0; s < line.length * 1.5; s += 5, t += 0.1) {
      const p = line.sample(track.startS - 5 - s);
      laps.update(at.set(p.x, p.y, p.z), p.heading + Math.PI, 50, true, t);
    }
    expect(laps.laps).toBe(0);
    expect(laps.wrongWay).toBe(true);
  });
  it('falls back to timing gates when a track has no racing line', () => {
    const gate = (z: number) => ({ left: new THREE.Vector3(10, 0, z), right: new THREE.Vector3(-10, 0, z) });
    const bare = { ...track, spline: null, gates: [gate(0), gate(100)] };
    const laps = new LapTracker(bare, { position: new THREE.Vector3(0, 0, -20), heading: 0 }, 1);
    laps.start(0);
    const go = (z: number, t: number, x = 0) => laps.update(new THREE.Vector3(x, 0, z), 0, 50, true, t);
    go(10, 1); go(-10, 2);
    expect(laps.laps).toBe(0); // must pass the second gate first
    go(110, 5); go(110, 6, 50); go(-20, 8, 50); go(-20, 9);
    expect(go(5, 11)).toBeCloseTo(11);
    expect(laps.finished).toBe(true);
  });
});
