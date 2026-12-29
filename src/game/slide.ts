import { CLASSES, classOf, type CarClass } from '../ac/class.ts';
import type { CarSpecs } from '../ac/pack.ts';
import type { Setup } from '../../shared/setup.ts';

/** What a car has where neither its mod nor its owner says: differential, steering lock and front camber. */
const USUAL: Record<CarClass, { diff: number; lock: number; camber: number }> = {
  road: { diff: 0.1, lock: 36, camber: -0.8 },
  sports: { diff: 0.45, lock: 36, camber: -1.5 },
  gt: { diff: 0.6, lock: 24, camber: -3.5 },
  prototype: { diff: 0.6, lock: 20, camber: -3 },
  formula: { diff: 0.6, lock: 18, camber: -3 },
};
const between = (v: number, lo: number, hi: number) => { const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo))); return t * t * (3 - 2 * t); };

/** The figures behind a car's slides, the owner's setup first, then the mod's, then what such cars usually have. */
export function chassisOf(car: CarSpecs, setup: Setup = {}): Required<Setup> {
  const usual = USUAL[classOf(car)];
  return { rear: setup.rear ?? 1, power: setup.power ?? 1, diff: setup.diff ?? car.diff ?? usual.diff, lock: setup.lock ?? car.lock ?? usual.lock, camber: setup.camber ?? car.camber ?? usual.camber, toe: setup.toe ?? car.toe ?? 0.1 };
}
/** Racing cars are kept level with each other, unless they steer far enough to be made for sliding. */
export const canTune = (car: CarSpecs) => !CLASSES[classOf(car)].race || (car.lock ?? 0) >= 40;

/**
 * How well a car keeps a slide going on the throttle, 0 to 1. It takes all of it at once: power beyond what the driven
 * tyres hold, a differential that spins both of them, front wheels that turn far enough to follow, and tyres that let go
 * gently. Slicks and little steering lock leave a racing car with nothing. `grip` is the tyres' friction.
 */
export function slideOf(car: CarSpecs, grip: number, c: Required<Setup>) {
  if (car.drive === 'FWD') return 0;
  const weight = car.drive === 'AWD' ? 1 : 1 - (car.frontWeight ?? 0.48);
  // At 70 km/h, where most slides are.
  const push = (car.power * c.power * 0.88) / car.mass / 19.5 / (grip * c.rear * 9.81 * weight);
  const tail = 1 + 0.5 * Math.min(0.5, Math.max(-0.5, 0.1 - c.toe));
  const nose = 1 + 0.15 * between(-c.camber, 0, 6);
  return Math.min(1, between(push, 0.5, 1.35) * (0.4 + 0.6 * c.diff) * between(c.lock, 24, 46) * (1 - between(grip * c.rear, 1.4, 1.55)) * tail * nose);
}
