import * as THREE from 'three';
import { PENALTY_SECONDS } from '../../shared/protocol.ts';
import type { Surface } from '../ac/collider.ts';
import type { Track } from '../ac/track.ts';
import type { CarPhysics } from './physics.ts';
import { SHORTCUT, type LapTracker } from './tracker.ts';

/** Seconds with all four wheels off before it counts, and back on before the excursion is over. */
export const GRACE = 0.25, BACK = 0.3;
/** Excursions in a race that cost nothing. */
export const WARNINGS = 3;
/** A touch from another car this long before leaving the track excuses it. */
const PUSHED = 1;
/** Metres further along than the car drove that slowing down does not make up for. */
const AHEAD = 3;
/** Wheels this far past the edges in the AI line are off; the edges leave out the kerbs. */
const KERB = 1;

export const onTrack = (s: Surface) => s.valid ?? (s.kind === 'road' || s.kind === 'kerb');

const hit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road', grip: 1, drag: 0 } as Surface };
const from = new THREE.Vector3(), down = new THREE.Vector3(0, -1, 0), wheel = new THREE.Vector3();

/** What can tell track from grass here: the mod's surfaces, else the edges in its AI line, else nothing. */
export function boundary({ spline, collider }: Pick<Track, 'spline' | 'collider'>): 'surfaces' | 'edges' | 'none' {
  if (!spline) return 'surfaces';
  const n = 200;
  let wrong = 0, outside = 0;
  const off = (x: number, y: number, z: number) => collider.cast(from.set(x, y + 2, z), down, 8, hit) && !onTrack(hit.surface);
  for (let i = 0; i < n; i++) {
    const p = spline.sample((i / n) * spline.length), cos = Math.cos(p.heading), sin = Math.sin(p.heading);
    if (off(p.x, p.y, p.z)) wrong++;
    if ([3, 7, 12, 20].some((d) => [p.left + d, -p.right - d].some((side) => off(p.x + cos * side, p.y, p.z - sin * side)))) outside++;
  }
  // Useful surfaces have the racing line on the track and something else beside it.
  if (wrong < n * 0.2 && outside > n * 0.01) return 'surfaces';
  return spline.line.edges ? 'edges' : 'none';
}

/**
 * Track limits. A car is off when all four wheels are outside the track; road and kerbs are inside.
 *
 * Any excursion spoils the lap. In a race it is also a warning, and a penalty once the warnings are
 * used up, unless the car gained nothing: another car touched it just before, the driver reset, it lost
 * a third of its speed without coming back further along, or the shortcut is refused anyway (see LapTracker).
 */
export class TrackLimits {
  warnings = 0;
  /** seconds added to the race time */
  penalty = 0;
  /** Something to tell the driver; cleared by the reader. */
  note = '';
  readonly rule: 'off' | 'lap' | 'race';
  private by: ReturnType<typeof boundary>;
  private track: Track;
  private tracker: LapTracker;
  /** Per wheel, from when it last touched the ground: a wheel in the air changes nothing. */
  private inside = [true, true, true, true];
  /** False until the car has been on the track, so a grid slot on the grass is no offence. */
  private seen = false;
  private outFor = 0;
  private backFor = 0;
  private away = false;
  private pushed = false;
  private entry = 0;
  private slowest = 0;
  private sinceTouch = Infinity;

  constructor(track: Track, tracker: LapTracker, rule: 'off' | 'lap' | 'race') {
    this.track = track; this.tracker = tracker; this.rule = rule;
    this.by = boundary(track);
  }
  /** How many wheels are inside, by where each last touched the ground. */
  get wheelsOn() { return this.inside.filter(Boolean).length; }
  /** Another car made contact. */
  touched() { this.sinceTouch = 0; }
  /** The car was put back on the track. */
  reset() { this.seen = this.away = false; this.inside.fill(true); this.outFor = this.backFor = 0; }

  /** Watches the wheels and moves the lap tracker on. Returns the lap time when a lap was just completed. */
  step(car: Pick<CarPhysics, 'position' | 'rotation' | 'velocity' | 'heading' | 'shape' | 'under'>, time: number, dt: number): number | null {
    const { tracker } = this, speed = car.velocity.length();
    if (tracker.finished) return null;
    this.sinceTouch += dt;
    this.look(car);
    const grounded = car.under.some(Boolean), on = this.inside.some(Boolean);
    if (on && grounded) this.seen = true;
    const off = this.seen && !on;
    if (off) {
      if (!this.outFor) this.entry = this.slowest = speed;
      this.outFor += dt;
      this.backFor = 0;
      if (!this.away && this.outFor >= GRACE) this.leave();
    } else if (this.away) {
      if ((this.backFor += dt) >= BACK) this.judge();
    } else this.outFor = 0;
    this.slowest = Math.min(this.slowest, speed);

    const { timed } = tracker, lap = tracker.update(car.position, car.heading, speed, grounded && !off && !this.away, time);
    if (!timed && tracker.timed && this.away && this.rule !== 'off') tracker.invalidate();
    if (lap !== null && this.away) {
      if (tracker.finished) this.judge();
      else if (this.rule !== 'off') tracker.invalidate(); // a lap begun off the track is no better than the one it ended
    }
    return lap;
  }

  private look({ position, rotation, shape, under }: Pick<CarPhysics, 'position' | 'rotation' | 'shape' | 'under'>) {
    if (this.by === 'none') return;
    const p = this.by === 'edges' ? this.track.spline!.sample(this.tracker.s) : null;
    for (let i = 0; i < 4; i++) {
      const s = under[i];
      if (!s) continue;
      if (!p) { this.inside[i] = onTrack(s); continue; }
      wheel.copy(shape.contacts[i]!).applyQuaternion(rotation).add(position);
      const side = (wheel.x - p.x) * Math.cos(p.heading) - (wheel.z - p.z) * Math.sin(p.heading); // positive left
      this.inside[i] = side < p.left + KERB && side > -p.right - KERB;
    }
  }
  private leave() {
    this.away = true;
    this.pushed = this.sinceTouch < PUSHED + GRACE;
    if (this.rule === 'off') return;
    if (this.tracker.lapValid && this.tracker.timed) this.note = 'Off track. Lap invalid';
    this.tracker.invalidate();
  }
  private judge() {
    const { gain } = this.tracker;
    this.away = false;
    this.outFor = this.backFor = 0;
    if (this.rule !== 'race' || this.pushed || gain > SHORTCUT || (this.slowest < this.entry * (2 / 3) && gain < AHEAD)) return;
    if (this.warnings < WARNINGS) this.note = `Track limits ${++this.warnings}/${WARNINGS}`;
    else { this.penalty += PENALTY_SECONDS; this.note = `Track limits. ${PENALTY_SECONDS} second penalty`; }
  }
}
