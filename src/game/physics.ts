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
const EFFICIENCY = 0.88;
/** Slightly stronger rear tyres: the car pushes wide before it spins. */
const REAR_BIAS = 1.08;
const caps = [0, 0, 0, 0];
const MAX_REVERSE = 12;

const clamp = THREE.MathUtils.clamp;
const curve = (slip: number) => Math.sin(1.4 * Math.atan(15 * slip));

const ROAD: Surface = { kind: 'road', grip: 1, drag: 0 };
const o = new THREE.Vector3(), down = new THREE.Vector3(), N = new THREE.Vector3(), F = new THREE.Vector3(), L = new THREE.Vector3();
const up = new THREE.Vector3(), t1 = new THREE.Vector3(), t2 = new THREE.Vector3(), push = new THREE.Vector3(), q = new THREE.Quaternion();
const hit: GroundHit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: ROAD };

/**
 * Car model tuned for keyboards.
 *
 * Each tyre has its own load, slip angle and grip budget. Weight moves forward under braking,
 * back under power and outward in corners, so lifting off tightens the line and flooring it out of
 * a slow corner loosens a rear-driven car. Slip curves have a wide, forgiving peak. Height, pitch and roll follow four wheel rays rather than a full rigid body, which
 * keeps the car planted on the uneven meshes that real mods contain. Mass, power curve, gearing,
 * tyre grip, balance and wheelbase come from the mod where it has them.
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
  /** How quickly a key press turns the wheel; 1 is normal. Full lock is the same at any setting. */
  steerSpeed = 1;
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
  /** Per wheel: weight carried, surface grip, and how far past its peak the tyre is (0..1). */
  readonly loads = [0, 0, 0, 0];
  readonly grips = [1, 1, 1, 1];
  readonly slips = [0, 0, 0, 0];
  /** Per wheel: slip angle in radians, 0 when crawling, and what it stands on (null in the air). */
  readonly angles = [0, 0, 0, 0];
  readonly under: (Surface | null)[] = [ROAD, ROAD, ROAD, ROAD];
  /** 0..1 power beyond what the driven tyres can take */
  wheelspin = 0;
  readonly shape: CarShape;
  readonly specs: CarSpecs;
  private collider: Collider;
  private shiftTimer = 0;
  private gearTop: number[];
  private contacts = [0, 1, 2, 3].map(() => new THREE.Vector3());
  private drag: number;
  private mu: number;
  private downforce: number;
  private track: number;
  /** z is relative to the middle of the wheelbase */
  private cg: { front: number; height: number; z: number };
  private driven: boolean[];
  private launchRpm: number;
  /** What the ground pushes back with, smoothed; drops over crests and rises in dips. */
  private support = G;
  private rates = { long: 0, lat: 0 };

  constructor(shape: CarShape, specs: CarSpecs, collider: Collider) {
    this.shape = shape; this.specs = specs; this.collider = collider;
    const { gears: n, topSpeed, maxRpm, race } = specs;
    this.mu = clamp(specs.grip ?? (race ? 1.55 : clamp(1.05 + (specs.power / specs.mass) / 1200, 1.1, 1.35)), 0.9, 1.8);
    // Road cars get just enough to feel planted at speed; race cars corner visibly harder the faster they go.
    this.downforce = race ? 0.0042 : 0.0008;
    this.track = clamp(Math.abs(shape.contacts[0]!.x - shape.contacts[1]!.x), 1.1, 2.2);
    const front = specs.frontWeight ?? (specs.drive === 'FWD' ? 0.6 : specs.drive === 'AWD' ? 0.54 : 0.48);
    this.cg = { front, height: specs.cgHeight ?? (race ? 0.32 : clamp(shape.height * 0.4, 0.35, 0.7)), z: shape.wheelbase * (front - 0.5) };
    this.driven = [0, 1, 2, 3].map((i) => (i < 2 ? specs.drive !== 'RWD' : specs.drive !== 'FWD'));
    this.launchRpm = maxRpm * 0.5;
    const first = Math.min(0.5, 17 / topSpeed);
    const geared = specs.ratios?.map((r) => ((maxRpm / 60) * 2 * Math.PI * shape.radius[specs.drive === 'FWD' ? 0 : 1]) / r);
    // Use the mod's own gearing unless it contradicts the top speed it claims.
    this.gearTop = geared && geared.at(-1)! > topSpeed * 0.9 && geared.at(-1)! < topSpeed * 2.2 ? geared
      : Array.from({ length: n }, (_, i) => topSpeed * 1.04 * (n === 1 ? 1 : first ** (1 - i / (n - 1))));
    const best = Math.max(...this.gearTop.filter((v) => v >= topSpeed).map((v) => this.powerAt((topSpeed / v) * maxRpm)), specs.power * 0.5);
    this.drag = Math.max(1e-5, ((EFFICIENCY * best) / specs.mass / topSpeed - 0.1) / topSpeed ** 2);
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
    this.support = G;
    this.wheelspin = this.accel.long = this.accel.lat = this.rates.long = this.rates.lat = 0;
    this.sync();
  }
  private sync() { this.previousPosition.copy(this.position); this.previousRotation.copy(this.rotation); }

  step(input: Controls, dt = STEP) {
    this.sync();
    up.set(0, 1, 0).applyQuaternion(this.rotation);
    this.drive(input, this.suspension(dt), dt);
    const limit = 150;
    if (this.velocity.lengthSq() > limit * limit) this.velocity.setLength(limit);
    this.position.addScaledVector(this.velocity, dt);
    this.walls();
  }

  private suspension(dt: number) {
    const { shape, contacts, gaps } = this;
    down.copy(up).negate();
    N.set(0, 0, 0);
    let count = 0, drag = 0, deepest = 0;
    let worst = ROAD;
    for (let i = 0; i < 4; i++) {
      o.copy(shape.contacts[i]!).applyQuaternion(this.rotation).add(this.position).addScaledVector(up, RAY_UP);
      if (this.collider.cast(o, down, RAY_UP + DROOP, hit) && hit.normal.y > 0.35) {
        count++;
        gaps[i] = hit.distance - RAY_UP;
        contacts[i]!.copy(hit.point);
        N.add(hit.normal);
        this.grips[i] = hit.surface.grip;
        this.under[i] = hit.surface;
        drag += hit.surface.drag;
        if (hit.surface.grip < worst.grip || (worst.kind === 'road' && hit.surface.kind !== 'road')) worst = hit.surface;
        deepest = Math.min(deepest, gaps[i]!);
      } else { gaps[i] = DROOP; this.under[i] = null; }
    }
    this.grounded = count;
    this.surface = worst;
    this.velocity.y -= G * dt;
    this.velocity.addScaledVector(up, -Math.min(30, this.velocity.lengthSq() * this.downforce) * dt);
    if (!count) {
      // In the air: nose gently follows the flight path.
      if (this.velocity.lengthSq() > 100) this.alignUp(t2.set(0, 1, 0), 1.2 * dt);
      this.support = 0;
      return 0;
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
    // Smoothed so that a rough mesh does not flicker the grip, but a crest or compression still counts.
    this.support += (clamp(lift, 0.25 * G, 5 * G) - this.support) * Math.min(1, 9 * dt);
    if (deepest < -0.1) { // bottomed out: never sink through the road
      this.position.addScaledVector(N, -deepest - 0.1);
      const into = this.velocity.dot(N);
      if (into < 0) this.velocity.addScaledVector(N, -into);
    }
    this.alignUp(N, 1 - Math.exp(-16 * dt));
    return drag / count;
  }

  private alignUp(target: THREE.Vector3, amount: number) {
    q.setFromUnitVectors(up, target);
    this.rotation.premultiply(q.slerp(IDENTITY, 1 - amount)).normalize();
    up.set(0, 1, 0).applyQuaternion(this.rotation);
  }

  /** Weight on each tyre, from where the car's mass is and how it is accelerating. Returns the total, m/s² per unit mass. */
  private weigh() {
    const { loads, accel, shape, gaps } = this, total = this.support;
    const pitch = (accel.long * this.cg.height) / shape.wheelbase, front = clamp(this.cg.front * total - pitch, 0.1 * total, 0.9 * total);
    const roll = (accel.lat * this.cg.height) / this.track;
    for (let i = 0; i < 4; i++) {
      const axle = i < 2 ? front : total - front;
      // Accelerating left presses on the right-hand wheels.
      const side = clamp(axle / 2 + ((i % 2 ? 1 : -1) * roll * axle) / Math.max(total, 1), axle * 0.06, axle * 0.94);
      loads[i] = gaps[i]! < DROOP ? side : 0;
    }
    return total;
  }

  private drive(input: Controls, surfaceDrag: number, dt: number) {
    const { specs, shape, loads, grips, slips } = this;
    const hold = this.grounded / 4;
    F.set(0, 0, 1).applyQuaternion(this.rotation);
    L.set(1, 0, 0).applyQuaternion(this.rotation);
    let vl = this.velocity.dot(F), vs = this.velocity.dot(L);
    const speed = Math.hypot(vl, vs), total = this.weigh();
    // What each tyre can give. Loading a tyre up helps less and less, so weight transfer costs grip.
    const nominal = G / 4;
    for (let i = 0; i < 4; i++) caps[i] = this.mu * grips[i]! * loads[i]! * clamp(1.06 - 0.06 * (loads[i]! / nominal), 0.7, 1.06);

    // Steering: a key press sweeps the wheel, and lock is limited to what the tyres can use at this speed.
    const target = clamp(input.steer, -1, 1);
    const returning = Math.sign(target) !== Math.sign(this.steer) || Math.abs(target) < Math.abs(this.steer);
    const rate = (returning ? 6.5 * Math.max(0.8, this.steerSpeed) : THREE.MathUtils.lerp(4.6, 2.6, clamp(speed / 60, 0, 1)) * this.steerSpeed) * dt;
    this.steer += clamp(target - this.steer, -rate, rate);
    const lock = Math.min(0.55, (shape.wheelbase * this.mu * grips[0]! * Math.max(G, total)) / Math.max(1, speed * speed) + 0.09);
    const drift = vl > 6 ? Math.atan2(vs, vl) : 0;
    this.steerAngle = clamp(this.steer * lock + clamp(drift * 0.6, -0.42, 0.42), -0.65, 0.65);

    // One pedal logic for both keys: brake becomes reverse once stopped.
    let throttle = clamp(input.throttle, 0, 1), brake = clamp(input.brake, 0, 1), reverse = 0;
    if (vl < -0.5 && throttle > 0) { brake = throttle; throttle = 0; }
    else if (vl < 0.8 && brake > 0 && throttle === 0) { reverse = brake; brake = 0; }
    this.throttle = Math.max(throttle, reverse);
    this.braking = brake > 0;
    this.gearbox(vl, throttle, dt);

    let engine = 0;
    if (throttle > 0 && this.shiftTimer <= 0) {
      const wheelSpeed = Math.max(vl, (this.launchRpm / specs.maxRpm) * this.gearTop[this.gear - 1]!);
      if (vl < this.gearTop[this.gear - 1]!) engine = (throttle * EFFICIENCY * this.powerAt(this.rpm)) / specs.mass / wheelSpeed;
    } else if (reverse > 0 && vl > -MAX_REVERSE) engine = -5 * reverse;

    // Below walking pace slip angles are meaningless, so the car just rolls where the wheels point.
    const k = THREE.MathUtils.smoothstep(speed, 2.5, 6.5);
    const way = Math.sign(vl) || 1, cos = Math.cos(this.steerAngle), sin = Math.sin(this.steerAngle);
    const drivenLoad = [0, 1, 2, 3].reduce((s, i) => s + (this.driven[i]! ? caps[i]! : 0), 0) || 1;
    let push = 0, side = 0, turn = 0, stopping = 0, spin = 0;
    for (let i = 0; i < 4; i++) {
      const cap = caps[i]!, steered = i < 2;
      if (cap <= 0) { slips[i] = this.angles[i] = 0; continue; }
      const x = shape.contacts[i]!.x, z = shape.contacts[i]!.z - this.cg.z;
      const along = vl - this.yawRate * x, across = vs + this.yawRate * z;
      const wl = steered ? along * cos + across * sin : along, ws = steered ? across * cos - along * sin : across;
      const alpha = Math.atan2(ws, Math.max(0.5, Math.abs(wl)));
      const wanted = curve(alpha) * (steered ? 1 : REAR_BIAS) * k;

      // A tyre has one budget for turning, driving and braking. Turning is served first (what traction
      // control and ABS do for a driver with only on/off keys), but flooring it still loosens the car.
      const spare = Math.sqrt(1 - (0.93 * Math.min(1, Math.abs(wanted))) ** 2);
      const demand = this.driven[i]! ? (engine * cap) / drivenLoad : 0;
      const fx = clamp(demand, -cap * spare, cap * spare);
      if (this.driven[i]! && Math.abs(demand) > cap * spare) spin = Math.max(spin, Math.min(1, (Math.abs(demand) / (cap * spare) - 1) * 0.5));
      // Brakes lean on the front axle and ease off the rear as the car slides, which keeps the tail behind.
      const bias = steered ? 1 : 0.8 - 0.6 * clamp((Math.abs(drift) - 0.06) / 0.15, 0, 1);
      let fb = brake * bias * cap * Math.sqrt(1 - (0.8 * Math.min(1, Math.abs(wanted))) ** 2);
      let lateral = Math.sqrt(1 - Math.min(0.9, (Math.abs(fx) * 0.8 + fb * (steered ? 0.78 : 0.25)) / cap) ** 2);
      if (!steered && throttle > 0) lateral *= 1 - 0.14 * spin;
      if (!steered && input.handbrake) { fb = cap * 0.55; lateral = 0.7; }
      const fy = -cap * wanted * lateral;
      const bx = steered ? fx * cos - fy * sin : fx, by = steered ? fx * sin + fy * cos : fy;
      push += bx;
      side += by;
      turn += z * by - x * bx;
      stopping += fb;
      this.angles[i] = Math.abs(alpha) * k;
      slips[i] = clamp((Math.abs(alpha) - 0.11) / 0.16, 0, 1);
    }

    const air = this.drag * vl * vl;
    let resist = stopping + (0.1 + surfaceDrag * Math.abs(vl) * 0.4) * hold + air;
    if (!throttle && !reverse) resist += (0.35 + 0.9 * (this.rpm / specs.maxRpm)) * hold; // engine braking
    const vl0 = vl;
    vl += push * dt;
    vl = Math.abs(vl) <= resist * dt && !engine ? 0 : vl - Math.sign(vl) * Math.min(Math.abs(vl), resist * dt);
    let ay = 0;
    if (hold > 0) {
      const inertia = (shape.wheelbase / 2) ** 2 * 1.2;
      let yaw = this.yawRate + (turn / inertia) * dt;
      // Stability help grows with the slide, so small angles stay lively and big ones stay catchable.
      // It only resists rotation that makes the slide worse, never the part that straightens the car.
      const worse = yaw * drift < 0;
      const calm = input.handbrake ? 1.1 : 1 + (!worse ? 0 : brake ? 11 : 6) * clamp((Math.abs(drift) - 0.1) / 0.25, 0, 1);
      yaw -= yaw * calm * hold * dt;
      const rollYaw = (vl * Math.tan(this.steerAngle)) / shape.wheelbase, settle = 1 - Math.exp(-14 * dt);
      const rolling = vs + (-rollYaw * this.cg.z - vs) * settle;
      const next = THREE.MathUtils.lerp(rolling, vs + side * dt, k);
      this.yawRate = THREE.MathUtils.lerp(this.yawRate + (rollYaw - this.yawRate) * settle, yaw, k);
      ay = ((next - vs) / dt) * k;
      vs = next;
      if (speed < 0.3 && !engine && !input.steer) vs = 0;
    }
    let slide = Math.max(slips[2]!, slips[3]!, slips[0]! * 0.8, slips[1]! * 0.8) * k;
    if (input.handbrake && speed > 5) slide = Math.max(slide, 0.5);
    if (vl * way > 1) slide = Math.max(slide, spin * 0.7);
    if (engine > 0) for (let i = 0; i < 4; i++) if (this.driven[i]!) slips[i] = Math.max(slips[i]!, spin);
    if (input.handbrake && speed > 3) slips[2] = slips[3] = 1;
    this.wheelspin += (spin - this.wheelspin) * Math.min(1, 12 * dt);
    this.sliding += ((hold > 0 ? slide : 0) - this.sliding) * Math.min(1, 14 * dt);

    // The body leans on its springs: it lags, overshoots a touch and settles. Tyre loads follow it.
    const spring = (key: 'long' | 'lat', want: number) => {
      const { accel, rates } = this;
      rates[key] += ((want - accel[key]) * 150 - rates[key] * 17) * dt;
      accel[key] = clamp(accel[key] + rates[key] * dt, -45, 45);
    };
    spring('long', clamp((vl - vl0) / dt, -45, 45));
    spring('lat', clamp(ay, -45, 45));

    this.velocity.addScaledVector(F, vl - this.velocity.dot(F));
    this.velocity.addScaledVector(L, vs - this.velocity.dot(L));
    this.yawRate = clamp(this.yawRate, -4, 4);
    this.rotation.premultiply(q.setFromAxisAngle(up, this.yawRate * dt)).normalize();
    // Yaw turns the car about its centre of gravity, not about the middle of the wheelbase.
    if (hold > 0) this.position.addScaledVector(L, -this.yawRate * this.cg.z * dt * k);
  }

  private powerAt(rpm: number) {
    const { power, maxRpm, powerCurve } = this.specs;
    if (powerCurve) {
      const i = powerCurve.findIndex((p) => p[0] >= rpm);
      if (i < 0) return power * powerCurve.at(-1)![1];
      if (i === 0) return power * powerCurve[0]![1];
      const [r0, w0] = powerCurve[i - 1]!, [r1, w1] = powerCurve[i]!;
      return power * (w0 + ((w1 - w0) * (rpm - r0)) / Math.max(1, r1 - r0));
    }
    const x = rpm / maxRpm / 0.88; // peak power at 88% of the limiter
    return power * clamp(1.45 * x - 0.45 * x ** 4, 0, 1.0);
  }

  private gearbox(vl: number, throttle: number, dt: number) {
    this.shiftTimer -= dt;
    const v = Math.abs(vl), top = this.gearTop, max = this.specs.maxRpm;
    if (vl < -0.5) this.gear = -1;
    else if (this.gear < 1) this.gear = 1;
    else if (this.shiftTimer <= 0) {
      if (this.gear < top.length && v > top[this.gear - 1]! * 0.97) { this.gear++; this.shiftTimer = this.specs.race ? 0.05 : 0.13; }
      else if (this.gear > 1 && v < top[this.gear - 2]! * 0.8) { this.gear--; this.shiftTimer = 0.06; }
    }
    const idle = Math.min(1100, max * 0.15);
    let want = Math.max(idle, (v / top[Math.max(0, this.gear - 1)]!) * max);
    if (throttle > 0) want = Math.max(want, this.launchRpm * throttle) + this.wheelspin * max * 0.12;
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
export function collideCars(own: CarPhysics, other: { position: THREE.Vector3; rotation: THREE.Quaternion; velocity: THREE.Vector3; shape: CarShape; mass: number }) {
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
    own.shove(push, (reach - d) * 0.5, a, 0.1, (mine * own.specs.mass + theirs * other.mass) / (own.specs.mass + other.mass));
  }
}
