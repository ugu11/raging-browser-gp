import * as THREE from 'three';
import { decodeLap, encodeLap, MAX_SAMPLES, type Sample } from '../../shared/lap.ts';

const a = new THREE.Quaternion(), b = new THREE.Quaternion();
/** Further apart than this the car was put back on the track in between. */
const JUMP = 20;

/** One finished lap: where the car was at any moment, and when it had done any part of the lap. */
export class LapTrace {
  readonly time: number;
  private samples: Sample[];
  private step: number;
  /** The furthest the car had been by each sample: a reset must not make the clock run backwards. */
  private furthest: number[] = [];
  constructor(samples: Sample[], step: number, time: number) {
    this.samples = samples; this.step = step; this.time = time;
    let most = 0;
    for (const s of samples) this.furthest.push((most = Math.max(most, s.part)));
  }
  static parse(text: string): LapTrace | null {
    try { const l = decodeLap(Uint8Array.from(atob(text), (c) => c.charCodeAt(0))); return l && new LapTrace(l.samples, l.step, l.time); } catch { return null; }
  }
  toString() {
    const bytes = encodeLap(this.samples, this.step, this.time);
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }
  private when(i: number) { return i >= this.samples.length - 1 ? this.time : i * this.step; }
  /** Puts `position` and `rotation` where the car was that many seconds into the lap. False once the lap is over. */
  at(t: number, position: THREE.Vector3, rotation: THREE.Quaternion): boolean {
    const { samples } = this, last = samples.length - 1, i = Math.min(last - 1, Math.max(0, Math.floor(t / this.step)));
    const p = samples[i]!, q = samples[i + 1]!, from = this.when(i), f = Math.min(1, Math.max(0, (t - from) / Math.max(1e-6, this.when(i + 1) - from)));
    const far = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z) > JUMP, before = samples[i - 1] ?? p, after = samples[i + 2] ?? q;
    // A curve through the samples on both sides: straight lines between them would show as a stutter in fast corners.
    const near = (s: Sample, to: Sample) => (Math.hypot(s.x - to.x, s.z - to.z) > JUMP ? to : s), o = near(before, p), r = near(after, q);
    const pass = (k: 'x' | 'y' | 'z') => (far ? (f < 0.5 ? p : q)[k] : 0.5 * (2 * p[k] + (q[k] - o[k]) * f + (2 * o[k] - 5 * p[k] + 4 * q[k] - r[k]) * f * f + (3 * p[k] - o[k] - 3 * q[k] + r[k]) * f ** 3));
    // The ends have no sample beyond them to bend towards.
    if (i === 0 || i >= last - 1) position.set(p.x + (q.x - p.x) * f, p.y + (q.y - p.y) * f, p.z + (q.z - p.z) * f);
    else position.set(pass('x'), pass('y'), pass('z'));
    rotation.slerpQuaternions(a.set(p.qx, p.qy, p.qz, p.qw), b.set(q.qx, q.qy, q.qz, q.qw), f).normalize();
    return t <= this.time;
  }
  /** Seconds into the lap at which this share of it was done, or null before the car's first sign of progress. */
  timeAt(part: number): number | null {
    const { furthest } = this;
    if (part >= 1) return this.time;
    if (!(part > 0) || furthest.length < 2) return null;
    let lo = 0, hi = furthest.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (furthest[m]! < part) lo = m + 1; else hi = m; }
    if (!lo) return 0;
    const from = furthest[lo - 1]!, to = furthest[lo]!, t0 = this.when(lo - 1);
    return to <= from ? t0 : t0 + ((this.when(lo) - t0) * Math.min(1, (part - from) / (to - from)));
  }
}

/** Writes down each lap as it is driven. */
export class LapRecorder {
  private samples: Sample[] = [];
  private every = 0.1;
  private start: number | null = null;
  private last: { t: number; s: Sample } | null = null;
  /** The lap being driven began at `lapStart`, null before the clock runs. Returns the lap that this step completed. */
  step(lapStart: number | null, time: number, p: THREE.Vector3, q: THREE.Quaternion, part: number): LapTrace | null {
    const now: Sample = { x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w, part: Math.min(1, Math.max(0, part)) };
    let done: LapTrace | null = null;
    if (lapStart !== this.start) {
      if (this.start !== null && lapStart !== null && this.last) {
        const length = lapStart - this.start, end = this.between({ ...now, part: 1 }, time, lapStart);
        this.fill(now, time, length - 1e-4, 1);
        if (this.samples.length > 1) done = new LapTrace([...this.samples, { ...end, part: 1 }], this.every, length);
      }
      this.samples = []; this.every = 0.1; this.start = lapStart;
      if (lapStart !== null) this.samples.push({ ...(this.last ? this.between(now, time, lapStart) : now), part: 0 });
    } else if (lapStart !== null) this.fill(now, time, Infinity);
    this.last = { t: time, s: now };
    return done;
  }
  /** Adds the samples that fell due since the last step. */
  private fill(now: Sample, time: number, end: number, part = now.part) {
    for (;;) {
      const due = this.samples.length * this.every;
      if (due > Math.min(end, time - this.start!)) return;
      this.samples.push(this.between({ ...now, part }, time, this.start! + due));
      // A very long lap keeps every second sample.
      if (this.samples.length >= MAX_SAMPLES - 1) { this.samples = this.samples.filter((_, i) => i % 2 === 0); this.every *= 2; }
    }
  }
  private between(now: Sample, time: number, at: number): Sample {
    const { t, s } = this.last!, f = time > t ? Math.min(1, Math.max(0, (at - t) / (time - t))) : 1, mix = (k: keyof Sample) => s[k] + (now[k] - s[k]) * f;
    if (Math.hypot(now.x - s.x, now.z - s.z) > JUMP) return now;
    // One step apart, so the rotations are next to each other; they are made whole again when read.
    return { x: mix('x'), y: mix('y'), z: mix('z'), qx: f < 0.5 ? s.qx : now.qx, qy: f < 0.5 ? s.qy : now.qy, qz: f < 0.5 ? s.qz : now.qz, qw: f < 0.5 ? s.qw : now.qw, part: mix('part') };
  }
}
