import type { Surface } from '../../ac/collider.ts';

/** The public figures of the car physics that tyres are heard from. */
export interface TyreState {
  /** Per wheel, LF RF LR RR: slip angle in radians, load in m/s², how far past its peak (0..1), and what it stands on. */
  angles: readonly number[]; loads: readonly number[]; slips: readonly number[]; under: readonly (Surface | null)[];
  /** Slip angle at which the tyres hold best, radians; 0.139 if left out. */
  peak?: number;
  wheelspin: number;
  accel: { long: number };
}
export interface AxleMix { scrub: number; squeal: number; howl: number; /** playback rate of the squeal */ pitch: number; pan: number }
export interface TyreMix { axles: [front: AxleMix, rear: AxleMix]; kerb: number; kerbHz: number; kerbPan: number; grass: number; gravel: number; road: number }

const ramp = (v: number, from: number, to: number) => { const t = Math.min(1, Math.max(0, (v - from) / (to - from))); return t * t * (3 - 2 * t); };
const NOMINAL = 9.81 / 4;

/**
 * Measured with test/bench.ts cars: cornering at 0.6 g needs about 0.026 rad of slip angle, 1 g about 0.06, peak grip is
 * at 0.139, full lock from a keyboard sits at 0.13 to 0.17, and `slips` leaves zero at 0.11 and reaches one at 0.27.
 * So scrub fades in from 0.012, squeal from 0.045 to full at the peak, and beyond it the howl takes over.
 * Tyres that peak earlier or later are heard at the same share of their peak.
 */
export function tyreMix(s: TyreState, speed: number): TyreMix {
  const v = Math.abs(speed), moving = ramp(v, 2.5, 9), fast = Math.min(1.25, 0.55 + v / 60);
  const braking = ramp(-s.accel.long, 7, 14) * 0.4;
  const axle = (a: number, b: number, rear: boolean): AxleMix => {
    let scrub = 0, squeal = 0, howl = 0, right = 0, total = 0;
    for (const i of [a, b]) {
      if (s.under[i]?.kind !== 'road' && s.under[i]?.kind !== 'kerb') continue;
      const angle = (s.angles[i]! * 0.139) / (s.peak ?? 0.139), weight = Math.min(1.3, Math.sqrt(Math.max(0, s.loads[i]!) / NOMINAL)) / 2;
      // Past-peak slip that the angle does not explain is wheelspin or a locked wheel, heard from a standstill too.
      const spin = Math.max(0, s.slips[i]! - Math.min(1, Math.max(0, (angle - 0.11) / 0.16))), rolling = Math.max(moving, spin * Math.min(1, s.wheelspin * 2) * 0.8);
      const past = ramp(angle, 0.15, 0.27);
      const work = weight * rolling * fast;
      scrub += work * Math.max(Math.min(1, Math.max(0, (angle - 0.012) / 0.06)), braking);
      squeal += work * Math.max(ramp(angle, 0.045, 0.135) * (1 - 0.45 * past), spin * 0.8, braking * 0.6);
      howl += work * Math.max(past, ramp(spin, 0.35, 1) * 0.7);
      right += work * angle * (i % 2 ? 1 : -1); total += work * angle;
    }
    const over = howl / Math.max(0.2, squeal + howl);
    return { scrub, squeal, howl, pitch: (rear ? 0.88 : 1) * (0.93 + Math.min(0.16, v / 350)) * (1 - 0.24 * Math.min(1, over)), pan: total > 1e-4 ? (right / total) * 0.35 : 0 };
  };
  let kerb = 0, kerbPan = 0, grass = 0, gravel = 0, down = 0;
  s.under.forEach((u, i) => {
    if (!u) return;
    down += 0.25;
    if (u.kind === 'kerb') { kerb += 0.4; kerbPan += i % 2 ? 0.2 : -0.2; }
    // Tyres that slide plough through loose ground and throw more of it about.
    else if (u.kind === 'grass') grass += 0.25 + 0.1 * s.slips[i]!;
    else if (u.kind === 'sand') gravel += 0.25 + 0.15 * s.slips[i]!;
  });
  const roll = ramp(v, 1, 22);
  // Kerb blocks are about 60 cm long.
  return { axles: [axle(0, 1, false), axle(2, 3, true)], kerb: Math.min(1, kerb) * ramp(v, 2, 14), kerbHz: Math.max(3, v / 0.6), kerbPan: Math.max(-0.4, Math.min(0.4, kerbPan)), grass: grass * roll, gravel: gravel * roll, road: down * Math.min(1, v / 75) };
}

export interface Sample { data: Float32Array<ArrayBuffer>; rate: number }
/** Sum of slow sines that repeats exactly after the whole sample: jitter that loops. */
function drift(rand: () => number, from: number, to: number, count: number) {
  const table = new Float32Array(TABLE + 1);
  for (let c = 0; c < count; c++) {
    const f = Math.round(from + rand() * (to - from)), p = rand() * 2 * Math.PI;
    for (let i = 0; i <= TABLE; i++) table[i]! += Math.sin((2 * Math.PI * f * i) / TABLE + p) / Math.sqrt(count / 2);
  }
  return (u: number) => { const x = u * TABLE, i = Math.floor(x); return table[i]! + (table[i + 1]! - table[i]!) * (x - i); };
}
const TABLE = 8192;

export const SQUEAL_HZ = 960;
/** Rubber sticking and letting go: a rough, wavering tone with overtones. Two tones, as the tyres on an axle never agree. */
export function squealLoop(rate: number, rand: () => number, seconds = 3): Float32Array<ArrayBuffer> {
  const n = Math.round(rate * seconds), out = new Float32Array(n);
  for (const [hz, size] of [[SQUEAL_HZ, 1], [SQUEAL_HZ * 1.19, 0.6]] as const) {
    const turns = Math.round(hz * seconds), wander = drift(rand, 2, 12, 5), rasp = drift(rand, 50, 200, 7), swell = drift(rand, 4, 40, 6), grain = drift(rand, 200, 480, 8);
    for (let i = 0; i < n; i++) {
      const u = i / n, p = 2 * Math.PI * turns * u + 7 * wander(u) + 0.75 * rasp(u), a = Math.max(0.1, 1 + 0.34 * swell(u) + 0.3 * grain(u));
      out[i]! += size * a * (Math.sin(p) + 0.42 * Math.sin(2 * p + 0.6) + 0.3 * Math.sin(3 * p + 1.1) + 0.12 * Math.sin(4 * p) + 0.08 * Math.sin(5 * p));
    }
  }
  return level(out, 0.25);
}
/** A sliding tyre: lower, broken up, half tone and half roar. */
export function howlLoop(rate: number, rand: () => number, seconds = 3): Float32Array<ArrayBuffer> {
  const n = Math.round(rate * seconds), out = new Float32Array(n);
  for (const [hz, size] of [[330, 1], [415, 0.8], [570, 0.55]] as const) {
    const turns = Math.round(hz * seconds), wander = drift(rand, 3, 25, 6), rasp = drift(rand, 90, 420, 10), swell = drift(rand, 15, 120, 8);
    for (let i = 0; i < n; i++) {
      const u = i / n, p = 2 * Math.PI * turns * u + 5 * wander(u) + 1.5 * rasp(u);
      out[i]! += size * Math.max(0, 1 + 0.6 * swell(u)) * (Math.sin(p) + 0.5 * Math.sin(2 * p + 1) + 0.25 * Math.sin(3 * p));
    }
  }
  return level(out, 0.25);
}
/** Bodywork along a wall: ringing panels torn by a rough surface. */
export function scrapeLoop(rate: number, rand: () => number, seconds = 2): Float32Array<ArrayBuffer> {
  const n = Math.round(rate * seconds), out = new Float32Array(n), bands = [410, 730, 1270, 1930, 2890, 4300].map((hz) => ({ hz, r: Math.exp((-Math.PI * hz * 0.05) / rate), y1: 0, y2: 0 }));
  const tear = drift(rand, 10, 110, 12);
  // Run through twice: by the second pass the resonators have settled into the loop.
  const force = Float32Array.from(out, (_, i) => (rand() * 2 - 1) * Math.max(0.05, 0.6 + 0.8 * tear(i / n)));
  for (let pass = 0; pass < 2; pass++) for (let i = 0; i < n; i++) {
    let v = force[i]! * 0.25;
    for (const b of bands) {
      const y = force[i]! * (1 - b.r) + 2 * b.r * Math.cos((2 * Math.PI * b.hz) / rate) * b.y1 - b.r * b.r * b.y2;
      b.y2 = b.y1; b.y1 = y; v += y;
    }
    out[i] = v;
  }
  return level(out, 0.25);
}
/** Kerb blocks: one thud per period; played faster as the car goes faster. Eight blocks, none quite like the other. */
export const KERB_LOOP_HZ = 50;
export function kerbLoop(rate: number, rand: () => number): Float32Array<ArrayBuffer> {
  const step = Math.round(rate / KERB_LOOP_HZ), out = new Float32Array(step * 8);
  for (let b = 0; b < 8; b++) {
    const size = 0.75 + rand() * 0.5, ring = 2 + rand() * 0.8;
    for (let i = 0; i < step * 3; i++) { const t = i / step; out[(b * step + i) % out.length]! += size * Math.min(1, t * 9) * Math.exp(-t * 4.5) * (Math.sin(2 * Math.PI * ring * t) + (rand() - 0.5) * 0.5); }
  }
  return level(out, 0.25);
}
/** Stones against the floor: sparse clicks over a soft crunch. */
export function gravelLoop(rate: number, rand: () => number, seconds = 2): Float32Array<ArrayBuffer> {
  const n = Math.round(rate * seconds), out = new Float32Array(n);
  for (let k = 0; k < seconds * 420; k++) {
    const at = Math.floor(rand() * n), hz = 500 + rand() ** 2 * 3800, size = rand() ** 3, len = Math.floor(rate * (0.002 + rand() * 0.006)), p = rand() * 6;
    for (let i = 0; i < len; i++) out[(at + i) % n]! += size * Math.sin(p + (2 * Math.PI * hz * i) / rate) * Math.exp((-5 * i) / len) * Math.min(1, i / 8);
  }
  return level(out, 0.25);
}
function level(x: Float32Array<ArrayBuffer>, rms: number) {
  let s = 0;
  for (const v of x) s += v * v;
  const g = rms / Math.sqrt(s / x.length || 1);
  for (let i = 0; i < x.length; i++) x[i]! *= g;
  return x;
}
