import type { AiLine } from './ailine.ts';

export interface Located { s: number; distance: number }

/** Arc-length parametrised centre line. */
export class Spline {
  readonly n: number;
  readonly length: number;
  readonly closed: boolean;
  readonly line: AiLine;
  /** distance at the start of each segment */
  private at: Float32Array;
  constructor(line: AiLine) {
    this.line = line;
    this.n = line.x.length;
    this.at = new Float32Array(this.n + 1);
    for (let i = 1; i < this.n; i++) this.at[i] = this.at[i - 1]! + this.gap(i - 1, i);
    const open = this.at[this.n - 1]!, closing = this.gap(this.n - 1, 0);
    this.closed = closing < Math.max(40, open * 0.02);
    this.length = this.closed ? open + closing : open;
    this.at[this.n] = this.length;
  }
  private gap(i: number, j: number) {
    const { x, y, z } = this.line;
    return Math.hypot(x[j]! - x[i]!, y[j]! - y[i]!, z[j]! - z[i]!);
  }
  wrap(s: number) { return this.closed ? ((s % this.length) + this.length) % this.length : Math.min(this.length, Math.max(0, s)); }
  private segment(s: number) {
    let lo = 0, hi = this.closed ? this.n - 1 : this.n - 2;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.at[m]! <= s) lo = m; else hi = m - 1; }
    return lo;
  }
  /** Position and flat heading (radians, 0 = +Z) at a distance along the line. */
  sample(s: number) {
    s = this.wrap(s);
    const i = this.segment(s), j = (i + 1) % this.n, { x, y, z, left, right } = this.line;
    const len = this.at[i + 1]! - this.at[i]!, t = len > 0 ? (s - this.at[i]!) / len : 0;
    const mix = (a: Float32Array) => a[i]! + (a[j]! - a[i]!) * t;
    return { x: mix(x), y: mix(y), z: mix(z), left: mix(left), right: mix(right), heading: Math.atan2(x[j]! - x[i]!, z[j]! - z[i]!) };
  }
  /** Nearest place on the line. With `near`, only looks `window` metres either side of it, so crossovers and hairpins cannot confuse it. */
  locate(px: number, py: number, pz: number, near?: number, window = 80): Located {
    const { x, y, z } = this.line, segments = this.closed ? this.n : this.n - 1;
    let from = 0, count = segments;
    if (near !== undefined) {
      from = this.segment(this.wrap(near - window));
      const to = this.segment(this.wrap(near + window));
      count = Math.min(segments, ((to - from + this.n) % this.n) + 1);
    }
    let best = Infinity, s = 0;
    for (let k = 0; k < count; k++) {
      const i = (from + k) % this.n, j = (i + 1) % this.n;
      if (!this.closed && i >= segments) break;
      const dx = x[j]! - x[i]!, dy = y[j]! - y[i]!, dz = z[j]! - z[i]!;
      const l2 = dx * dx + dy * dy + dz * dz;
      const t = l2 ? Math.min(1, Math.max(0, ((px - x[i]!) * dx + (py - y[i]!) * dy + (pz - z[i]!) * dz) / l2)) : 0;
      const d = Math.hypot(px - x[i]! - dx * t, (py - y[i]! - dy * t) * 2, pz - z[i]! - dz * t);
      if (d < best) { best = d; s = this.at[i]! + t * (this.at[i + 1]! - this.at[i]!); }
    }
    return { s, distance: best };
  }
}
