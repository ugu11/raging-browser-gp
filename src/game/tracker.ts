import * as THREE from 'three';
import type { Gate, Spawn, Track } from '../ac/track.ts';

/** Counts laps and ranks progress, from the AI line when the track has one, otherwise from its timing gates. */
export class LapTracker {
  laps = 0;
  /** Laps travelled as a fraction; starts slightly negative on the grid. */
  progress = 0;
  lapTimes: number[] = [];
  lapStart = 0;
  finished = false;
  wrongWay = false;
  /** Too far from the course for progress to count. */
  lost = false;
  readonly totalLaps: number;
  private track: Track;
  private s = 0;
  private travel = 0;
  private last = new THREE.Vector3();
  private lastTime = 0;
  private nextGate = 0;
  private sinceGate = 0;
  private safe: Spawn;

  /** `totalLaps` 0 means unlimited practice. */
  constructor(track: Track, spawn: Spawn, totalLaps: number) {
    this.track = track;
    this.totalLaps = track.spline && !track.spline.closed ? 1 : totalLaps;
    this.safe = { position: spawn.position.clone(), heading: spawn.heading };
    this.last.copy(spawn.position);
    const line = track.spline;
    if (line) {
      this.s = line.locate(spawn.position.x, spawn.position.y, spawn.position.z).s;
      this.travel = this.s - (line.closed ? track.startS : 0);
      if (line.closed) this.travel -= Math.round(this.travel / line.length) * line.length;
      this.progress = this.travel / line.length;
    }
  }
  start(time: number) { this.lapStart = this.lastTime = time; }

  /** Returns the lap time when a lap was just completed. */
  update(pos: THREE.Vector3, heading: number, speed: number, onRoad: boolean, time: number): number | null {
    let lap: number | null = null;
    if (!this.finished) lap = this.track.spline ? this.followLine(pos, heading, speed, time) : this.followGates(pos, heading, onRoad, time);
    this.last.copy(pos);
    this.lastTime = time;
    return lap;
  }

  private complete(time: number) {
    const lap = time - this.lapStart;
    this.lapTimes.push(lap);
    this.lapStart = time;
    this.laps++;
    if (this.totalLaps && this.laps >= this.totalLaps) this.finished = true;
    return lap;
  }

  private followLine(pos: THREE.Vector3, heading: number, speed: number, time: number) {
    const line = this.track.spline!, at = line.locate(pos.x, pos.y, pos.z, this.s);
    this.lost = at.distance > 70;
    if (this.lost) return null;
    this.wrongWay = speed > 6 && Math.cos(heading - line.sample(at.s).heading) < -0.4;
    let delta = at.s - this.s;
    if (line.closed) delta -= Math.round(delta / line.length) * line.length;
    this.s = at.s;
    const before = this.travel;
    this.travel += delta;
    this.progress = this.travel / line.length;
    const goal = line.closed ? (this.laps + 1) * line.length : line.length - 3;
    if (this.travel < goal) return null;
    const part = delta > 0 ? (goal - before) / delta : 1;
    return this.complete(this.lastTime + (time - this.lastTime) * Math.min(1, Math.max(0, part)));
  }

  private followGates(pos: THREE.Vector3, heading: number, onRoad: boolean, time: number) {
    const { gates } = this.track, step = pos.distanceTo(this.last);
    this.sinceGate += step;
    if (onRoad && this.sinceGate % 60 < step) this.safe = { position: pos.clone(), heading };
    const n = gates.length, started = this.nextGate > 0 || this.progress > 0;
    this.progress = started ? Math.max(this.progress, this.laps + ((this.nextGate + n - 1) % n) / n + Math.min(0.99, this.sinceGate / 5000) / n) : 0;
    if (n === 1 && started && this.sinceGate < 300) return null;
    if (!crosses(gates[this.nextGate]!, this.last, pos)) return null;
    const closing = this.nextGate === 0 && started;
    this.nextGate = (this.nextGate + 1) % n;
    this.sinceGate = 0;
    if (!closing) { this.progress = Math.max(this.progress, 1e-6); return null; }
    return this.complete(time);
  }

  respawn(): Spawn {
    const line = this.track.spline;
    if (!line) return this.safe;
    const p = line.sample(this.s);
    return { position: new THREE.Vector3(p.x, p.y, p.z), heading: p.heading };
  }
}

function crosses(g: Gate, a: THREE.Vector3, b: THREE.Vector3) {
  if (Math.abs((g.left.y + g.right.y) / 2 - b.y) > 12) return false;
  const side = (p: THREE.Vector3, q: THREE.Vector3, r: THREE.Vector3) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  return side(g.left, g.right, a) * side(g.left, g.right, b) <= 0 && side(a, b, g.left) * side(a, b, g.right) < 0;
}
