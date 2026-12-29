import * as THREE from 'three';
import type { Gate, Spawn, Track } from '../ac/track.ts';

/** Coming back onto the track this many metres further along than the car drove is refused. */
export const SHORTCUT = 40;

/** Counts laps and ranks progress, from the AI line when the track has one, otherwise from its timing gates. */
export class LapTracker {
  laps = 0;
  /** Laps travelled as a fraction; starts slightly negative on the grid. */
  progress = 0;
  lapTimes: number[] = [];
  /** Whether each lap counts, and whether the current one still does. */
  lapsValid: boolean[] = [];
  lapValid = true;
  lapStart = 0;
  finished = false;
  /** False on the run-up to a flying lap: the clock starts at the line. */
  timed = true;
  wrongWay = false;
  /** Too far from the course for progress to count. */
  lost = false;
  /** Took a shortcut: nothing counts until the car is back where it left the track. */
  cut = false;
  /** Metres along the line. */
  s = 0;
  readonly totalLaps: number;
  /** The race ends for this car the first time it completes a lap after this many seconds. 0 for no limit. */
  readonly timeLimit: number;
  private track: Track;
  private travel = 0;
  private last = new THREE.Vector3();
  private lastTime = 0;
  private nextGate = 0;
  private sinceGate = 0;
  private safe: Spawn;
  /** Where on the line the car was last on the track, and how far it has driven since. */
  private left = { s: 0, travel: 0 };
  private driven = 0;
  private away = false;
  /** Direction each gate was first crossed in, and crossings to make up for after reversing over the only one. */
  private ways: number[] = [];
  private owed = 0;

  /** `totalLaps` 0 means unlimited practice. `again` lets a stage be driven more than once, see `restart`. */
  constructor(track: Track, spawn: Spawn, totalLaps: number, timeLimit = 0, flying = false, again = false) {
    this.track = track;
    this.timeLimit = timeLimit;
    this.timed = !flying || (!!track.spline && !track.spline.closed);
    this.totalLaps = track.spline && !track.spline.closed && !again ? 1 : totalLaps;
    this.safe = { position: spawn.position.clone(), heading: spawn.heading };
    this.last.copy(spawn.position);
    const line = track.spline;
    if (line) {
      this.s = line.locate(spawn.position.x, spawn.position.y, spawn.position.z).s;
      this.travel = this.s - (line.closed ? track.startS : 0);
      if (line.closed) this.travel -= Math.round(this.travel / line.length) * line.length;
      this.progress = this.travel / line.length;
      this.left = { s: this.s, travel: this.travel };
    }
  }
  /** Back at the start of a stage for another run. */
  restart(at: Spawn) {
    const line = this.track.spline!;
    this.s = this.travel = line.locate(at.position.x, at.position.y, at.position.z).s;
    this.progress = this.travel / line.length;
    this.left = { s: this.s, travel: this.travel };
    this.cut = this.away = this.lost = false;
    this.last.copy(at.position);
  }
  start(time: number) { this.lapStart = this.lastTime = time; }
  invalidate() { this.lapValid = false; }
  /** Fastest lap that counts. */
  get best() {
    const t = this.lapTimes.filter((_, i) => this.lapsValid[i]);
    return t.length ? Math.min(...t) : undefined;
  }
  /** Metres won along the line, beyond those driven, since the car left the track. */
  get gain() { return this.away ? this.travel - this.left.travel - this.driven : 0; }

  /** Returns the lap time when a lap was just completed. */
  update(pos: THREE.Vector3, heading: number, speed: number, onTrack: boolean, time: number): number | null {
    let lap: number | null = null;
    if (!this.finished) lap = this.track.spline ? this.followLine(pos, heading, speed, onTrack, time) : this.followGates(pos, heading, onTrack, time);
    this.last.copy(pos);
    this.lastTime = time;
    return lap;
  }

  /** The first time over the line on a flying start. */
  private begin(time: number) { this.timed = this.lapValid = true; this.lapStart = time; }
  private complete(time: number) {
    const lap = time - this.lapStart;
    this.lapTimes.push(lap);
    this.lapsValid.push(this.lapValid);
    this.lapValid = true;
    this.lapStart = time;
    this.laps++;
    if ((this.totalLaps && this.laps >= this.totalLaps) || (this.timeLimit && time >= this.timeLimit)) { this.finished = true; this.progress = this.laps; }
    return lap;
  }

  private followLine(pos: THREE.Vector3, heading: number, speed: number, onTrack: boolean, time: number) {
    const line = this.track.spline!;
    if (this.cut) {
      const p = line.sample(this.left.s);
      if (!onTrack || Math.hypot(pos.x - p.x, pos.y - p.y, pos.z - p.z) > 15) return null;
      this.rejoin();
    }
    const at = line.locate(pos.x, pos.y, pos.z, this.s);
    this.lost = at.distance > 70;
    // Also covers tracks whose surfaces say nothing: a road is never this far from its line.
    const near = onTrack && at.distance < 20;
    if (!near && !this.away) { this.away = true; this.driven = 0; }
    this.driven += pos.distanceTo(this.last);
    if (this.lost) return null;
    this.wrongWay = speed > 6 && Math.cos(heading - line.sample(at.s).heading) < -0.4;
    let delta = at.s - this.s;
    if (line.closed) delta -= Math.round(delta / line.length) * line.length;
    this.s = at.s;
    const before = this.travel;
    this.travel += delta;
    if (this.gain > SHORTCUT) {
      if (near) { this.cut = true; this.progress = this.left.travel / line.length; }
      return null;
    }
    if (near) { this.away = false; this.left = { s: this.s, travel: this.travel }; }
    this.progress = this.travel / line.length;
    if (!this.timed && this.travel >= 0) this.begin(this.lastTime + (time - this.lastTime) * (delta > 0 ? Math.min(1, Math.max(0, -before / delta)) : 1));
    const goal = line.closed ? (this.laps + 1) * line.length : line.length - 3;
    if (this.travel < goal) return null;
    const part = delta > 0 ? (goal - before) / delta : 1;
    return this.complete(this.lastTime + (time - this.lastTime) * Math.min(1, Math.max(0, part)));
  }

  private followGates(pos: THREE.Vector3, heading: number, onTrack: boolean, time: number) {
    const { gates } = this.track, step = pos.distanceTo(this.last);
    this.sinceGate += step;
    if (onTrack && this.sinceGate % 60 < step) this.safe = { position: pos.clone(), heading };
    const n = gates.length, started = this.nextGate > 0 || this.progress > 0;
    this.progress = started ? Math.max(this.progress, this.laps + ((this.nextGate + n - 1) % n) / n + Math.min(0.99, this.sinceGate / 5000) / n) : 0;
    const way = crosses(gates[this.nextGate]!, this.last, pos);
    if (!way) return null;
    if (way !== (this.ways[this.nextGate] ??= way)) { if (n === 1) this.owed++; return null; }
    if (this.owed) { this.owed--; return null; }
    if (n === 1 && started && this.sinceGate < 300) return null;
    const closing = this.nextGate === 0 && started;
    this.nextGate = (this.nextGate + 1) % n;
    this.sinceGate = 0;
    if (!this.timed) this.begin(time);
    if (!closing) { this.progress = Math.max(this.progress, 1e-6); return null; }
    return this.complete(time);
  }

  private rejoin() {
    this.s = this.left.s;
    this.travel = this.left.travel;
    this.cut = this.away = this.lost = false;
  }
  /** Where to put the car back: the last place it was on the track, so that a reset never wins ground. */
  respawn(): Spawn {
    const line = this.track.spline;
    let at = this.safe;
    if (line) {
      this.rejoin();
      this.progress = this.travel / line.length;
      const p = line.sample(this.s);
      at = { position: new THREE.Vector3(p.x, p.y, p.z), heading: p.heading };
    }
    this.last.copy(at.position);
    return at;
  }
}

/** 0 if the step from a to b does not cross the gate, otherwise which way it does. */
function crosses(g: Gate, a: THREE.Vector3, b: THREE.Vector3) {
  if (Math.abs((g.left.y + g.right.y) / 2 - b.y) > 12) return 0;
  const side = (p: THREE.Vector3, q: THREE.Vector3, r: THREE.Vector3) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  const before = side(g.left, g.right, a), after = side(g.left, g.right, b);
  return before * after <= 0 && side(a, b, g.left) * side(a, b, g.right) < 0 ? Math.sign(after - before) : 0;
}
