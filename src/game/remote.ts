import * as THREE from 'three';
import type { CarState } from '../../shared/protocol.ts';
import type { CarModel } from '../ac/car.ts';
import { handlingOf } from '../ac/class.ts';
import type { Body } from './collision.ts';
import { CarView } from './view.ts';

/** Guessing further ahead than this does more harm than good; the car waits there for news. */
const MAX_LEAD = 0.3;
/** After this long without news nobody is driving: the car stays in view but can be driven through. */
const SILENT = 1;
/** A step this much bigger than the car's speed explains is a reset to the track. */
const JUMP = 3;
/** How long a car that was reset stays out of reach. */
export const RESET_GRACE = 2;
const Y = new THREE.Vector3(0, 1, 0), nose = new THREE.Vector3(), moved = new THREE.Vector3(), a = new THREE.Quaternion(), b = new THREE.Quaternion();
const heading = (q: THREE.Quaternion) => { nose.set(0, 0, 1).applyQuaternion(q); return Math.atan2(nose.x, nose.z); };
const rotationOf = (s: CarState, out: THREE.Quaternion) => out.set(s.qx, s.qy, s.qz, s.qw).normalize();

/**
 * Another driver's car, shown where it is right now rather than where it was when the news left. What
 * you see is then also what you hit: at 50 m/s a tenth of a second is more than a car length.
 */
export class RemoteCar {
  readonly view: CarView;
  readonly position = new THREE.Vector3();
  readonly rotation = new THREE.Quaternion();
  readonly velocity = new THREE.Vector3();
  /** The same car, for collisions. */
  readonly ahead: Body & { kick: THREE.Vector3; spin: number; yawRate: number };
  state: CarState | null = null;
  private last: CarState | null = null;
  private fresh = false;
  private accel = new THREE.Vector3();
  private yaw = 0;
  /** What is still being smoothed out between the last guess and the news. */
  private error = new THREE.Vector3();
  private kickAge = 0;
  private grace = 0;
  constructor(model: CarModel, label: string, spawn: { position: THREE.Vector3; heading: number }) {
    this.view = new CarView(model, label);
    this.ahead = { position: this.position, rotation: this.rotation, velocity: this.velocity, shape: model.shape, mass: model.specs.mass, inertia: handlingOf(model.specs, model.shape.wheelbase).yaw, kick: new THREE.Vector3(), spin: 0, yawRate: 0 };
    this.position.copy(spawn.position);
    this.rotation.setFromAxisAngle(Y, spawn.heading);
  }
  push(s: CarState) {
    const p = this.last, { ahead, accel } = this;
    if (p && s.time <= p.time) return;
    this.last = s;
    this.fresh = true;
    accel.set(0, 0, 0);
    this.yaw = 0;
    if (!p) return;
    const span = (s.time - p.time) / 1000;
    moved.set(s.x - p.x - ((s.vx + p.vx) / 2) * span, s.y - p.y - ((s.vy + p.vy) / 2) * span, s.z - p.z - ((s.vz + p.vz) / 2) * span);
    if (moved.length() > JUMP + span * 5) { this.grace = RESET_GRACE; ahead.kick.set(0, 0, 0); ahead.spin = 0; this.error.set(NaN, 0, 0); return; }
    // The part of our hits that now shows in its speed no longer has to be imagined.
    accel.set(s.vx - p.vx, s.vy - p.vy, s.vz - p.vz);
    const k = ahead.kick.lengthSq();
    if (k > 0) { const left = 1 - Math.min(1, Math.max(0, accel.dot(ahead.kick) / k)); ahead.kick.multiplyScalar(left); ahead.spin *= left; }
    accel.divideScalar(span);
    if (span > 0.2 || accel.length() > 30) accel.set(0, 0, 0); // a gap or a crash, not driving
    const turn = heading(rotationOf(s, a)) - heading(rotationOf(p, b));
    if (span < 0.2) this.yaw = THREE.MathUtils.clamp(Math.atan2(Math.sin(turn), Math.cos(turn)) / span, -4, 4);
  }
  update(now: number, dt: number) {
    const s = this.last, { ahead, position, velocity, error } = this;
    this.state = s;
    this.grace = Math.max(0, this.grace - dt);
    if (s) {
      const age = Math.max(0, (now - s.time) / 1000), lead = Math.min(MAX_LEAD, age), curve = Math.min(0.15, lead);
      const moving = age < MAX_LEAD ? 1 : 0;
      // Hits it has not told us about yet. If its own browser never felt them, they wear off.
      this.kickAge = ahead.kick.lengthSq() < 0.01 ? 0 : this.kickAge + dt;
      const fade = Math.exp(-dt / 0.3);
      ahead.kick.multiplyScalar(fade);
      ahead.spin *= fade;
      const since = Math.min(lead, this.kickAge), { kick } = ahead;
      const guess = (p: number, v: number, a: number, k: number) => p + v * lead + (a * curve * curve) / 2 + k * since;
      const x = guess(s.x, s.vx, this.accel.x, kick.x), y = guess(s.y, s.vy, this.accel.y, 0), z = guess(s.z, s.vz, this.accel.z, kick.z);
      if (this.fresh && !Number.isNaN(error.x)) error.set(position.x + velocity.x * dt - x, position.y + velocity.y * dt - y, position.z + velocity.z * dt - z);
      if (!(error.length() < 6)) { error.set(0, 0, 0); rotationOf(s, this.rotation); }
      error.multiplyScalar(Math.exp(-dt / 0.09));
      position.set(x + error.x, y + error.y, z + error.z);
      ahead.yawRate = moving * this.yaw + ahead.spin;
      rotationOf(s, a).premultiply(b.setFromAxisAngle(Y, THREE.MathUtils.clamp(this.yaw * curve + ahead.spin * since, -0.6, 0.6)));
      this.rotation.slerp(a, 1 - Math.exp(-dt / 0.05));
      velocity.set(s.vx + this.accel.x * curve, s.vy + this.accel.y * curve, s.vz + this.accel.z * curve).multiplyScalar(moving).add(kick);
      ahead.solid = age < SILENT && !this.grace;
      this.fresh = false;
    }
    this.view.update(position, this.rotation, s?.steer ?? 0, velocity.dot(nose.set(0, 0, 1).applyQuaternion(this.rotation)), null, null, dt);
  }
}
