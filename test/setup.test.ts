import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Setup } from '../shared/setup.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { CarPhysics, type Controls } from '../src/game/physics.ts';
import { canTune } from '../src/game/slide.ts';
import { flat, launch, shape, slideOf, until } from './bench.ts';

const ground = flat(), DEG = 180 / Math.PI, angle = (c: CarPhysics) => Math.abs(slideOf(c)) * DEG;
const SPORTS: CarSpecs = { mass: 1280, power: 260e3, topSpeed: 70, drive: 'RWD', gears: 6, maxRpm: 7500, class: 'sports' };
const GT: CarSpecs = { mass: 1300, power: 395e3, topSpeed: 78, drive: 'RWD', gears: 6, maxRpm: 8000, class: 'gt' };
const EASY: Setup = { diff: 0.9, lock: 50 }, HARD: Setup = { rear: 0.92, diff: 1, camber: -5, toe: -0.1, lock: 58, power: 1.3 }, WILD: Setup = { rear: 0.8, diff: 1, camber: -8, toe: -0.5, lock: 65, power: 1.6 };
const make = (specs: CarSpecs, setup: Setup | null, v: number) => { const c = new CarPhysics(shape(), specs, ground, setup); c.place(new THREE.Vector3(), 0); launch(c, v); return c; };
const swing = (c: CarPhysics, pull = 0.4) => { until(c, { steer: 1 }, () => false, 0.2); until(c, { steer: 1, handbrake: true }, () => false, pull); };
/** Full throttle, steering only to keep the angle near 30 degrees. */
const hold = (c: CarPhysics, seconds: number) => { let on = 0, most = 0; for (let i = 0; i < seconds * 120; i++) { c.step({ throttle: 1, brake: 0, steer: angle(c) > 32 ? -1 : 1, handbrake: false }); if (angle(c) > 12) on += 1 / 120; most = Math.max(most, angle(c)); } return { on, most }; };

describe('the new sliding physics', () => {
  it.each([['easy', EASY, 0.85, 1.15], ['aggressive', HARD, 0.85, 1.35]] as const)('keeps a slide and its speed on the throttle alone: %s', (_n, setup, lo, hi) => {
    for (const v of [16, 24]) {
      const c = make(SPORTS, setup, v);
      swing(c);
      const from = c.velocity.length(), { on, most } = hold(c, 8), share = c.velocity.length() / from;
      expect(on).toBeGreaterThan(7.5);
      expect(most).toBeLessThan(50);
      expect(share).toBeGreaterThan(lo);
      expect(share).toBeLessThan(hi);
    }
  });
  it('comes from what the car is, not from what it is called', () => {
    const s = (car: Partial<CarSpecs>, setup: Setup = {}) => new CarPhysics(shape(), { ...SPORTS, ...car }, ground, setup).slide, base = s({}, { diff: 0.6, lock: 42 });
    for (const [better, worse] of [[{ diff: 0.9 }, { diff: 0.1 }], [{ lock: 46 }, { lock: 30 }], [{ camber: -5 }, { camber: 0 }], [{ toe: -0.4 }, { toe: 0.5 }]] as Setup[][]) {
      expect(s({}, { diff: 0.6, lock: 42, ...better })).toBeGreaterThan(base);
      expect(s({}, { diff: 0.6, lock: 42, ...worse })).toBeLessThan(base);
    }
    expect(s({ mass: 1100, power: 60e3 }, EASY)).toBeLessThan(0.1);
    expect(s({ drive: 'FWD' }, HARD)).toBe(0);
    expect(s({ diff: 0.95, lock: 54, camber: -5 })).toBeGreaterThan(0.9); // a mod made for it needs no setup
    expect(s({})).toBeLessThan(0.6);
    expect([canTune(SPORTS), canTune(GT), canTune({ ...GT, lock: 54 })]).toEqual([true, false, true]);
  });
  it('leaves GT cars exactly as they were', () => {
    const [a, b] = [null, {}].map((s) => make(GT, s, 30)) as [CarPhysics, CarPhysics];
    const keys: Partial<Controls>[] = [{ steer: 1, throttle: 1 }, { steer: 1, handbrake: true }, { steer: 1, throttle: 1 }, { steer: -1, brake: 1 }, { steer: -0.5, throttle: 1 }];
    for (const k of keys) { for (const c of [a, b]) until(c, k, () => false, 0.7); expect(b.position.toArray()).toEqual(a.position.toArray()); expect(b.yawRate).toBe(a.yawRate); }
  });
  it('drives a sports car as before for as long as it does not slide', () => {
    for (const v of [16, 24, 32, 45]) for (const k of [{ steer: 1, throttle: 1 }, { steer: 1 }, { steer: 0.5, throttle: 1 }, { steer: 1, brake: 1 }]) {
      const [a, b] = [null, {}].map((s) => { const c = make(SPORTS, s, v); until(c, k, () => false, 2); return c; }) as [CarPhysics, CarPhysics];
      expect(b.position.distanceTo(a.position), `${v} ${JSON.stringify(k)}`).toBeLessThan(0.3);
    }
  });
  it.each([['easy', EASY], ['aggressive', HARD], ['wildest', WILD]] as const)('never spins on keys, and gathers itself up when lifting: %s', (_n, setup) => {
    for (const v of [16, 24, 32, 45]) for (const k of [{ throttle: 1 }, {}, { brake: 1 }]) {
      const c = make(SPORTS, setup, v);
      let most = 0;
      swing(c);
      until(c, { steer: 1, throttle: 1 }, () => false, 2, () => { most = Math.max(most, angle(c)); });
      until(c, { steer: 1, ...k }, () => c.velocity.length() < 4, 3, () => { most = Math.max(most, angle(c)); });
      expect(most, `${v} ${JSON.stringify(k)}`).toBeLessThan(60);
      expect(until(c, {}, () => angle(c) < 6 || c.velocity.length() < 3, 4)).toBeLessThan(3);
    }
  });
  it('links slides one way and the other', () => {
    const c = make(SPORTS, EASY, 24);
    swing(c); until(c, { steer: 1, throttle: 1 }, () => false, 1.5);
    const first = slideOf(c);
    until(c, { steer: -1 }, () => false, 0.3); until(c, { steer: -1, handbrake: true }, () => false, 0.4); until(c, { steer: -1, throttle: 1 }, () => false, 1);
    expect(slideOf(c) * first).toBeLessThan(0);
    expect(angle(c)).toBeGreaterThan(15);
  });
});
