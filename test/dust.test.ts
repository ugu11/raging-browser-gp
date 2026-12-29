import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCar } from '../src/ac/car.ts';
import type { Surface } from '../src/ac/collider.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { Dust, LEVELS, lookOf, LOOKS, rivalSlip, stirred, Trail } from '../src/game/dust.ts';
import { CarPhysics, STEP, type Controls } from '../src/game/physics.ts';
import type { Quality } from '../src/game/stage.ts';
import { CARS, flat, launch, shape, spawn } from './bench.ts';
import { autopilot, gpu, limits, type Model } from './helpers.ts';

const ROAD: Surface = { kind: 'road', grip: 1, drag: 0 }, STAGE: Surface = { kind: 'sand', grip: 0.8, drag: 0.03, valid: true };
const TRAP: Surface = { kind: 'sand', grip: 0.55, drag: 0.9, valid: false }, GRASS: Surface = { kind: 'grass', grip: 0.6, drag: 0.03, valid: true };
const { gt, hatch } = CARS as { gt: (typeof CARS)[string]; hatch: (typeof CARS)[string] };
const NOMINAL = 9.81 / 4, FRAME = 1 / 60;

/** Drives at 60 frames a second and returns how many puffs that made. */
function drive(c: CarPhysics, k: Partial<Controls> | ((t: number) => Controls), seconds: number, { dust = new Dust(), quality = 'high' as Quality, frame = FRAME, calm = false, each = () => {} } = {}) {
  const before = dust.laid;
  for (let t = 0; t < seconds; t += frame) {
    for (let i = 0; i < Math.round(frame / STEP); i++) c.step(typeof k === 'function' ? k(t) : { throttle: 0, brake: 0, steer: 0, handbrake: false, ...k });
    dust.begin(quality, frame, calm);
    dust.own(c, c.position, c.rotation);
    dust.end();
    each();
  }
  return dust.laid - before;
}
const rolling = (v: number, ground = ROAD, specs = gt) => { const c = spawn(specs, flat(ground)); launch(c, v); return c; };

describe('what a wheel throws up', () => {
  it('smokes only when a tyre is really abused', () => {
    expect(stirred(ROAD, 0.35, 0, 40, NOMINAL)).toBe(0); // full lock from a keyboard
    expect(stirred(ROAD, 1, 0, 25, NOMINAL)).toBeCloseTo(1);
    expect(stirred(ROAD, 1, 0, 1, NOMINAL)).toBe(0); // hardly moving
    expect(stirred(ROAD, 0, 1, 1, NOMINAL)).toBeGreaterThan(0.4); // wheelspin at a start
    expect(stirred(ROAD, 0.2, 1, 25, NOMINAL)).toBe(0); // power out of a corner
    expect(stirred(ROAD, 1, 0, 25, 0)).toBe(0); // in the air
  });
  it('raises dust by speed and slip on gravel, and little on grass', () => {
    const on = (s: Surface, slip: number, v: number) => stirred(s, slip, 0, v, NOMINAL);
    expect(on(STAGE, 0, 1)).toBe(0);
    expect(on(STAGE, 0, 20)).toBeGreaterThan(on(STAGE, 0, 8));
    expect(on(STAGE, 0.8, 20)).toBeGreaterThan(on(STAGE, 0, 20) * 1.5);
    expect(on(GRASS, 0, 20)).toBeLessThan(on(STAGE, 0, 20) * 0.35);
  });
  it('picks a colour by the kind of ground', () => {
    expect([ROAD, { ...ROAD, kind: 'kerb' as const }, STAGE, TRAP, GRASS].map(lookOf)).toEqual([LOOKS.smoke, LOOKS.smoke, LOOKS.stage, LOOKS.trap, LOOKS.grass]);
  });
});

describe('the car driven here', () => {
  it('makes none in hard corners and full braking', () => {
    for (const s of [gt, hatch]) {
      expect(drive(rolling(30, ROAD, s), { steer: 1 }, 2)).toBeLessThan(4);
      expect(drive(rolling(50, ROAD, s), { brake: 1 }, 3)).toBe(0);
    }
  });
  it('smokes in a handbrake slide', () => expect(drive(rolling(28), { steer: 1, handbrake: true }, 1.5)).toBeGreaterThan(30));
  it('trails dust on gravel, more with speed, and little on grass', () => {
    const slow = drive(rolling(8, STAGE), { throttle: 0.2 }, 2), fast = drive(rolling(25, STAGE), { throttle: 0.6 }, 2), grass = drive(rolling(25, GRASS), { throttle: 0.6 }, 2);
    expect(slow).toBeGreaterThan(10);
    expect(fast).toBeGreaterThan(slow * 1.3);
    expect(grass).toBeLessThan(fast * 0.4);
  });
  it('lays much the same at any frame rate, and less at lower settings', () => {
    const at = (o: object) => drive(rolling(25, STAGE), { throttle: 0.6 }, 3, o), full = at({});
    expect(at({ frame: 1 / 12 }) / full).toBeCloseTo(1, 0);
    expect(at({ quality: 'medium' })).toBeLessThan(full * 0.8);
    expect(at({ quality: 'low' })).toBeLessThan(full * 0.45);
    expect(at({ calm: true })).toBeLessThan(full * 0.6);
  });
  it('puffs on a hard landing, not on a small hop', () => {
    const drop = (y: number, ground: Surface) => { const c = spawn(gt, flat(ground)); c.position.y = y; return drive(c, {}, 1.5); };
    expect(drop(0.2, STAGE)).toBe(0);
    expect(drop(1.5, STAGE)).toBeGreaterThan(8);
    expect(drop(1.5, ROAD)).toBeGreaterThan(0);
  });
  it('never holds more than its limit, and lets go of everything', () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const dust = new Dust();
      let most = 0;
      drive(rolling(28, STAGE), { throttle: 1, steer: 1 }, 20, { dust, quality: q, each: () => { most = Math.max(most, dust.alive); } });
      expect(most).toBeGreaterThan(20);
      expect(most).toBeLessThanOrEqual(LEVELS[q].max);
      expect(dust.mesh.visible).toBe(true);
      dust.clear();
      expect(dust.alive).toBe(0);
      expect(dust.mesh.visible).toBe(false);
    }
  });
  it('settles after the car has stopped, also hours into a race', () => {
    const dust = new Dust();
    dust.begin('high', 5000); dust.end();
    drive(rolling(25, STAGE), { throttle: 0.6 }, 2, { dust });
    expect(dust.alive).toBeGreaterThan(20);
    expect(dust.mesh.material.uniforms.clock!.value).toBeLessThan(10);
    for (let i = 0; i < 300; i++) { dust.begin('high', FRAME); dust.end(); }
    expect(dust.alive).toBe(0);
    expect(dust.mesh.visible).toBe(false);
  });
  it('leaves no trail across the map when the car is put somewhere else', () => {
    const dust = new Dust(), c = rolling(25, STAGE);
    drive(c, { throttle: 0.6 }, 0.5, { dust });
    c.position.x += 500;
    expect(drive(c, { throttle: 0.6 }, FRAME, { dust })).toBe(0);
  });
  it('writes no depth, which the shade and glow passes read', () => expect(new Dust().mesh.material.depthWrite).toBe(false));
});

describe('a lap of the starter track', () => {
  let track: Track, car: Model;
  beforeAll(async () => {
    track = await loadTrack(buildBuiltinTrack(), '', gpu, limits, () => {});
    car = await loadCar(buildBuiltinCar(), undefined, gpu, limits);
  });
  it('is driven without smoke', () => {
    const c = new CarPhysics(car.shape, car.specs, track.collider), p = track.spawns[0]!;
    c.place(p.position, p.heading);
    const pilot = () => autopilot(track, c.position, c.heading, c.forwardSpeed), dust = new Dust();
    expect(drive(c, pilot, 4, { dust })).toBeLessThan(90); // the wheels spin at a standing start
    expect(drive(c, pilot, 60, { dust })).toBeLessThan(12); // a wisp here and there, on the limit
    expect(c.position.distanceTo(p.position)).toBeGreaterThan(20);
  });
});

describe('rivals', () => {
  const rival = (v: THREE.Vector3, sliding = false, x = 0, throttle = true) => ({ position: new THREE.Vector3(x, 0, 0), rotation: new THREE.Quaternion(), velocity: v, ahead: { shape: shape() }, state: { sliding, throttle }, trail: new Trail() });
  const run = (rs: ReturnType<typeof rival>[], ground: Surface, seconds = 1, quality: Quality = 'high', each = () => {}) => {
    const dust = new Dust(), world = flat(ground), eye = new THREE.Vector3(0, 1, 0);
    for (let t = 0; t < seconds; t += FRAME) {
      dust.begin(quality, FRAME);
      for (const r of rs) { r.position.addScaledVector(r.velocity, FRAME); dust.rival(r, world, eye); }
      dust.end();
      each();
    }
    return dust;
  };
  it('judges them by what they send and how they move', () => {
    expect(rivalSlip(ROAD, false, true, 0.5)).toBe(0);
    expect(stirred(ROAD, rivalSlip(ROAD, true, true, 0.4), 0, 20, NOMINAL)).toBeGreaterThan(0.5);
    expect(stirred(ROAD, rivalSlip(ROAD, true, true, 0.08), 0, 30, NOMINAL)).toBe(0); // power out of a corner
    expect(stirred(ROAD, rivalSlip(ROAD, true, false, 0), 0, 20, NOMINAL)).toBeGreaterThan(0.5); // handbrake in a straight line
    expect(rivalSlip(STAGE, false, true, 0.5)).toBeGreaterThan(rivalSlip(STAGE, false, true, 0.05));
  });
  it('smoke when they slide and raise dust on gravel', () => {
    expect(run([rival(new THREE.Vector3(0, 0, 25))], ROAD).laid).toBe(0);
    expect(run([rival(new THREE.Vector3(10, 0, 22), true)], ROAD).laid).toBeGreaterThan(20);
    expect(run([rival(new THREE.Vector3(0, 0, 25))], STAGE).laid).toBeGreaterThan(20);
  });
  it('are left alone when far away', () => expect(run([rival(new THREE.Vector3(0, 0, 25), false, 400)], STAGE).laid).toBe(0));
  it('share what room there is', () => {
    const crowd = () => Array.from({ length: 15 }, (_, i) => rival(new THREE.Vector3(12, 0, 12), false, i * 2));
    for (const q of ['low', 'medium', 'high'] as const) expect(run(crowd(), STAGE, 1.5, q).laid).toBeLessThan((LEVELS[q].max / 3.5) * 1.5 * 1.25 + 15);
  });
});
