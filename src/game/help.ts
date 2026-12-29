import * as THREE from 'three';
import type { CarShape } from '../ac/car.ts';
import { handlingOf } from '../ac/class.ts';
import { Collider } from '../ac/collider.ts';
import type { CarSpecs } from '../ac/pack.ts';
import type { Setup } from '../../shared/setup.ts';
import { CarPhysics, STEP, type Controls } from './physics.ts';

/** How far a car may swing out, in degrees, before it counts as hard to drive with keys. */
const MOST = 20;
const S = 5000;
const DRIVERS: Partial<Controls>[] = [{}, { throttle: 1 }, { brake: 1 }];
let ground: Collider | undefined;

/** The furthest a car swings out, in degrees, when somebody does all the wrong things with keys and a stick. */
export function wildest(shape: CarShape, specs: CarSpecs, helped: number, setup: Setup | null = null, stopAt = Infinity) {
  ground ??= new Collider(new Float32Array([-S, 0, -S, -S, 0, S, S, 0, S, -S, 0, -S, S, 0, S, S, 0, -S]), new Uint8Array(2), [{ kind: 'road', grip: 1, drag: 0 }]);
  const at = new THREE.Vector3(), q = new THREE.Quaternion();
  let worst = 0;
  for (const device of [undefined, 'stick'] as const) for (const speed of [18, 32, 50]) for (const pedals of DRIVERS) for (const flick of [false, true]) {
    const car = new CarPhysics(shape, specs, ground, setup, helped);
    car.place(at.set(0, 0, 0), 0);
    car.velocity.set(0, 0, speed);
    for (let t = 0; t < (flick ? 2.4 : 2); t += STEP) {
      // Either held over, with the throttle let go half-way, or thrown from side to side.
      const lift = !flick && t > 1.3 && pedals.throttle;
      car.step({ throttle: 0, brake: 0, handbrake: false, ...(!lift && pedals), device, steer: flick && Math.floor(t / 0.6) % 2 ? -1 : 1 });
      if (car.velocity.lengthSq() < 25) break;
      at.copy(car.velocity).applyQuaternion(q.copy(car.rotation).invert());
      worst = Math.max(worst, Math.abs(Math.atan2(at.x, at.z)) * THREE.MathUtils.RAD2DEG);
    }
    if (worst > stopAt) return worst;
  }
  return worst;
}

/**
 * How much of the driver's help a car keeps while it behaves. One whose mod says how it is made gets little, so that it
 * drives like itself, but as much more as it needs to stay easy: each is tried out before anyone drives it.
 * Racing cars keep nearly all of it, and cars nothing is known about keep it all.
 */
export function helpFor(shape: CarShape, specs: CarSpecs, setup: Setup | null = null) {
  const { known, race } = handlingOf(specs, shape.wheelbase);
  if (!known) return 1;
  for (const helped of race ? [0.85] : [0.35, 0.55, 0.75]) if (wildest(shape, specs, helped, setup, MOST) <= MOST) return helped;
  return 1;
}
