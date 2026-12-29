import type { CarSpecs } from '../src/ac/pack.ts';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { loadCar } from '../src/ac/car.ts';
import type { Collider, Surface } from '../src/ac/collider.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { airAround } from '../src/game/air.ts';
import type { Body } from '../src/game/collision.ts';
import { gapText, gapTo, Pace, stageGapText } from '../src/game/gaps.ts';
import { helpFor } from '../src/game/help.ts';
import { CarPhysics, STEP } from '../src/game/physics.ts';
import { racingPath, RacingLine } from '../src/game/racing-line.ts';
import { CARS, shape, spawn, until } from './bench.ts';
import { gpu, limits, type Model } from './helpers.ts';

let track: Track, model: Model;
beforeAll(async () => {
  track = await loadTrack(buildBuiltinTrack(), '', gpu, limits, () => {});
  model = await loadCar(buildBuiltinCar(), 'Cobalt', gpu, limits);
});
const still = () => ({ tow: 0, dirty: 0, push: 0 });
const body = (x: number, z: number, v = 60, o: Partial<Body> = {}): Body => ({ position: new THREE.Vector3(x, 0, z), rotation: new THREE.Quaternion(), velocity: new THREE.Vector3(0, 0, v), shape: shape(), mass: 1200, ...o });
const air = (...rivals: Body[]) => airAround(body(0, 0), rivals, still());

describe('slipstream', () => {
  it('is strongest close behind and gone to the side, far back, at low speed or behind a ghost', () => {
    const near = air(body(0, 8)).tow, mid = air(body(0, 25)).tow;
    expect(near).toBeGreaterThan(0.8);
    expect(mid).toBeGreaterThan(0.3); expect(mid).toBeLessThan(near);
    expect([air(body(4, 8)), air(body(0, 80)), air(body(0, 8, 8)), air(body(0, 8, -60)), air(body(0, 8, 60, { solid: false }))].map((a) => a.tow)).toEqual([0, 0, 0, 0, 0]);
    expect(air(body(0, 8)).dirty).toBeLessThan(near);
    expect(air(body(0, -8)).push).toBeGreaterThan(0.2);
    expect(air(body(0, 8), body(0, 16)).tow).toBeLessThanOrEqual(1);
  });
  it('lets a car catch the one ahead without becoming a rocket', () => {
    const run = (tow: number) => { const c = spawn(CARS.gt!); c.velocity.set(0, 0, 65); c.air = { tow, dirty: 0, push: 0 }; until(c, { throttle: 1 }, () => false, 8); return c.forwardSpeed; };
    const won = run(1) - run(0);
    expect(won).toBeGreaterThan(1.5);
    expect(won).toBeLessThan(8);
  });
  it('costs a race car cornering grip, but not much', () => {
    const turn = (dirty: number) => { const c = spawn(CARS.formula!); c.velocity.set(0, 0, 60); c.air = { tow: 0, dirty, push: 0 }; until(c, { steer: 1 }, () => false, 1); return c.heading; };
    expect(turn(1) / turn(0)).toBeGreaterThan(0.7);
    expect(turn(1) / turn(0)).toBeLessThan(0.97);
  });
});

it('makes a turbo wait for its boost and leaves other engines alone', () => {
  const at = (aspiration: 'na' | 'turbo', seconds: number) => { const c = spawn({ ...CARS.gt!, engine: { aspiration } }); c.velocity.set(0, 0, 40); until(c, { throttle: 1 }, () => false, seconds); return c; };
  expect(at('na', 0.3).boost).toBe(1);
  expect(at('turbo', 0.1).boost).toBeLessThan(0.4);
  expect(at('turbo', 2).boost).toBeGreaterThan(0.9);
  expect(at('turbo', 0.5).forwardSpeed).toBeLessThan(at('na', 0.5).forwardSpeed);
});

describe('time gaps', () => {
  /** Drives at `rate` laps per second from `from`. */
  const drive = (p: Pace, from: number, rate: number, t0: number, t1: number) => { for (let t = t0; t <= t1 + 1e-9; t += 0.05) p.add(from + rate * (t - t0), t); return p; };
  it('measures seconds between passing the same place', () => {
    const me = drive(new Pace(), 0, 0.01, 0, 30), other = drive(new Pace(), 0.02, 0.01, 0, 30);
    expect(gapTo(me, other, 3)!).toBeCloseTo(-2, 1);
    expect(gapTo(other, me, 3)!).toBeCloseTo(2, 1);
    expect(gapText(me, other, 3)).toBe('−2.0');
    expect(gapText(other, me, 3)).toBe('+2.0');
  });
  it('grows while the car behind stands still', () => {
    const me = drive(new Pace(), 0, 0.01, 0, 30), stuck = drive(new Pace(), 0, 0.01, 0, 10);
    for (let t = 10; t <= 30; t += 0.05) stuck.add(0.1, t);
    expect(gapTo(me, stuck, 3)!).toBeCloseTo(20, 0);
  });
  it('says nothing before both have passed the same place, and counts laps when lapped', () => {
    const me = drive(new Pace(), -0.02, 0.01, 0, 1), ahead = drive(new Pace(), -0.005, 0.01, 0, 1);
    expect(gapText(me, ahead, 3)).toBe('');
    expect(gapText(new Pace(), ahead, 3)).toBe('');
    expect(gapText(drive(new Pace(), 0, 0.05, 0, 50), drive(new Pace(), 0, 0.02, 0, 50), 9)).toBe('+1 lap');
  });
  it('compares rally drivers by their own clocks, not by place on the road', () => {
    const early = drive(new Pace(), 0, 0.01, 0, 50), late = drive(new Pace(), 0, 0.0125, 0, 20); // set off 30 s later and is faster
    expect(stageGapText(gapTo(late, early, 1))).toBe('+5.0');
    expect(stageGapText(gapTo(early, late, 1))).toBe('−5.0');
    expect(gapTo(new Pace(), new Pace(), 1)).toBeNull();
  });
  it('stops the clock at the finish even when nobody knows how many laps there will be', () => {
    const first = drive(new Pace(), 0, 0.05, 0, 60), second = drive(new Pace(), 0, 0.048, 0, 62.5);
    first.add(3, 60.05, true); first.add(3, 200, true); second.add(3, 62.55, true); second.add(3, 200, true);
    expect(gapTo(first, second, 0)!).toBeCloseTo(2.5, 1);
  });
  it('freezes at the finish, and forgets ground lost to a reset', () => {
    const me = drive(new Pace(), 0, 0.05, 0, 20), other = drive(new Pace(), 0, 0.04, 0, 25);
    me.add(me.progress, 60); other.add(other.progress, 60);
    expect(gapTo(me, other, 1)!).toBeCloseTo(5, 0);
    const back = drive(new Pace(), 0, 0.01, 0, 20);
    back.add(0.1, 20.1);
    expect(back.passed(0.15)).toBeNull();
    expect(back.passed(0.05)!).toBeCloseTo(5, 1);
  });
});

/** Cars whose mods say how they are made, which therefore get less help. */
const OWN: [string, Partial<CarSpecs>][] = [
  ['a real rally mod', { mass: 1390, power: 373e3, topSpeed: 55.6, drive: 'AWD', gears: 5, maxRpm: 7300, grip: 1.116, frontWeight: 0.53, cgHeight: 0.47, rollFront: 0.437, loadGrip: 0.7, falloff: 0.88, spring: [10.8, 1.39], aero: [0.378, 0.25], class: 'sports' }],
  ['a nose-heavy saloon', { power: 260e3, frontWeight: 0.57, cgHeight: 0.55, grip: 1.2, rollFront: 0.62, loadGrip: 0.82, falloff: 0.94, spring: [9.5, 0.55], aero: [0.1, 0.4], class: 'sports' }],
  ['a mid-engined car', { power: 330e3, frontWeight: 0.41, cgHeight: 0.43, grip: 1.3, rollFront: 0.55, loadGrip: 0.85, falloff: 0.82, spring: [14, 0.7], aero: [0.5, 0.4], class: 'sports' }],
  ['an old tail-happy car', { power: 200e3, topSpeed: 65, frontWeight: 0.52, cgHeight: 0.52, grip: 1.05, rollFront: 0.4, loadGrip: 0.85, falloff: 0.96, spring: [8.5, 0.45], aero: [0, 0.5], class: 'sports' }],
  ['a GT car with its own figures', { class: 'gt', mass: 1300, power: 395e3, frontWeight: 0.45, rollFront: 0.4, loadGrip: 0.8, falloff: 0.75, spring: [22, 0.9], aero: [2.6, 0.38] }],
];
/** With the help the game gives it. */
const drivenBy = (specs: Partial<CarSpecs>, ground: Collider) => { const s = { ...model.specs, ...specs }; return new CarPhysics(model.shape, s, ground, null, helpFor(model.shape, s)); };

describe('racing line', () => {
  const ability = () => new CarPhysics(model.shape, model.specs, track.collider).ability;
  it('stays on the road, cuts the corners and is faster than the middle', () => {
    const line = track.spline!, p = racingPath(line, ability());
    let far = 0, metres = 0, seconds = 0;
    for (let i = 0; i < p.x.length; i++) {
      const j = (i + 1) % p.x.length, d = Math.hypot(p.x[j]! - p.x[i]!, p.z[j]! - p.z[i]!);
      far = Math.max(far, line.locate(p.x[i]!, p.y[i]!, p.z[i]!).distance);
      metres += d; seconds += d / p.limit[i]!;
    }
    expect(far).toBeGreaterThan(4);
    expect(far).toBeLessThan(5.6);
    expect(metres).toBeLessThan(line.length);
    // Pretending the road is a metre wide leaves only the middle.
    const narrow = Object.assign(Object.create(line), { sample: (s: number) => ({ ...line.sample(s), left: 1.4, right: 1.4 }) });
    const mid = racingPath(narrow, ability());
    const slow = mid.limit.reduce((t, v) => t + mid.length / mid.x.length / v, 0);
    expect(seconds).toBeLessThan(slow * 0.95);
  });
  /** Drives a lap on keys by the line and its colours. */
  const follow = (car: CarPhysics, p: ReturnType<typeof racingPath>) => {
    const s0 = track.spawns[0]!, n = p.x.length, gap = p.at[1]!;
    car.place(s0.position.clone(), s0.heading);
    let off = 0, worst = 0, t = 0, s = track.spline!.locate(s0.position.x, s0.position.y, s0.position.z).s, gone = 0;
    for (; t < 150 && gone < p.length; t += STEP) {
      const at = track.spline!.locate(car.position.x, car.position.y, car.position.z, s).s, v = car.forwardSpeed;
      gone += Math.atan2(Math.sin(((at - s) / p.length) * 2 * Math.PI), Math.cos(((at - s) / p.length) * 2 * Math.PI)) * p.length / (2 * Math.PI);
      s = at;
      const point = (d: number) => Math.round((s + d) / gap) % n, k = point(5 + v * 0.35);
      let err = Math.atan2(p.x[k]! - car.position.x, p.z[k]! - car.position.z) - car.heading;
      err = Math.atan2(Math.sin(err), Math.cos(err));
      const limit = p.limit[point(v * 0.15)]!;
      car.step({ throttle: v < limit * 0.98 ? 1 : 0, brake: v > limit * 1.02 ? 1 : 0, steer: err > 0.02 ? 1 : err < -0.02 ? -1 : 0, handbrake: false });
      if (car.under.every((u) => u?.kind === 'grass')) off++;
      const m = point(0); if (gone > 200) worst = Math.max(worst, Math.hypot(p.x[m]! - car.position.x, p.z[m]! - car.position.z));
    }
    return { t, off, worst, gone };
  };
  it.each([['the starter car', {}], ['a GT car', { class: 'gt', mass: 1300, power: 395e3 }], ['a prototype', { class: 'prototype', mass: 930, power: 447e3, topSpeed: 91 }], ['a formula car', { class: 'formula', mass: 740, power: 634e3, topSpeed: 94 }], ...OWN] as [string, Partial<CarSpecs>][])('gives speeds a keyboard driver can hold: following it and its colours laps cleanly in %s', (_, specs) => {
    const car = drivenBy(specs, track.collider), p = racingPath(track.spline!, car.ability), { t, off, worst, gone } = follow(car, p);
    console.log(`lap on the line ${t.toFixed(1)} s, furthest from it ${worst.toFixed(1)} m`);
    expect(gone).toBeGreaterThanOrEqual(p.length);
    expect(off).toBe(0);
    expect(worst).toBeLessThan(4.5);
  });
  /** The same track with another surface on its road, everywhere or where a test says. */
  const resurfaced = (surface: Surface, where = (_: THREE.Vector3) => true): Collider => Object.assign(Object.create(track.collider), {
    cast(...a: Parameters<Collider['cast']>) {
      const hit = track.collider.cast(...a);
      if (hit && a[3].surface.kind === 'road' && where(a[3].point)) a[3].surface = surface;
      return hit;
    },
  });
  const gravel: Surface = { kind: 'sand', grip: 0.9, drag: 0.03, valid: true };
  it.each([['the starter car', {}], ['a rally car', { class: 'sports', mass: 1280, power: 200e3, topSpeed: 64, drive: 'AWD' }], ['a GT car', { class: 'gt', mass: 1300, power: 395e3 }], ...OWN] as [string, Partial<CarSpecs>][])('gives speeds that also hold on gravel, in %s', (_, specs) => {
    const ground = resurfaced(gravel), car = drivenBy(specs, ground), p = racingPath(track.spline!, car.ability, ground);
    const { t, off, worst, gone } = follow(car, p);
    console.log(`lap on the line on gravel ${t.toFixed(1)} s, furthest from it ${worst.toFixed(1)} m`);
    expect(gone).toBeGreaterThanOrEqual(p.length);
    expect(off).toBe(0);
    expect(worst).toBeLessThan(4.5);
  });
  it('is slower on the loose part of a mixed stage only, and brakes for it in time', () => {
    const a = ability(), line = track.spline!, dry = racingPath(line, a, track.collider), n = dry.x.length, half = (p: { x: number; z: number }) => p.x > 0;
    expect(Array.from(racingPath(line, a).limit)).toEqual(Array.from(dry.limit));
    const mixed = racingPath(line, a, resurfaced(gravel, half));
    let slower = 0, loose = 0;
    for (let i = 0; i < n; i++) {
      expect(mixed.limit[i]!).toBeLessThanOrEqual(dry.limit[i]! + 1e-3);
      if (mixed.x[i]! > 0) { loose++; if (mixed.limit[i]! < dry.limit[i]! * 0.85) slower++; }
    }
    expect(slower).toBeGreaterThan(loose * 0.5);
    // Nowhere may it ask for more braking than the ground there gives.
    const gap = mixed.at[1]!;
    for (let i = 0; i < n; i++) {
      const v = mixed.limit[i]!, w = mixed.limit[(i + 1) % n]!;
      expect((v * v - w * w) / 2 / gap / 9.81).toBeLessThan(mixed.x[i]! > 0 ? 0.65 : 1.3);
    }
    // Far from any gravel nothing changes.
    expect(Math.min(...Array.from({ length: n }, (_, i) => Math.abs(mixed.limit[i]! - dry.limit[i]!)))).toBeLessThan(1e-3);
  });
  it('lies on the road', () => {
    const line = new RacingLine(track.spline!, track.collider, ability()), pos = line.mesh.geometry.getAttribute('position');
    const hit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road' as const, grip: 1, drag: 0 } };
    for (let i = 0; i < pos.count; i += 7) {
      const at = new THREE.Vector3().fromBufferAttribute(pos, i);
      at.y += 1;
      expect(track.collider.cast(at, new THREE.Vector3(0, -1, 0), 3, hit)).toBe(true);
      expect(Math.abs(hit.distance - 1.025)).toBeLessThan(0.06);
    }
  });
});
