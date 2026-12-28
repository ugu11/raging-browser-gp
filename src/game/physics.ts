import * as THREE from 'three';
import type { CarShape } from '../ac/car.ts';
import type { Collider, GroundHit, Surface } from '../ac/collider.ts';
import type { CarSpecs } from '../ac/pack.ts';

export interface Controls { throttle: number; brake: number; steer: number; handbrake: boolean }

export const STEP = 1 / 120;
const G = 9.81;
/** Wheel rays start this far above the car's floor so kerbs and compressions are never missed. */
const RAY_UP = 0.9;
const DROOP = 0.14;
const SPRING = 190, DAMPER = 20;
const TYRE_MU = 1.3;
const MAX_REVERSE = 12;

const clamp = THREE.MathUtils.clamp;
const curve = (slip: number) => Math.sin(1.4 * Math.atan(12 * slip));

const ROAD: Surface = { kind: 'road', grip: 1, drag: 0 };
const o = new THREE.Vector3(), down = new THREE.Vector3(), N = new THREE.Vector3(), F = new THREE.Vector3(), L = new THREE.Vector3();
const up = new THREE.Vector3(), t1 = new THREE.Vector3(), t2 = new THREE.Vector3(), push = new THREE.Vector3(), q = new THREE.Quaternion();
const hit: GroundHit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: ROAD };

/**
 * Car model tuned for keyboards.
 *
 * Handling is a two-axle slip model with a wide, forgiving peak, so cars rotate and slide
 * believably. Height, pitch and roll follow four wheel rays rather than a full rigid body, which
 * keeps the car planted on the uneven meshes that real mods contain. Mass, power, top speed, drive
 * layout and wheelbase come from the mod.
 */
export class CarPhysics {
  readonly position = new THREE.Vector3();
  readonly rotation = new THREE.Quaternion();
  readonly velocity = new THREE.Vector3();
  readonly previousPosition = new THREE.Vector3();
  readonly previousRotation = new THREE.Quaternion();
  yawRate = 0;
  /** smoothed steering input, -1..1, positive left */
  steer = 0;
  /** front wheel angle in radians */
  steerAngle = 0;
  gear = 1;
  rpm = 1000;
  throttle = 0;
  braking = false;
  grounded = 0;
  /** 0..1, how far past grip the tyres are */
  sliding = 0;
  surface: Surface = ROAD;
  /** Strongest wall or car impact since last read, in m/s. */
  impact = 0;
  /** longitudinal and lateral acceleration, for body lean */
  readonly accel = { long: 0, lat: 0 };
  readonly gaps = [0, 0, 0, 0];
  readonly shape: CarShape;
  readonly specs: CarSpecs;
  private collider: Collider;
  private shiftTimer = 0;
  private gearTop: number[];
  private contacts = [0, 1, 2, 3].map(() => new THREE.Vector3());
  private drag: number;

  constructor(shape: CarShape, specs: CarSpecs, collider: Collider) {
    this.shape = shape; this.specs = specs; this.collider = collider;
    const n = specs.gears, first = Math.min(0.55, 15 / specs.topSpeed);
    this.gearTop = Array.from({ length: n }, (_, i) => specs.topSpeed * 1.04 * (n === 1 ? 1 : first ** (1 - i / (n - 1))));
    this.drag = (0.85 * specs.power) / specs.mass / specs.topSpeed ** 3;
  }

  /** Speed along the car's nose, m/s. */
  get forwardSpeed() { return this.velocity.dot(t1.set(0, 0, 1).applyQuaternion(this.rotation)); }
  get heading() { t1.set(0, 0, 1).applyQuaternion(this.rotation); return Math.atan2(t1.x, t1.z); }

  place(position: THREE.Vector3, heading: number) {
    this.position.copy(position);
    this.rotation.setFromAxisAngle(t1.set(0, 1, 0), heading);
    this.velocity.set(0, 0, 0);
    this.yawRate = this.steer = this.steerAngle = this.sliding = 0;
    this.gear = 1;
    this.sync();
  }
  private sync() { this.previousPosition.copy(this.position); this.previousRotation.copy(this.rotation); }

  step(input: Controls, dt = STEP) {
    this.sync();
    up.set(0, 1, 0).applyQuaternion(this.rotation);
    const { grip, drag } = this.suspension(dt);
    this.drive(input, grip, drag, dt);
    const limit = 150;
    if (this.velocity.lengthSq() > limit * limit) this.velocity.setLength(limit);
    this.position.addScaledVector(this.velocity, dt);
    this.walls();
  }

  private suspension(dt: number) {
    const { shape, contacts, gaps } = this;
    down.copy(up).negate();
    N.set(0, 0, 0);
    let count = 0, grip = 0, drag = 0, deepest = 0;
    let worst = ROAD;
    for (let i = 0; i < 4; i++) {
      o.copy(shape.contacts[i]!).applyQuaternion(this.rotation).add(this.position).addScaledVector(up, RAY_UP);
      if (this.collider.cast(o, down, RAY_UP + DROOP, hit) && hit.normal.y > 0.35) {
        count++;
        gaps[i] = hit.distance - RAY_UP;
        contacts[i]!.copy(hit.point);
        N.add(hit.normal);
        grip += hit.surface.grip;
        drag += hit.surface.drag;
        if (hit.surface.grip < worst.grip || (worst.kind === 'road' && hit.surface.kind !== 'road')) worst = hit.surface;
        deepest = Math.min(deepest, gaps[i]!);
      } else gaps[i] = DROOP;
    }
    this.grounded = count;
    this.surface = worst;
    this.velocity.y -= G * dt;
    if (!count) {
      // In the air: nose gently follows the flight path.
      if (this.velocity.lengthSq() > 100) this.alignUp(t2.set(0, 1, 0), 1.2 * dt);
      return { grip: 1, drag: 0 };
    }
    N.normalize();
    if (count === 4) { // a fitted plane is steadier than triangle normals
      t1.copy(contacts[0]!).add(contacts[1]!).sub(contacts[2]!).sub(contacts[3]!);
      t2.copy(contacts[0]!).add(contacts[2]!).sub(contacts[1]!).sub(contacts[3]!);
      t1.cross(t2).normalize();
      if (t1.dot(N) > 0.7) N.copy(t1);
    }
    const vn = this.velocity.dot(N);
    let lift = 0;
    for (let i = 0; i < 4; i++) if (gaps[i]! < DROOP) lift += Math.max(0, G - SPRING * gaps[i]! - DAMPER * vn) / 4;
    this.velocity.addScaledVector(N, Math.min(lift, 200) * dt);
    if (deepest < -0.1) { // bottomed out: never sink through the road
      this.position.addScaledVector(N, -deepest - 0.1);
      const into = this.velocity.dot(N);
      if (into < 0) this.velocity.addScaledVector(N, -into);
    }
    this.alignUp(N, 1 - Math.exp(-16 * dt));
    return { grip: grip / count, drag: drag / count };
  }

  private alignUp(target: THREE.Vector3, amount: number) {
    q.setFromUnitVectors(up, target);
    this.rotation.premultiply(q.slerp(IDENTITY, 1 - amount)).normalize();
    up.set(0, 1, 0).applyQuaternion(this.rotation);
  }

  private drive(input: Controls, grip: number, surfaceDrag: number, dt: number) {
    const { specs, shape } = this;
    const hold = this.grounded / 4;
    F.set(0, 0, 1).applyQuaternion(this.rotation);
    L.set(1, 0, 0).applyQuaternion(this.rotation);
    let vl = this.velocity.dot(F), vs = this.velocity.dot(L);
    const speed = Math.hypot(vl, vs);
    const downforce = Math.min(9, speed * speed * 0.0011);
    const g = G + downforce;
    const mu = TYRE_MU * grip * g; // best acceleration the tyres can give

    // Steering: a key press sweeps the wheel, and lock is limited to what the tyres can use at this speed.
    const target = clamp(input.steer, -1, 1);
    const returning = Math.sign(target) !== Math.sign(this.steer) || Math.abs(target) < Math.abs(this.steer);
    const rate = (returning ? 6.5 : THREE.MathUtils.lerp(4.6, 2.7, clamp(speed / 60, 0, 1))) * dt;
    this.steer += clamp(target - this.steer, -rate, rate);
    const lock = Math.min(0.55, (shape.wheelbase * mu) / Math.max(1, speed * speed) + 0.13);
    const drift = vl > 6 ? Math.atan2(vs, vl) : 0;
    this.steerAngle = clamp(this.steer * lock + clamp(drift * 0.55, -0.3, 0.3), -0.65, 0.65);

    // One pedal logic for both keys: brake becomes reverse once stopped.
    let throttle = clamp(input.throttle, 0, 1), brake = clamp(input.brake, 0, 1), reverse = 0;
    if (vl < -0.5 && throttle > 0) { brake = throttle; throttle = 0; }
    else if (vl < 0.8 && brake > 0 && throttle === 0) { reverse = brake; brake = 0; }
    this.throttle = Math.max(throttle, reverse);
    this.braking = brake > 0;
    this.gearbox(vl, throttle, dt);

    let drive = 0;
    if (throttle > 0 && this.shiftTimer <= 0) {
      const x = this.rpm / specs.maxRpm, torque = 1 - 1.5 * (x - 0.85) ** 2;
      drive = (throttle * 0.85 * specs.power * torque) / specs.mass / Math.max(4, vl);
    } else if (reverse > 0 && vl > -MAX_REVERSE) drive = -5 * reverse;
    const share = specs.drive === 'AWD' ? 0.92 : specs.drive === 'RWD' ? 0.62 : 0.5;
    drive = clamp(drive, -mu * share, mu * share);

    let resist = brake * mu * 0.95 + (input.handbrake ? mu * 0.4 : 0) + 0.1 + this.drag * vl * vl + surfaceDrag * Math.abs(vl) * 0.4;
    if (!throttle && !reverse) resist += 0.7;
    const ax = drive * hold;
    vl += ax * dt;
    const slow = (resist * hold + (1 - hold) * this.drag * vl * vl) * dt;
    vl = Math.abs(vl) <= slow && !drive ? 0 : vl - Math.sign(vl) * Math.min(Math.abs(vl), slow);

    let slip = 0, ay = 0;
    if (hold > 0) {
      const half = shape.wheelbase / 2, along = Math.max(0.5, Math.abs(vl));
      const front = Math.atan2(vs + half * this.yawRate, along) - this.steerAngle * Math.sign(vl || 1);
      const rear = Math.atan2(vs - half * this.yawRate, along);
      // Power and braking use up some of the grip that would hold the car sideways.
      const used = (f: number) => Math.sqrt(1 - Math.min(0.8, Math.abs(f)) ** 2 * 0.75);
      const rearLoad = specs.drive === 'FWD' ? 0 : ax / (mu || 1), frontLoad = specs.drive === 'RWD' ? 0 : ax / (mu || 1);
      const af = -0.5 * mu * curve(front) * used(frontLoad + brake * 0.6);
      const ar = -0.5 * mu * curve(rear) * used(rearLoad + brake * 0.4) * (input.handbrake ? 0.45 : 1.12);
      const dynVs = vs + (af + ar) * hold * dt;
      let dynYaw = this.yawRate + ((half * (af - ar)) / (half * half * 1.15)) * hold * dt;
      dynYaw -= dynYaw * (input.handbrake ? 0.5 : 1.6) * dt;
      // Below walking pace slip angles are meaningless, so the car just rolls where the wheels point.
      const k = THREE.MathUtils.smoothstep(speed, 2.5, 6.5);
      const rollYaw = (vl * Math.tan(this.steerAngle)) / shape.wheelbase;
      const settle = 1 - Math.exp(-14 * dt);
      const newVs = THREE.MathUtils.lerp(vs - vs * settle, dynVs, k);
      this.yawRate = THREE.MathUtils.lerp(this.yawRate + (rollYaw - this.yawRate) * settle, dynYaw, k);
      ay = (newVs - vs) / dt;
      slip = k * clamp((Math.max(Math.abs(rear), Math.abs(front)) - 0.13) / 0.25, 0, 1);
      vs = newVs;
      if (speed < 0.3 && !drive && !input.steer) vs = 0;
    }
    if (input.handbrake && speed > 5) slip = Math.max(slip, 0.5);
    this.sliding += (slip * (hold > 0 ? 1 : 0) - this.sliding) * Math.min(1, 14 * dt);
    const lean = Math.min(1, 7 * dt), long = (vl - this.velocity.dot(F)) / dt;
    this.accel.long += (clamp(long, -20, 20) - this.accel.long) * lean;
    this.accel.lat += (clamp(ay, -20, 20) - this.accel.lat) * lean;

    this.velocity.addScaledVector(F, vl - this.velocity.dot(F));
    this.velocity.addScaledVector(L, vs - this.velocity.dot(L));
    this.yawRate = clamp(this.yawRate, -4, 4);
    this.rotation.premultiply(q.setFromAxisAngle(up, this.yawRate * dt)).normalize();
  }

  private gearbox(vl: number, throttle: number, dt: number) {
    this.shiftTimer -= dt;
    const v = Math.abs(vl), top = this.gearTop;
    if (vl < -0.5) this.gear = -1;
    else if (this.gear < 1) this.gear = 1;
    else if (this.shiftTimer <= 0) {
      if (this.gear < top.length && v > top[this.gear - 1]! * 0.97) { this.gear++; this.shiftTimer = 0.11; }
      else if (this.gear > 1 && v < top[this.gear - 2]! * 0.78) { this.gear--; this.shiftTimer = 0.08; }
    }
    const max = this.specs.maxRpm, idle = Math.min(1100, max * 0.15);
    let want = Math.max(idle, (v / top[Math.max(0, this.gear - 1)]!) * max);
    if (v < 4 && throttle > 0) want = Math.max(want, max * 0.45 * throttle);
    this.rpm += (Math.min(max, want) - this.rpm) * Math.min(1, 16 * dt);
  }

  private walls() {
    const { shape } = this, r = shape.halfWidth * 0.95;
    const travel = t1.subVectors(this.position, this.previousPosition).length();
    if (travel > r * 0.4) {
      // Fast enough to skip through a thin wall in one step: sweep first.
      o.copy(this.previousPosition).addScaledVector(up, r + 0.25);
      t1.divideScalar(travel);
      if (this.collider.cast(o, t1, travel + r * 0.5, hit) && Math.abs(hit.normal.y) < 0.55) {
        this.position.copy(this.previousPosition).addScaledVector(t1, Math.max(0, hit.distance - r * 0.5));
      }
    }
    F.set(0, 0, 1).applyQuaternion(this.rotation);
    for (const z of [shape.front - r, 0, shape.rear + r]) {
      o.copy(this.position).addScaledVector(up, r + 0.25).addScaledVector(F, z);
      const depth = this.collider.hitWall(o, r, push);
      if (depth > 0) this.shove(push, depth, z, 0.15);
    }
  }

  /** Resolves an overlap: moves out, removes the speed going in, and turns the nose away. */
  shove(dir: THREE.Vector3, depth: number, leverZ: number, bounce: number, otherSpeed = 0) {
    this.position.addScaledVector(dir, Math.min(depth, 0.5));
    const vn = this.velocity.dot(dir) - otherSpeed;
    if (vn >= 0) return;
    this.velocity.addScaledVector(dir, -vn * (1 + bounce));
    this.velocity.multiplyScalar(1 - Math.min(0.12, -vn * 0.012));
    const side = dir.dot(L.set(1, 0, 0).applyQuaternion(this.rotation));
    this.yawRate = clamp(this.yawRate + side * leverZ * Math.min(-vn, 12) * 0.12, -2.5, 2.5);
    this.impact = Math.max(this.impact, -vn);
  }
}
const IDENTITY = new THREE.Quaternion();

/** Pushes a car out of another one. Each client only moves its own car, so it takes half the overlap. */
export function collideCars(own: CarPhysics, other: { position: THREE.Vector3; rotation: THREE.Quaternion; velocity: THREE.Vector3; shape: CarShape }) {
  if (own.position.distanceToSquared(other.position) > 64) return;
  const discs = (s: CarShape) => [s.front - s.halfWidth, 0, s.rear + s.halfWidth];
  for (const a of discs(own.shape)) for (const b of discs(other.shape)) {
    o.set(0, 0, a).applyQuaternion(own.rotation).add(own.position);
    t2.set(0, 0, b).applyQuaternion(other.rotation).add(other.position);
    push.subVectors(o, t2);
    if (Math.abs(push.y) > 1.6) continue;
    push.y = 0;
    const d = push.length(), reach = own.shape.halfWidth + other.shape.halfWidth;
    if (d >= reach || d < 1e-4) continue;
    push.divideScalar(d);
    const theirs = other.velocity.dot(push), mine = own.velocity.dot(push);
    own.shove(push, (reach - d) * 0.5, a, 0, (mine + theirs) / 2);
  }
}
