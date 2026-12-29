import * as THREE from 'three';
import type { CarShape } from '../ac/car.ts';
import { handlingOf } from '../ac/class.ts';
import type { Collider, GroundHit, Surface } from '../ac/collider.ts';
import type { CarSpecs } from '../ac/pack.ts';
import type { Setup } from '../../shared/setup.ts';
import { STILL, type Air } from './air.ts';
import { hitWalls } from './collision.ts';
import { chassisOf, slideOf } from './slide.ts';

export { collideCars } from './collision.ts';

/** Pedals 0 to 1, steering -1 to 1 with left positive. A handbrake lever that knows how far it is up gives that, 0 to 1. `device` is left out for keys, which need smoothing that a stick or wheel does not. */
export interface Controls { throttle: number; brake: number; steer: number; handbrake: boolean | number; device?: 'stick' | 'wheel' }

export const STEP = 1 / 120;
const G = 9.81;
/** Wheel rays start this far above the car's floor so kerbs and compressions are never missed. */
const RAY_UP = 0.9;
const DROOP = 0.14;
const SPRING = 190, DAMPER = 20;
/** Share of its load a wheel gains per metre it is pushed up out of line with the others. */
const TWIST = 10;
const EFFICIENCY = 0.88;
/** Slightly stronger rear tyres: the car pushes wide before it spins. */
const REAR_BIAS = 1.08;
/** What a locked tyre has left of its grip while it slides. */
const LOCKED = 0.7;
/** The same on a loose road, where the tail has to come round with less grip at the front to turn it. */
const LOOSE_LOCKED = 0.5;
/**
 * Share of its sideways grip a wheel loses when it spins at full throttle, so that front-wheel drive pushes wide and
 * rear-wheel drive steps out: easily at first, then less and less the further out it is, which is what makes it
 * easy to catch. Keys only know full throttle, so there the tail keeps more of its grip. On loose ground every rear axle
 * is like that of all-wheel drive: slides there have their own rules.
 */
const SPIN = { front: 0.24, all: 0.14, keys: 0.2, pedal: 0.3, caught: 0.1 };
/** How much of the countersteering a driver on keys gets is left with a racing wheel, where it would fight their hands. */
const WHEEL_HELP = 0.25;
/** Of a spinning tyre's grip, the most that pushes a car on in a slide, for one that slides as well as any. */
const BURN = 0.8;
/** Front axle's part of the drive with all-wheel drive, and how firmly the differentials keep to it instead of following the grip. */
const FRONT_DRIVE = 0.4, FIRM = 0.5;
const caps = [0, 0, 0, 0];
const MAX_REVERSE = 12;

/** Beyond this wings press no harder, m/s²: no tyre here is made to carry more. */
const MAX_PRESS = 35;

const clamp = THREE.MathUtils.clamp;
/** Share of a tyre's grip it gives at a slip angle, 1 being the angle it holds best at. Falls off gently beyond. */
const curve = (slip: number, falloff?: number) => {
  const past = Math.abs(slip) - 1;
  if (falloff === undefined || past <= 0) return Math.sin(1.4 * Math.atan(2.0845 * slip));
  return Math.sign(slip) * (falloff + (1 - falloff) * Math.exp(-0.6 * past * past));
};
/** What downforce adds to gravity at a speed. */
const press = (downforce: number, v2: number) => Math.min(MAX_PRESS, downforce * v2);
export const isLoose = (s: Surface) => s.kind === 'sand' || s.kind === 'grass';
/** A road of gravel, dirt or grass that is there to be driven on. Run-off beside a track is not one: it only has to slow cars down. */
export const looseRoad = (s: Surface) => isLoose(s) && (s.valid ?? s.drag < 0.2);
/**
 * Share of its grip on tarmac that a tyre with friction `mu` keeps on a surface. Many mods call their gravel nearly as
 * grippy as tarmac, so on loose roads what the mod says only shades it, and slicks find next to nothing to bite on.
 * Beside the track it counts as it is, up to what grass can give.
 */
export function gripOn(s: Surface, mu: number) {
  if (!isLoose(s)) return s.grip;
  if (!looseRoad(s)) return Math.min(s.grip, 0.6);
  return ((0.52 + 0.35 * (s.grip - 0.8)) * Math.min(mu, 1.25 + 0.25 * (mu - 1.25))) / mu;
}
/** On loose ground tyres dig in and hold best at this many times the slip angle, with no edge to fall off. */
const LOOSE_PEAK = 1.75;
const later = (loose: number) => 1 + (LOOSE_PEAK - 1) * loose;
/** Locked or nearly locked wheels skate over loose stones: brakes get this share of what the tyres could do. */
const LOOSE_BRAKES = 0.9;
/** Loading a tyre up helps less and less. `load` is 1 for a quarter of the car's weight. */
const give = (load: number, loadGrip?: number) => (loadGrip === undefined ? clamp(1.06 - 0.06 * load, 0.7, 1.06) : clamp(Math.max(load, 0.05) ** (loadGrip - 1), 0.6, 1.2));
/** The most a car can pull at a speed on a flat road, m/s², whichever way it does so. `share` is what the ground leaves of its grip. */
export const holdAt = (car: { grip: number; downforce: number; loadGrip?: number }, v: number, share = 1) => { const total = G + press(car.downforce, v * v); return car.grip * share * give(total / G, car.loadGrip) * total; };

const ROAD: Surface = { kind: 'road', grip: 1, drag: 0 };
const o = new THREE.Vector3(), down = new THREE.Vector3(), N = new THREE.Vector3(), F = new THREE.Vector3(), L = new THREE.Vector3();
const up = new THREE.Vector3(), t1 = new THREE.Vector3(), t2 = new THREE.Vector3(), q = new THREE.Quaternion();
const hit: GroundHit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: ROAD };

/**
 * Car model tuned for keyboards.
 *
 * Each tyre has its own load, slip angle and grip budget. Weight moves forward under braking,
 * back under power and outward in corners, so lifting off tightens the line and flooring it out of
 * a slow corner loosens a rear-driven car. Slip curves have a wide, forgiving peak. Height, pitch and roll follow four wheel rays rather than a full rigid body, which
 * keeps the car planted on the uneven meshes that real mods contain. Mass, power curve, gearing,
 * tyre grip, balance and wheelbase come from the mod where it has them; the rest of a car's character
 * comes from its class.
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
  /** 0..1, how fast the bodywork is sliding along a wall or another car. Fades out when contact ends. */
  scrape = 0;
  /** Seconds left during which other cars pass through, for a car that was just put back on the track. */
  untouchable = 0;
  /** longitudinal and lateral acceleration, for body lean */
  readonly accel = { long: 0, lat: 0 };
  readonly gaps = [0, 0, 0, 0];
  /** Per wheel: weight carried, surface grip, and how far past its peak the tyre is (0..1). */
  readonly loads = [0, 0, 0, 0];
  readonly grips = [1, 1, 1, 1];
  /** Per wheel: 0..1, how much of a loose road it is on. */
  private loose = [0, 0, 0, 0];
  readonly slips = [0, 0, 0, 0];
  /** Per wheel: slip angle in radians, 0 when crawling, and what it stands on (null in the air). */
  readonly angles = [0, 0, 0, 0];
  readonly under: (Surface | null)[] = [ROAD, ROAD, ROAD, ROAD];
  /** 0..1 power beyond what the driven tyres can take */
  wheelspin = 0;
  /** What the cars around do to the air, set from outside. */
  air: Readonly<Air> = STILL;
  /** 0..1, how far a turbo has spun up; 1 for engines without one. */
  boost = 1;
  readonly shape: CarShape;
  readonly specs: CarSpecs;
  readonly collider: Collider;
  private shiftTimer = 0;
  private gearTop: number[];
  private contacts = [0, 1, 2, 3].map(() => new THREE.Vector3());
  private drag: number;
  private mu: number;
  private rear: number;
  private downforce: number;
  private race: boolean;
  private brakes: number; private brakeFront: number;
  private coast: number; private shift: number; private lag: number;
  private aeroFront?: number; private rollFront?: number; private loadGrip?: number; private falloff?: number;
  /** How the body follows on its springs: stiffness and damping, per kg. */
  private stiff = 150; private damp = 17;
  /** How much the driver's help does while the car behaves, 1 being all of it. */
  private readonly helped: number;
  /** Slip angle at which the tyres hold best, radians. Everything about sliding is measured by it. */
  readonly peak: number;
  /** Yaw inertia per kg, m². */
  readonly inertia: number;
  private track: number;
  /** z is relative to the middle of the wheelbase */
  readonly cg: { front: number; height: number; z: number };
  private driven: boolean[];
  private driveFront: number;
  private launchRpm: number;
  /** What the ground pushes back with, smoothed; drops over crests and rises in dips. */
  private support = G;
  /** Per wheel: share of its load it gains, or loses, by standing higher or lower than the others. Smoothed. */
  private squeezed = [0, 0, 0, 0];
  private rates = { long: 0, lat: 0 };
  /** 0..1, how far the handbrake is up; lags a little so that the help below comes back without a jolt. */
  private pulled = 0;
  /** 0..1, how much the driver is holding a slide on purpose: loose road, throttle and steering together. */
  private held = 0;
  /** 0..1, how well this car keeps a slide going on the throttle. 0 for all that drive as they always did. */
  readonly slide: number;
  /** How fast the car gains speed whichever way it points, m/s², smoothed. */
  private gain = 0;
  /** Radians the front wheels turn beyond what every car has. */
  private far = 0;
  /** The next step takes the ground as it finds it instead of easing over to it. */
  private fresh = true;

  constructor(shape: CarShape, specs: CarSpecs, collider: Collider, setup?: Setup | null, helped = 1) {
    const chassis = setup ? chassisOf(specs, setup) : null;
    if (setup?.power) specs = { ...specs, power: specs.power * setup.power };
    this.shape = shape; this.specs = specs; this.collider = collider;
    const { gears: n, topSpeed, maxRpm } = specs, { grip, downforce, race, peak, yaw, cg, brakes, brakeFront, coast, shift, lag, aeroFront, rollFront, loadGrip, falloff, spring } = handlingOf(specs, shape.wheelbase);
    this.aeroFront = aeroFront; this.loadGrip = loadGrip;
    if (spring) { this.stiff = spring[0] ** 2; this.damp = 2 * spring[0] * spring[1]; }
    this.mu = grip; this.downforce = downforce; this.race = race; this.peak = peak; this.inertia = yaw;
    this.brakes = brakes; this.brakeFront = brakeFront; this.coast = coast; this.shift = shift; this.lag = lag;
    // Weaker rear tyres than the front ones would spin a car on keys, so a mod can only ask for stronger ones.
    this.rear = REAR_BIAS * clamp(specs.rearGrip ?? 1, 1, 1.06);
    this.slide = setup && chassis ? slideOf({ ...specs, power: specs.power / chassis.power }, grip, chassis) : 0;
    // A car that holds its slides has let the tail go already: there the help is what makes it catchable.
    this.helped = THREE.MathUtils.lerp(helped, 1, Math.min(1, this.slide * 2));
    // Tyres that drag as hard sideways as they hold would brake a slide to a stop.
    if (falloff !== undefined) this.falloff = THREE.MathUtils.lerp(falloff, Math.min(falloff, 0.88), this.slide);
    if (chassis) {
      // Loose rear tyres are for cars that can hold the slide they start.
      this.rear *= THREE.MathUtils.lerp(1, clamp(specs.rearGrip ?? 1, 0.9, 1), this.slide) * chassis.rear;
      if (setup?.toe !== undefined) this.rear *= 1 + 0.06 * (chassis.toe - 0.1);
      this.far = this.slide * clamp((chassis.lock * Math.PI) / 180 - 0.65, 0, 0.4);
    }
    this.track = clamp(Math.abs(shape.contacts[0]!.x - shape.contacts[1]!.x), 1.1, 2.2);
    const front = specs.frontWeight ?? (specs.drive === 'FWD' ? 0.6 : specs.drive === 'AWD' ? 0.54 : 0.48);
    this.cg = { front, height: specs.cgHeight ?? cg ?? clamp(shape.height * 0.4, 0.35, 0.7), z: shape.wheelbase * (front - 0.5) };
    // Set up for sliding, a car gets a softer bar at the front, or it would straighten up by itself.
    if (rollFront !== undefined) this.rollFront = THREE.MathUtils.lerp(rollFront, Math.min(rollFront, front - 0.1), this.slide);
    this.driven = [0, 1, 2, 3].map((i) => (i < 2 ? specs.drive !== 'RWD' : specs.drive !== 'FWD'));
    this.driveFront = specs.drive === 'FWD' ? 1 : specs.drive === 'RWD' ? 0 : clamp(specs.driveFront ?? FRONT_DRIVE, 0.2, 0.6);
    this.launchRpm = maxRpm * 0.5;
    const first = Math.min(0.5, 17 / topSpeed);
    const geared = specs.ratios?.map((r) => ((maxRpm / 60) * 2 * Math.PI * shape.radius[specs.drive === 'FWD' ? 0 : 1]) / r);
    // Use the mod's own gearing unless it contradicts the top speed it claims.
    this.gearTop = geared && geared.at(-1)! > topSpeed * 0.9 && geared.at(-1)! < topSpeed * 2.2 ? geared
      : Array.from({ length: n }, (_, i) => topSpeed * 1.04 * (n === 1 ? 1 : first ** (1 - i / (n - 1))));
    const best = Math.max(...this.gearTop.filter((v) => v >= topSpeed).map((v) => this.powerAt((topSpeed / v) * maxRpm)), specs.power * 0.5);
    this.drag = Math.max(1e-5, ((EFFICIENCY * best) / specs.mass / topSpeed - 0.1) / topSpeed ** 2);
  }

  /** Grip, downforce and brakes, for whoever needs to know how fast a corner can be taken. */
  get ability() { return { grip: this.mu, downforce: this.downforce, loadGrip: this.loadGrip, topSpeed: this.specs.topSpeed, brakes: this.brakes }; }
  /** Speed along the car's nose, m/s. */
  get forwardSpeed() { return this.velocity.dot(t1.set(0, 0, 1).applyQuaternion(this.rotation)); }
  get heading() { t1.set(0, 0, 1).applyQuaternion(this.rotation); return Math.atan2(t1.x, t1.z); }

  place(position: THREE.Vector3, heading: number) {
    this.position.copy(position);
    this.rotation.setFromAxisAngle(t1.set(0, 1, 0), heading);
    this.velocity.set(0, 0, 0);
    this.yawRate = this.steer = this.steerAngle = this.sliding = this.pulled = this.held = this.gain = 0;
    this.fresh = true;
    this.squeezed.fill(0);
    this.gear = 1;
    this.boost = this.specs.engine?.aspiration === 'turbo' ? 0 : 1;
    this.support = G;
    this.scrape = 0;
    this.wheelspin = this.accel.long = this.accel.lat = this.rates.long = this.rates.lat = 0;
    this.sync();
  }
  private sync() { this.previousPosition.copy(this.position); this.previousRotation.copy(this.rotation); }

  step(input: Controls, dt = STEP) {
    this.sync();
    this.scrape = this.scrape < 0.01 ? 0 : this.scrape * Math.exp(-9 * dt);
    this.untouchable = Math.max(0, this.untouchable - dt);
    up.set(0, 1, 0).applyQuaternion(this.rotation);
    this.drive(input, this.suspension(dt), dt);
    const limit = 150;
    if (this.velocity.lengthSq() > limit * limit) this.velocity.setLength(limit);
    this.position.addScaledVector(this.velocity, dt);
    hitWalls(this);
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
        // Tyres pick up and lose the loose stuff over a few metres, not at a line across the road.
        const grip = gripOn(hit.surface, this.mu), loose = looseRoad(hit.surface) ? 1 : 0, ease = this.fresh || (!loose && this.loose[i]! < 0.01) ? 1 : 1 - Math.exp(-14 * dt);
        this.grips[i]! += (grip - this.grips[i]!) * ease;
        this.loose[i]! += (loose - this.loose[i]!) * ease;
        this.under[i] = hit.surface;
        drag += hit.surface.drag;
        if (hit.surface.grip < worst.grip || (worst.kind === 'road' && hit.surface.kind !== 'road')) worst = hit.surface;
        deepest = Math.min(deepest, gaps[i]!);
      } else { gaps[i] = DROOP; this.under[i] = null; }
    }
    this.grounded = count;
    if (count) this.fresh = false;
    this.surface = worst;
    this.velocity.y -= G * dt;
    const wings = press(this.downforce * (1 - 0.35 * this.air.dirty), this.velocity.lengthSq());
    this.velocity.addScaledVector(up, -wings * dt);
    if (!count) {
      // In the air: the nose follows the flight path most of the way, and the car stops leaning to a side.
      F.set(0, 0, 1).applyQuaternion(this.rotation).setY(0).normalize();
      const ahead = this.velocity.dot(F);
      if (this.velocity.lengthSq() > 100) this.alignUp(t2.set(0, 1, 0).addScaledVector(F, -clamp((0.6 * this.velocity.y) / Math.max(10, Math.abs(ahead)), -0.25, 0.25) * Math.sign(ahead)).normalize(), 1.6 * dt);
      this.squeezed.fill(0);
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
    // Cars with big wings have the springs to carry them: they sink a little, but not onto the road.
    for (let i = 0; i < 4; i++) if (gaps[i]! < DROOP) lift += Math.max(0, G + 0.8 * wings - SPRING * gaps[i]! - DAMPER * vn) / 4;
    this.velocity.addScaledVector(N, Math.min(lift, 200) * dt);
    // Smoothed so that a rough mesh does not flicker the grip, but a crest or compression still counts. Tyres hit by
    // a landing do not grip many times better: there is a most they get out of it, and it takes them a moment.
    this.support += (clamp(lift, 0.25 * G, 1.6 * (G + wings)) - this.support) * Math.min(1, (this.support < 0.5 * G ? 5 : 9) * dt);
    // A wheel on a kerb is pressed on harder, and so is the one across from it. What tilts the whole car does not count.
    const twist = count === 4 ? (gaps[0]! + gaps[3]! - gaps[1]! - gaps[2]!) / 4 : 0;
    for (let i = 0; i < 4; i++) this.squeezed[i]! += (clamp((i % 3 ? 1 : -1) * twist * TWIST, -0.25, 0.25) - this.squeezed[i]!) * Math.min(1, 10 * dt);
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
    const pitch = (accel.long * this.cg.height) / shape.wheelbase, wings = this.aeroFront === undefined || !total ? 0 : (this.aeroFront - this.cg.front) * press(this.downforce, this.velocity.lengthSq());
    const front = clamp(this.cg.front * total + wings - pitch, 0.1 * total, 0.9 * total);
    const roll = (accel.lat * this.cg.height) / this.track;
    for (let i = 0; i < 4; i++) {
      const axle = i < 2 ? front : total - front;
      // Accelerating left presses on the right-hand wheels.
      const side = clamp(axle / 2 + (i % 2 ? 1 : -1) * roll * (this.rollFront === undefined ? axle / Math.max(total, 1) : i < 2 ? this.rollFront : 1 - this.rollFront), axle * 0.06, axle * 0.94);
      loads[i] = gaps[i]! < DROOP ? side * (1 + this.squeezed[i]!) : 0;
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
    // What each tyre can give. Weight transfer costs grip, as the loaded side gains less than the other loses.
    const nominal = G / 4;
    for (let i = 0; i < 4; i++) caps[i] = this.mu * grips[i]! * loads[i]! * give(loads[i]! / nominal, this.loadGrip);
    // Behind another car the front wing loses more than the rear: a race car pushes wide.
    if (this.race && this.air.dirty) for (let i = 0; i < 2; i++) caps[i]! *= 1 - 0.1 * this.air.dirty;

    // Steering: a key press sweeps the wheel, and lock is limited to what the tyres can use at this speed.
    const target = clamp(input.steer, -1, 1);
    const returning = Math.sign(target) !== Math.sign(this.steer) || Math.abs(target) < Math.abs(this.steer);
    const byHand = input.device === 'wheel' ? 30 : input.device === 'stick' ? 9 * this.steerSpeed : 0;
    const rate = (byHand || (returning ? 6.5 * Math.max(0.8, this.steerSpeed) : THREE.MathUtils.lerp(4.6, 2.6, clamp(speed / 60, 0, 1)) * this.steerSpeed)) * dt;
    this.steer += clamp(target - this.steer, -rate, rate);
    const rough = (this.loose[0]! + this.loose[1]! + this.loose[2]! + this.loose[3]!) / 4, peak = this.peak * later(rough);
    const lock = Math.min(0.55, (shape.wheelbase * this.mu * ((grips[0]! + grips[1]!) / 2) * Math.max(G, total)) / Math.max(1, speed * speed) + 0.65 * peak);
    const drift = vl > 6 ? Math.atan2(vs, vl) : 0, slid = Math.abs(drift) / peak;
    // The car steers into a slide by itself, more so on loose ground, except into one the driver asks for with handbrake and steering together.
    const pull = clamp(Number(input.handbrake), 0, 1);
    this.pulled += (pull - this.pulled) * Math.min(1, 12 * dt);
    // Where the car's own nature is known, what keeps it from turning by itself steps back in a corner the driver holds.
    // It is all there for short taps, which would set a car weaving, on loose ground, and well before a slide is lost.
    const corners = THREE.MathUtils.smoothstep(this.steer * Math.sign(this.yawRate), 0.4, 0.95) * (1 - rough);
    const waits = 1 - (1 - this.helped) * corners * (1 - THREE.MathUtils.smoothstep(slid, 0.45, 1.1));
    const help = 1 - this.pulled * clamp(-Math.sign(drift) * this.steer, 0, 1);
    // Throttle and steering into the slide hold it. Keys are tapped, so easing the steering ends that later than lifting does.
    const power = input.brake > 0 ? 0 : clamp(input.throttle, 0, 1), against = Math.sign(drift) * target, onWheel = input.device === 'wheel';
    let into = Math.abs(drift) < 0.05 ? Math.abs(target) : -against;
    // With a wheel the driver catches the slide by hand, so steering against it holds it too, up to about where the car is going.
    if (onWheel && Math.abs(drift) > 0.1) into = Math.max(into, THREE.MathUtils.smoothstep(Math.abs(drift), 0.1, 0.2) * (1 - THREE.MathUtils.smoothstep(this.steerAngle * Math.sign(drift) - Math.abs(drift), 0, 0.12)));
    // Driven front wheels pull the car straight, so there it takes the handbrake and does not last.
    // On tarmac only a car made for it holds one, and only once it is well out: a quick corner is no slide.
    const out = this.slide * THREE.MathUtils.smoothstep(slid, 1.1 - 0.4 * this.slide, 1.8 - 0.4 * this.slide);
    const asks = Math.max(rough, out && Math.min(1, out * 1.6)) * power * clamp(into * 1.5, 0, 1) * (specs.drive === 'FWD' ? 0.4 : 1);
    this.held += (asks - this.held) * Math.min(1, (asks > this.held ? 8 : !power ? 10 : THREE.MathUtils.lerp(1.2, 4, this.slide * (1 - rough))) * dt);
    // Past 25 degrees the help comes back bit by bit, which is what keeps a held slide from becoming a spin.
    const free = this.held * (1 - THREE.MathUtils.smoothstep(Math.abs(drift), 0.42 + 0.6 * this.far, 0.7 + 0.6 * this.far));
    // Once a handbrake turn has the car going backwards, held lock would stop it short of facing the other way: unwind it.
    const unwind = 1 - this.pulled * THREE.MathUtils.smoothstep(-vl, 0, 3) * clamp(this.yawRate * this.steer * 3, 0, 1);
    // What the help no longer does a wheel has the lock for: enough to point the tyres where the car is going, and a bit.
    const reach = onWheel ? clamp(Math.sign(drift) * this.steer, 0, 1) * Math.min(0.42, Math.abs(drift)) * Math.sign(drift) : 0;
    this.steerAngle = clamp(this.steer * lock * unwind + reach + (onWheel ? WHEEL_HELP : 1) * clamp(drift * (0.6 + 0.6 * this.pulled + 0.35 * rough * (1 - this.held)) * (1 - 0.4 * this.slide * this.held * (1 - rough)), -0.42 - this.far, 0.42 + this.far) * help, -0.65 - this.far, 0.65 + this.far);

    // One pedal logic for both keys: brake becomes reverse once stopped.
    let throttle = clamp(input.throttle, 0, 1), brake = clamp(input.brake, 0, 1), reverse = 0;
    if (vl < -0.5 && throttle > 0) { brake = throttle; throttle = 0; }
    else if (vl < 0.8 && brake > 0 && throttle === 0) { reverse = brake; brake = 0; }
    this.throttle = Math.max(throttle, reverse);
    this.braking = brake > 0;
    this.gearbox(vl, throttle, dt);

    if (specs.engine?.aspiration === 'turbo') {
      // The turbo needs revs and an open throttle, and a moment: a big one longer than a small one.
      const { spool } = specs, want = throttle * (spool ? Math.min(1, (this.rpm / spool[0]) ** spool[1]) : THREE.MathUtils.smoothstep(this.rpm / specs.maxRpm, 0.25, 0.6));
      this.boost += (want - this.boost) * Math.min(1, (want > this.boost ? (spool ? clamp(spool[2], this.race ? 2 : 1, 6) : 0.84 / this.lag) : 5) * dt);
    }
    // The handbrake lets go of the driven rear wheels, bit by bit on a lever. The front ones keep their share.
    const connected = specs.drive === 'RWD' ? 1 - pull : 1, rolls = 1 - pull;
    const drivenLoad = [0, 1, 2, 3].reduce((s, i) => s + (this.driven[i]! ? caps[i]! : 0), 0) || 1;
    let engine = 0;
    if (throttle > 0 && this.shiftTimer <= 0 && connected) {
      const wheelSpeed = Math.max(vl, (this.launchRpm / specs.maxRpm) * this.gearTop[this.gear - 1]!);
      // While the clutch slips a light pedal revs the engine less, which must not cost power on top of the pedal itself.
      const rpm = Math.max(this.rpm, this.launchRpm * Math.min(1, this.rpm / (this.launchRpm * throttle)));
      const full = vl < this.gearTop[this.gear - 1]! ? (EFFICIENCY * this.powerAt(rpm) * (1 - this.lag + this.lag * this.boost)) / specs.mass / wheelSpeed : 0;
      // The pedal shares out what the tyres can take; power beyond that waits for the last bit of travel.
      engine = throttle * Math.min(full, drivenLoad) + Math.max(0, full - drivenLoad) * clamp(throttle * 5 - 4, 0, 1);
      engine *= connected;
    } else if (reverse > 0 && connected && vl > -MAX_REVERSE) engine = -5 * reverse * connected;

    // Below walking pace slip angles are meaningless, so the car just rolls where the wheels point.
    // A locked axle does not roll, so a handbrake turn slides on until it has all but stopped.
    const k = THREE.MathUtils.smoothstep(speed, THREE.MathUtils.lerp(2.5, 1, pull), THREE.MathUtils.lerp(6.5, 3, pull));
    const way = Math.sign(vl) || 1, cos = Math.cos(this.steerAngle), sin = Math.sin(this.steerAngle);
    // With one side on loose ground the wheels that grip would pull the car round, and keys are too coarse to hold it.
    const even = 1 - 0.35 * Math.abs(this.loose[0]! + this.loose[2]! - this.loose[1]! - this.loose[3]!);
    // Brakes are as strong as the car's class makes them, shared out between the axles in a fixed way.
    const frontCap = caps[0]! + caps[1]!, rearCap = caps[2]! + caps[3]!, stop = brake * this.brakes * (frontCap + rearCap);
    // Off the throttle the engine holds the driven wheels back, more so in a low gear.
    const holding = Math.max(0, 1 - this.throttle * 5) * connected * this.coast * (0.3 + 0.7 * (this.rpm / specs.maxRpm)) * Math.min(2, Math.sqrt(this.gearTop.at(-1)! / this.gearTop[Math.max(0, this.gear - 1)]!));
    const loosens = THREE.MathUtils.smoothstep(throttle, 0.3, 1), tail = specs.drive === 'RWD' ? SPIN[input.device ? 'pedal' : 'keys'] - SPIN.caught * THREE.MathUtils.smoothstep(slid, 0.6, 1.6) : SPIN.all;
    // Differentials lock up on loose ground, and the handbrake leaves the front wheels to do all the work.
    const firm = specs.drive === 'AWD' ? FIRM * (1 - rough) * rolls : 0;
    // Rear tyres that spin in a slide push the car on more than they hold it back sideways, or no slide would keep its speed.
    // Less so while the car gains speed, so that a slide keeps its pace instead of becoming a way to accelerate.
    const burn = BURN * out * throttle * rolls * (1 - 0.6 * THREE.MathUtils.smoothstep(this.gain, 0, 2));
    let push = 0, side = 0, turn = 0, stopping = 0, spin = 0;
    for (let i = 0; i < 4; i++) {
      const cap = caps[i]!, steered = i < 2;
      if (cap <= 0) { slips[i] = this.angles[i] = 0; continue; }
      const x = shape.contacts[i]!.x, z = shape.contacts[i]!.z - this.cg.z;
      const along = vl - this.yawRate * x, across = vs + this.yawRate * z;
      const wl = steered ? along * cos + across * sin : along, ws = steered ? across * cos - along * sin : across;
      const alpha = Math.atan2(ws, Math.max(0.5, Math.abs(wl)));
      this.angles[i] = Math.abs(alpha) * k;
      // With the lever part of the way up the rear tyres do some of both: roll and drag.
      const part = steered ? 1 : rolls;
      if (part < 1) {
        // A locked tyre no longer steers or rolls: it drags against the way it moves over the ground, and holds best at rest.
        const over = Math.max(Math.hypot(along, across), 0.01), drag = cap * THREE.MathUtils.lerp(1, THREE.MathUtils.lerp(LOCKED, LOOSE_LOCKED, this.loose[i]!), k);
        const bx = (-drag * along / over) * k, by = (-drag * across / over) * k;
        side += by * pull;
        turn += (z * by - x * bx) * pull;
        stopping += drag * THREE.MathUtils.lerp(1, Math.abs(along) / over, k) * pull;
        slips[i] = speed > 1 ? pull : 0;
        if (!part) continue;
      }
      const own = this.peak * later(this.loose[i]!), axle = steered ? this.driveFront : 1 - this.driveFront;
      const wanted = curve(alpha / own, this.falloff) * (steered ? 1 : this.rear) * k;

      // A tyre has one budget for turning, driving and braking. Turning is served first (what traction
      // control and ABS do for a driver with only on/off keys), but flooring it still loosens the car.
      const spare = Math.max(Math.sqrt(1 - (0.93 * Math.min(1, Math.abs(wanted))) ** 2), steered ? 0 : burn);
      const split = THREE.MathUtils.lerp(cap / drivenLoad, (axle * cap) / (steered ? frontCap : rearCap), firm);
      const demand = this.driven[i]! ? engine * split : 0;
      const fx = clamp(demand, -cap * spare, cap * spare);
      let lost = 0;
      if (this.driven[i]! && Math.abs(demand) > cap * spare) lost = Math.min(1, (Math.abs(demand) / (cap * spare) - 1) * 0.5);
      spin = Math.max(spin, lost);
      // Brakes lean on the front axle and ease off the rear as the car slides, which keeps the tail behind.
      const bias = steered ? 1 : 0.8 - 0.6 * clamp((slid - 0.43) / 1.08, 0, 1);
      // ABS: no wheel is asked for more than it can hold.
      const share = steered ? this.brakeFront / frontCap : (1 - this.brakeFront) / rearCap;
      const fb = Math.min(stop * share, bias) * cap * (1 - (1 - LOOSE_BRAKES) * this.loose[i]!) * Math.sqrt(1 - (0.8 * Math.min(1, Math.abs(wanted))) ** 2);
      // Too weak to lock a wheel, whatever the engine: lifting tightens the line but never spins the car.
      const fe = this.driven[i]! ? Math.min(holding / drivenLoad, 0.25) * cap : 0;
      let lateral = Math.sqrt(1 - Math.min(0.9, (Math.abs(fx) * 0.8 + fb * (steered ? 0.78 : 0.25) + fe * 0.8) / cap) ** 2);
      if (this.driven[i]!) lateral *= 1 - (steered ? SPIN.front * this.driveFront * (1 - this.loose[i]!) : THREE.MathUtils.lerp(tail, SPIN.all, this.loose[i]!)) * loosens * lost;
      const fy = -cap * wanted * lateral;
      const bx = steered ? fx * cos - fy * sin : fx, by = steered ? fx * sin + fy * cos : fy;
      push += bx * part;
      side += by * part;
      turn += (z * by - x * bx * even) * part;
      stopping += (fb + fe) * part;
      slips[i] = Math.max(part < 1 ? slips[i]! : 0, clamp((Math.abs(alpha) / own - 0.79) / 1.15, 0, 1));
    }

    const air = this.drag * vl * vl * (1 - 0.4 * this.air.tow - 0.08 * this.air.push);
    const resist = stopping + (0.1 + surfaceDrag * Math.abs(vl) * 0.4) * hold + air;
    const vl0 = vl;
    vl += push * dt;
    vl = Math.abs(vl) <= resist * dt && !engine ? 0 : vl - Math.sign(vl) * Math.min(Math.abs(vl), resist * dt);
    let ay = 0;
    if (hold > 0) {
      // On the handbrake a car with sticky tyres would be round before the key is up again, so all cars turn at much the same pace.
      // Loose ground has less to turn them with.
      const inertia = THREE.MathUtils.lerp(this.inertia, Math.max(this.inertia, 1.55 * this.mu * (total / G)) * (1 - 0.3 * rough), this.pulled);
      let yaw = this.yawRate + (turn / inertia) * dt;
      // Stability help grows with the slide, so small angles stay lively and big ones stay catchable.
      // It only resists rotation that makes the slide worse, never the part that straightens the car.
      // In a slide held on purpose the turn the car is making anyway is left alone, and only the tail swinging further out is resisted.
      const turning = (free * (side * Math.cos(drift) - push * Math.sin(drift))) / Math.max(speed, 5), extra = yaw - turning;
      const worse = extra * drift < 0;
      // Tyres alone let a car without wings weave for seconds after a turn at high speed, hence the first part.
      const calm = waits * help * (1 + 0.8 * THREE.MathUtils.smoothstep(speed, 25, 55)) + (!worse ? 0 : brake ? 11 + 10 * this.slide : 6 + 4 * rough * (1 - this.held)) * help * clamp((slid - 0.72) / 1.8, 0, 1);
      yaw -= extra * calm * hold * dt;
      const rollYaw = (vl * Math.tan(this.steerAngle)) / shape.wheelbase, settle = 1 - Math.exp(-14 * dt);
      const rolling = vs + (-rollYaw * this.cg.z - vs) * settle;
      const next = THREE.MathUtils.lerp(rolling, vs + side * dt, k);
      this.yawRate = THREE.MathUtils.lerp(this.yawRate + (rollYaw - this.yawRate) * settle, yaw, k);
      ay = ((next - vs) / dt) * k;
      vs = next;
      if (speed < 0.3 && !engine && (pull > 0.5 || !input.steer)) vs = 0;
    }
    let slide = Math.max(slips[2]!, slips[3]!, slips[0]! * 0.8, slips[1]! * 0.8) * k;
    if (pull && speed > 5) slide = Math.max(slide, 0.5 * pull);
    if (vl * way > 1) slide = Math.max(slide, spin * 0.7);
    if (engine > 0) for (let i = 0; i < 4; i++) if (this.driven[i]!) slips[i] = Math.max(slips[i]!, spin);
    this.wheelspin += (spin - this.wheelspin) * Math.min(1, 12 * dt);
    this.sliding += ((hold > 0 ? slide : 0) - this.sliding) * Math.min(1, 14 * dt);

    // The body leans on its springs: it lags, overshoots a touch and settles. Tyre loads follow it.
    const spring = (key: 'long' | 'lat', want: number) => {
      const { accel, rates } = this;
      rates[key] += ((want - accel[key]) * this.stiff - rates[key] * this.damp) * dt;
      accel[key] = clamp(accel[key] + rates[key] * dt, -45, 45);
    };
    // The air holds the whole car back, not its tyres, so that part does not take weight off the rear.
    spring('long', clamp((vl - vl0) / dt + way * air, -45, 45));
    spring('lat', clamp(ay, -45, 45));

    this.gain += ((Math.hypot(vl, vs) - speed) / dt - this.gain) * Math.min(1, 6 * dt);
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
      if (this.gear < top.length && v > top[this.gear - 1]! * 0.97) { this.gear++; this.shiftTimer = this.shift; }
      else if (this.gear > 1 && v < top[this.gear - 2]! * 0.8) { this.gear--; this.shiftTimer = 0.06; }
    }
    const idle = Math.min(1100, max * 0.15);
    let want = Math.max(idle, (v / top[Math.max(0, this.gear - 1)]!) * max);
    if (throttle > 0) want = Math.max(want, this.launchRpm * throttle) + this.wheelspin * max * 0.12;
    this.rpm += (Math.min(max, want) - this.rpm) * Math.min(1, 16 * dt);
  }

  /** Moves the car out of something that is not part of the track, takes away the speed going in and turns the nose. */
  shove(dir: THREE.Vector3, depth: number, leverZ: number, bounce: number, otherSpeed = 0) {
    this.position.addScaledVector(dir, Math.min(depth, 0.5));
    const vn = this.velocity.dot(dir) - otherSpeed;
    if (vn >= 0) return;
    this.velocity.addScaledVector(dir, -vn * (1 + bounce));
    const side = dir.dot(L.set(1, 0, 0).applyQuaternion(this.rotation));
    this.yawRate = clamp(this.yawRate + side * leverZ * Math.min(-vn, 12) * 0.12, -2.5, 2.5);
    this.impact = Math.max(this.impact, -vn);
  }
}
const IDENTITY = new THREE.Quaternion();
