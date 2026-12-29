import * as THREE from 'three';
import { BASE_RATE, MAX_MULTIPLIER, ZONE } from '../../shared/drift.ts';
import type { Spline } from '../ac/spline.ts';
import type { Track } from '../ac/track.ts';
import { GRACE, type TrackLimits } from './limits.ts';
import type { CarPhysics } from './physics.ts';
import type { LapTracker } from './tracker.ts';

/** Degrees between where the car points and where it goes: from here it is a slide, and below the second it is over. Hard cornering alone stays under. */
export const START = 12, KEEP = 9;
/** More angle than this earns no more. */
export const FULL_ANGLE = 40;
/** Share of the full rate a slide earns at the angle where it starts. */
const LEAST = 0.2;
/** m/s below which nothing counts, and from which going faster earns no more, so that fast cars have no edge over quick ones. */
const SLOW = 9, FAST = 25;
/** Seconds the car has to be straight before the points are safe. Until then the next slide can be linked. */
export const LINK = 1.2;
/** Seconds a slide has to last to count as one of a chain. A flick of the tail does not. */
const PROPER = 0.4;
/** m/s into a wall that end a slide. Brushing along it does not. */
const CRASH = 3;
/** Less than this is a twitch, not worth telling anyone about. */
const WORTH = 50;
/** Seconds without getting any further that still earn, as the nearest point of the line stands still for a moment inside a tight corner. */
const STALL = 0.25;
/** Without a line: the size of a patch of road in metres, and for how many seconds it earns after the car first gets there. */
const PATCH = 6, PATCH_TIME = 4;

/** The outside of a corner, where points count double: metres along the line, and across it with left positive. */
export interface Zone { from: number; to: number; outer: 1 | -1 }

const turnBetween = (a: number, b: number) => Math.atan2(Math.sin(b - a), Math.cos(b - a));

/** Every corner worth sliding through. Needs the edges of the road, which some lines leave out. */
export function driftZones(spline: Spline | null): Zone[] {
  if (!spline?.line.edges) return [];
  const { length, closed } = spline, n = Math.max(4, Math.round(length / 4)), gap = length / n, at = (i: number) => spline.sample(closed ? i * gap : Math.min(length, Math.max(0, i * gap))).heading;
  const bend = Array.from({ length: n }, (_, i) => turnBetween(at(i - 2.5), at(i + 2.5)) / (5 * gap));
  const way = bend.map((k) => (Math.abs(k) > 1 / 130 ? Math.sign(k) : 0));
  // From a straight, so that no corner is cut in two where the line begins.
  const first = closed ? Math.max(0, way.indexOf(0)) : 0, zones: Zone[] = [];
  for (let i = 0; i < n;) {
    const w = way[(first + i) % n]!;
    if (!w) { i++; continue; }
    let end = i, turned = 0;
    // A moment of straight in the middle of a corner is still that corner.
    for (let j = i; j < n && j - end <= 3; j++) { const k = (first + j) % n; if (way[k] === -w) break; if (way[k]) end = j; }
    for (let j = i; j <= end; j++) turned += bend[(first + j) % n]! * gap;
    if (Math.abs(turned) > 0.44) zones.push({ from: spline.wrap((first + i) * gap), to: spline.wrap((first + end) * gap + 10), outer: w > 0 ? -1 : 1 });
    i = end + 1;
  }
  return zones;
}
/** The band that counts, metres to the left of the line: the outer part of the road and its kerb. */
export function bandOf(z: Zone, p: { left: number; right: number }): [number, number] {
  const wide = Math.max(3, 0.45 * (p.left + p.right));
  return z.outer > 0 ? [p.left - wide, p.left + 1] : [-p.right - 1, -p.right + wide];
}
const within = (z: Zone, s: number) => (z.from <= z.to ? s >= z.from && s <= z.to : s >= z.from || s <= z.to);

export type Outcome = { kind: 'banked'; points: number } | { kind: 'lost'; points: number; why: string };
const forward = new THREE.Vector3(), left = new THREE.Vector3();

/**
 * Points for sliding. They go by how the car moves, never by what the driver presses, so every kind of controller is
 * judged alike. Points collect while the car slides, times a multiplier that grows with every slide linked the other way,
 * and are safe once the car has been straight for a moment. Only new road pays: going round in circles does not.
 */
export class DriftScore {
  /** Points of the current chain before the multiplier. */
  base = 0;
  multiplier = 1;
  /** Degrees, 0 when not sliding. */
  angle = 0;
  sliding = false;
  inZone = false;
  /** Safe points of this run, and of every run before it. */
  banked = 0;
  runs: number[] = [];
  /** What became of the last chain; cleared by the reader. */
  outcome: Outcome | null = null;
  readonly zones: Zone[];
  private track: Track;
  private tracker: LapTracker;
  private limits: Pick<TrackLimits, 'wheelsOn'>;
  /** Which way the last slide turned, how long it has lasted, and whether it counts yet. */
  private way = 0;
  private held = 0;
  private counted = false;
  private slides = 0;
  private straight = 0;
  private out = 0;
  private furthest = -Infinity;
  private advanced = 0;
  private patches = new Map<string, number>();
  private time = 0;

  constructor(track: Track, tracker: LapTracker, limits: Pick<TrackLimits, 'wheelsOn'>) {
    this.track = track; this.tracker = tracker; this.limits = limits;
    this.zones = driftZones(track.spline);
  }
  /** What the current chain is worth. Whole tens, which is also what other drivers get to see. */
  get pending() { return Math.round((this.base * this.multiplier) / 10) * 10; }
  get best() { return this.runs.length ? Math.max(...this.runs) : null; }
  /** What the driver would be ranked by if this run ended now. */
  get live() { return Math.max(this.banked, ...this.runs); }
  /** 1 while sliding, then down to 0 as the time to link another slide runs out. */
  get chance() { return this.open ? Math.max(0, 1 - this.straight / LINK) : 0; }
  private get open() { return this.base > 0 || this.slides > 0; }

  /** One physics step, after the lap tracker's. `hit` is how hard the car hit something in it, m/s. */
  step(car: Pick<CarPhysics, 'position' | 'rotation' | 'velocity' | 'grounded' | 'shape'>, hit: number, dt: number) {
    this.time += dt;
    const { tracker } = this, speed = car.velocity.length(), wheels = this.limits.wheelsOn;
    forward.set(0, 0, 1).applyQuaternion(car.rotation);
    left.set(1, 0, 0).applyQuaternion(car.rotation);
    const slip = (Math.atan2(car.velocity.dot(left), car.velocity.dot(forward)) * 180) / Math.PI, angle = Math.abs(slip);
    this.out = wheels || !car.grounded ? 0 : this.out + dt;
    if (this.open) {
      if (hit > CRASH) this.lose('Hit something');
      else if (this.out > GRACE) this.lose('Left the road');
      else if (angle > 90 && speed > 3) this.lose('Spun round');
      else if (speed < 4 && this.straight < 0.5) this.lose('Came to a stop');
    }
    const fresh = this.fresh(car.position);
    this.sliding = speed > SLOW && angle > (this.sliding ? KEEP : START) && angle < 90 && car.grounded >= 2 && wheels >= 2 && !tracker.cut && !tracker.lost;
    this.angle = this.sliding ? angle : 0;
    this.inZone = this.sliding && this.overZone(car);
    if (!this.sliding) {
      if (this.open && (this.straight += dt) >= LINK) this.bank();
      return;
    }
    this.straight = 0;
    const way = -Math.sign(slip);
    if (way !== this.way) { this.way = way; this.held = 0; this.counted = false; }
    this.held += dt;
    if (!this.counted && this.held >= PROPER) {
      this.counted = true;
      if (this.slides++) this.multiplier = Math.min(MAX_MULTIPLIER, this.multiplier + 1);
    }
    if (!fresh || tracker.progress < 0) return;
    const wide = LEAST + (1 - LEAST) * Math.min(1, Math.max(0, (angle - START) / (FULL_ANGLE - START))), fast = Math.min(1, (speed - SLOW + 1) / (FAST - SLOW + 1));
    this.base += BASE_RATE * wide * fast * (this.inZone ? ZONE : 1) * dt;
  }

  /** Whether the car is somewhere it has not been in this run. */
  private fresh({ x, y, z }: THREE.Vector3) {
    const { spline } = this.track;
    if (spline) {
      const at = this.tracker.progress * spline.length;
      if (at > this.furthest) { this.furthest = at; this.advanced = this.time; }
      return this.time - this.advanced < STALL;
    }
    const key = [x, y, z].map((v) => Math.floor(v / PATCH)).join(), first = this.patches.get(key);
    if (first === undefined) this.patches.set(key, this.time);
    return first === undefined || this.time - first < PATCH_TIME;
  }
  /** Goes by the middle of the rear axle: it is the tail that has to be out there. */
  private overZone({ position, shape }: Pick<CarPhysics, 'position' | 'shape'>) {
    const s = this.tracker.s, z = this.zones.find((q) => within(q, s));
    if (!z) return false;
    const p = this.track.spline!.sample(s), back = shape.wheelbase / 2;
    const side = (position.x - forward.x * back - p.x) * Math.cos(p.heading) - (position.z - forward.z * back - p.z) * Math.sin(p.heading), [lo, hi] = bandOf(z, p);
    return side >= lo && side <= hi;
  }

  private clear() { this.base = this.slides = this.straight = this.held = this.way = 0; this.multiplier = 1; this.counted = false; }
  private bank() {
    const points = this.pending;
    this.clear();
    if (points < WORTH) return;
    this.banked += points;
    this.outcome = { kind: 'banked', points };
  }
  lose(why: string) {
    const points = this.pending;
    this.clear();
    if (points >= WORTH) this.outcome = { kind: 'lost', points, why };
  }
  /** Over the line. A slide across it still counts, for the run it was started in. */
  endRun() {
    this.bank();
    const points = this.banked;
    this.runs.push(points);
    this.banked = 0;
    this.patches.clear();
    if (!this.track.spline?.closed) this.furthest = -Infinity; // back to the start of the stage
    return points;
  }
}
