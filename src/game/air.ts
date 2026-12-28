import type { Body } from './collision.ts';

/** What other cars do to the air around one car, each 0..1. */
export interface Air {
  /** Hole in the air behind a car ahead: less drag. */
  tow: number;
  /** The same air is churned up, so wings and the front tyres work less well. */
  dirty: number;
  /** A car close behind fills in the wake, which helps a little too. */
  push: number;
}
export const STILL: Readonly<Air> = { tow: 0, dirty: 0, push: 0 };
/** Metres behind a car after which its wake is gone. */
const REACH = 60;

const ramp = (x: number, from: number, to: number) => { const t = Math.min(1, Math.max(0, (x - from) / (to - from))); return t * t * (3 - 2 * t); };

/** Adds up the wakes a car is driving through. A wake trails along the path of the car that makes it, widening as it fades. */
export function airAround(own: Pick<Body, 'position' | 'velocity' | 'shape'>, rivals: Iterable<Body>, out: Air): Air {
  let clean = 1, smooth = 1, push = 0;
  const ownSpeed = Math.hypot(own.velocity.x, own.velocity.z);
  for (const r of rivals) {
    const speed = Math.hypot(r.velocity.x, r.velocity.z);
    if (r.solid === false || speed < 12 || ownSpeed < 12 || Math.abs(own.position.y - r.position.y) > 4) continue;
    const dx = r.velocity.x / speed, dz = r.velocity.z / speed;
    if ((own.velocity.x * dx + own.velocity.z * dz) / ownSpeed < 0.8) continue;
    const x = own.position.x - r.position.x, z = own.position.z - r.position.z, along = x * dx + z * dz, side = Math.abs(x * dz - z * dx);
    const behind = -along - own.shape.front + r.shape.rear, ahead = along + own.shape.rear - r.shape.front, strong = ramp(speed, 12, 40);
    if (behind > -1 && behind < REACH) {
      const d = Math.max(0, behind), width = 1.2 + d * 0.045;
      const here = strong * (1 - ramp(side, width * 0.5, width * 1.5)) * (1 - ramp(d, REACH * 0.6, REACH));
      clean *= 1 - here * Math.exp(-d / 28);
      smooth *= 1 - here * Math.exp(-d / 14);
    } else if (ahead > -1 && ahead < 12) push = Math.max(push, strong * (1 - ramp(side, 0.6, 1.8)) * (1 - Math.max(0, ahead) / 12));
  }
  out.tow = 1 - clean; out.dirty = 1 - smooth; out.push = push;
  return out;
}
