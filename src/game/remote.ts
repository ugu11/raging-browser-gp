import * as THREE from 'three';
import type { CarState } from '../../shared/protocol.ts';
import type { CarModel } from '../ac/car.ts';
import { CarView } from './view.ts';

/** Rendering this far in the past means there is nearly always a newer sample to interpolate towards. */
const DELAY = 110;
const a = new THREE.Quaternion(), b = new THREE.Quaternion();

export class RemoteCar {
  readonly view: CarView;
  readonly position = new THREE.Vector3();
  readonly rotation = new THREE.Quaternion();
  readonly velocity = new THREE.Vector3();
  /** Where the car probably is right now, for collisions. */
  readonly ahead = { position: new THREE.Vector3(), rotation: this.rotation, velocity: this.velocity, shape: null as unknown as CarModel['shape'], mass: 1200 };
  state: CarState | null = null;
  private buffer: CarState[] = [];
  constructor(model: CarModel, label: string, spawn: { position: THREE.Vector3; heading: number }) {
    this.view = new CarView(model, label);
    this.ahead.shape = model.shape;
    this.ahead.mass = model.specs.mass;
    this.position.copy(spawn.position);
    this.ahead.position.copy(spawn.position);
    this.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), spawn.heading);
  }
  push(s: CarState) {
    const last = this.buffer.at(-1);
    if (last && s.time <= last.time) return;
    this.buffer.push(s);
    if (this.buffer.length > 30) this.buffer.shift();
  }
  update(now: number, dt: number) {
    const t = now - DELAY, buf = this.buffer;
    while (buf.length > 2 && buf[1]!.time <= t) buf.shift();
    const p = buf[0], n = buf[1];
    if (p) {
      const jumped = n && Math.hypot(n.x - p.x, n.y - p.y, n.z - p.z) > 25; // reset to track
      if (n && t >= p.time && !jumped) {
        // Cubic Hermite through both samples, using the velocities we were sent.
        const span = (n.time - p.time) / 1000, u = Math.min(1, (t - p.time) / 1000 / span), u2 = u * u, u3 = u2 * u;
        const h1 = 2 * u3 - 3 * u2 + 1, h2 = u3 - 2 * u2 + u, h3 = -2 * u3 + 3 * u2, h4 = u3 - u2;
        // After a gap in the data, long tangents would overshoot; fall back to a straight line.
        const k = span < 0.4 ? span : 0;
        this.position.set(
          h1 * p.x + h2 * k * p.vx + h3 * n.x + h4 * k * n.vx, h1 * p.y + h2 * k * p.vy + h3 * n.y + h4 * k * n.vy, h1 * p.z + h2 * k * p.vz + h3 * n.z + h4 * k * n.vz);
        this.rotation.copy(a.set(p.qx, p.qy, p.qz, p.qw).normalize()).slerp(b.set(n.qx, n.qy, n.qz, n.qw).normalize(), u);
        this.state = u < 0.5 ? p : n;
      } else {
        const s = n && jumped ? n : p, ex = Math.min(0.25, Math.max(0, (t - s.time) / 1000));
        this.position.set(s.x + s.vx * ex, s.y + s.vy * ex, s.z + s.vz * ex);
        this.rotation.set(s.qx, s.qy, s.qz, s.qw).normalize();
        this.state = s;
      }
      const l = buf.at(-1)!, lead = Math.min(0.3, Math.max(0, (now - l.time) / 1000));
      this.velocity.set(l.vx, l.vy, l.vz);
      this.ahead.position.set(l.x + l.vx * lead, l.y + l.vy * lead, l.z + l.vz * lead);
    }
    const s = this.state;
    const forward = s ? this.velocity.dot(new THREE.Vector3(0, 0, 1).applyQuaternion(this.rotation)) : 0;
    this.view.update(this.position, this.rotation, s?.steer ?? 0, forward, null, null, dt);
  }
}
