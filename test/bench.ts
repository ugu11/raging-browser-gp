// Prints handling figures for three very different cars: node test/bench.ts
import * as THREE from 'three';
import type { CarShape } from '../src/ac/car.ts';
import { Collider, type Surface } from '../src/ac/collider.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { CarPhysics, STEP, type Controls } from '../src/game/physics.ts';

export function flat(surface: Surface = { kind: 'road', grip: 1, drag: 0 }) {
  const S = 20000;
  return new Collider(new Float32Array([-S, 0, -S, -S, 0, S, S, 0, S, -S, 0, -S, S, 0, S, S, 0, -S]), new Uint8Array(2), [surface]);
}
export const shape = (wheelbase = 2.6): CarShape => ({
  contacts: [[0.8, 1], [-0.8, 1], [0.8, -1], [-0.8, -1]].map(([x, z]) => new THREE.Vector3(x, 0, (z! * wheelbase) / 2)),
  radius: [0.33, 0.33], wheelbase, halfWidth: 0.95, front: 2.1, rear: -2.1, height: 1.2,
});
export const CARS: Record<string, CarSpecs> = {
  hatch: { mass: 1050, power: 97e3, topSpeed: 54, drive: 'FWD', gears: 5, maxRpm: 6800 },
  gt: { mass: 1240, power: 340e3, topSpeed: 78, drive: 'RWD', gears: 6, maxRpm: 7800 },
  formula: { mass: 660, power: 560e3, topSpeed: 94, drive: 'RWD', gears: 8, maxRpm: 12000, race: true },
};
export const spawn = (specs: CarSpecs, ground = flat()) => { const c = new CarPhysics(shape(), specs, ground); c.place(new THREE.Vector3(), 0); return c; };
const key = (k: Partial<Controls>): Controls => ({ throttle: 0, brake: 0, steer: 0, handbrake: false, ...k });
export const slideOf = (c: CarPhysics) => { const v = c.velocity.clone().applyQuaternion(c.rotation.clone().invert()); return Math.atan2(v.x, v.z); };

/** Runs until `done` or the time limit; returns seconds. */
export function until(c: CarPhysics, k: Partial<Controls>, done: () => boolean, max = 60, each?: () => void) {
  let t = 0;
  while (t < max && !done()) { c.step(key(k)); each?.(); t += STEP; }
  return t;
}
export const launch = (c: CarPhysics, v: number) => { c.velocity.set(0, 0, v); until(c, { throttle: 0.3 }, () => false, 0.4); c.velocity.set(0, 0, v); };

export function measure(specs: CarSpecs) {
  let c = spawn(specs);
  const to100 = until(c, { throttle: 1 }, () => c.forwardSpeed >= 27.78);
  until(c, { throttle: 1 }, () => false, 60);
  const top = c.forwardSpeed * 3.6;
  c = spawn(specs); launch(c, 27.78);
  const z = c.position.z;
  until(c, { brake: 1 }, () => c.forwardSpeed < 0.3, 10);
  const stop = c.position.z - z;
  const corner = (v: number, k: Partial<Controls>) => {
    c = spawn(specs); launch(c, v);
    let g = 0, n = 0, slide = 0, t = 0;
    until(c, { steer: 1, ...k }, () => false, 2, () => { t += STEP; slide = Math.max(slide, Math.abs(slideOf(c))); if (t > 0.8) { g += (Math.abs(c.yawRate) * c.velocity.length()) / 9.81; n++; } });
    return `${(g / n).toFixed(2)}g/${((slide * 180) / Math.PI).toFixed(0)}°`;
  };
  return { '0-100 s': to100.toFixed(1), 'top km/h': top.toFixed(0), '100-0 m': stop.toFixed(0), 'coast 80': corner(22, {}), 'power 80': corner(22, { throttle: 1 }), 'coast 180': corner(50, {}), 'power 180': corner(50, { throttle: 1 }), 'brake 180': corner(50, { brake: 1 }), 'handbrake 80': corner(22, { handbrake: true }) };
}
if (process.argv[1]?.endsWith('bench.ts')) console.table(Object.fromEntries(Object.entries(CARS).map(([n, s]) => [n, measure(s)])));
