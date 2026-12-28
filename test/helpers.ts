import * as THREE from 'three';
import { loadCar } from '../src/ac/car.ts';
import type { Track } from '../src/ac/track.ts';
import type { Controls } from '../src/game/physics.ts';

export const gpu = { s3tc: true, rgtc: true, bptc: true };
export const limits = { maxSize: 1024, anisotropy: 1 };
export type Model = Awaited<ReturnType<typeof loadCar>>;

/** Drives using only what a keyboard offers: keys fully on or off. */
export function autopilot(track: Track, pos: THREE.Vector3, heading: number, speed: number): Controls {
  const line = track.spline!, s = line.locate(pos.x, pos.y, pos.z).s;
  const aim = line.sample(s + 8 + speed * 0.45);
  let err = Math.atan2(aim.x - pos.x, aim.z - pos.z) - heading;
  err = Math.atan2(Math.sin(err), Math.cos(err));
  let limit = 90;
  for (let d = 5; d < 150; d += 8) {
    const a = line.sample(s + d).heading, b = line.sample(s + d + 12).heading;
    const k = Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a))) / 12;
    limit = Math.min(limit, Math.sqrt((10 / Math.max(k, 1e-4)) + 2 * 9 * d));
  }
  return { throttle: speed < limit ? 1 : 0, brake: speed > limit + 2 ? 1 : 0, steer: err > 0.03 ? 1 : err < -0.03 ? -1 : 0, handbrake: false };
}
