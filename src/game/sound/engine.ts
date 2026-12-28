import { characterOf } from '../../ac/class.ts';
import type { CarFigures, Engine } from '../../ac/engine.ts';

/**
 * Engine sound without recordings. One wave holds four full engine cycles (4 x 720 degrees of crank),
 * built from the real firing order, so pitch and rhythm both follow from the rpm. The browser band-limits
 * such waves at any pitch, which is what keeps high revs free of aliasing. Resonances that stay put while the
 * revs change (pipes, airbox) are filters on top.
 */
export const CYCLES = 4;
const PARTIALS = 2048;

/** When each cylinder fires, as a share of the 720 degree cycle, and into which exhaust bank. */
export function firing(e: Pick<Engine, 'cylinders' | 'layout' | 'flatPlane'>): { at: number; bank: 0 | 1 }[] {
  const even = (n: number, bank: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ at: i / n, bank: bank(i) as 0 | 1 }));
  const n = Math.max(1, e.cylinders);
  if (e.layout === 'rotary') return even(n * 2, (i) => (n > 2 ? i % 2 : 0));
  if (e.layout === 'inline') return even(n, () => 0);
  if (e.layout === 'V' && n === 2) return [{ at: 0, bank: 0 }, { at: 270 / 720, bank: 1 }];
  if (e.layout === 'V' && n === 4) return [0, 90, 290, 380].map((d, i) => ({ at: d / 720, bank: (i % 2) as 0 | 1 }));
  // Cross-plane: evenly spaced overall, but each bank gets two pulses close together and then a gap.
  if (e.layout === 'V' && n === 8 && !e.flatPlane) return even(8, (i) => [0, 1, 1, 0, 1, 0, 0, 1][i]!);
  if (e.layout === 'flat' && n === 4) return even(4, (i) => [0, 0, 1, 1][i]!);
  return even(n, (i) => i % 2);
}
/** Firings per second. */
export const firingHz = (e: Engine, rpm: number) => (rpm / 120) * firing(e).length;

export interface Design {
  /** Fixed resonances: [Hz, Q, dB]. */
  formants: [number, number, number][];
  /** Low-pass on full throttle at the limiter, Hz. */
  open: number;
  /** Loudness of the second exhaust bank and its lag in crank degrees: this makes the burble. */
  bank: number; lag: number;
  /** Cycle to cycle unevenness, and unevenness between cylinders. */
  rough: number; uneven: number;
  /** Sharpness of the pulses, in degrees of crank. */
  rise: number;
  noise: number;
  /** 0..1, pops when lifting off. */
  crackle: number;
  level: number;
}

const BASE: Record<string, Partial<Design>> = {
  'V8': { formants: [[95, 1.1, 8], [270, 1.4, 5], [1100, 1.2, 2]], open: 5200, bank: 0.5, lag: 9, rough: 0.13, rise: 7, noise: 0.24 },
  'V8F': { formants: [[190, 1.2, 4], [720, 1.3, 6], [2500, 1.3, 6]], open: 9500, bank: 0.82, lag: 3, rough: 0.05, rise: 4, noise: 0.22 },
  'V10': { formants: [[260, 1.1, 3], [980, 1.4, 7], [3000, 1.4, 7]], open: 10500, bank: 0.86, lag: 4, rough: 0.045, rise: 3.5, noise: 0.2 },
  'V12': { formants: [[310, 1, 4], [1250, 1.3, 7], [3500, 1.5, 6]], open: 10500, bank: 0.94, lag: 2, rough: 0.03, rise: 3.5, noise: 0.15 },
  'V6': { formants: [[150, 1.2, 5], [430, 1.5, 6], [1500, 1.2, 3]], open: 6200, bank: 0.7, lag: 6, rough: 0.07, rise: 6, noise: 0.25 },
  'F6': { formants: [[165, 1.3, 4], [520, 1.8, 8], [1700, 1.5, 6]], open: 8200, bank: 0.62, lag: 14, rough: 0.07, rise: 4.5, noise: 0.38 },
  'F4': { formants: [[105, 1.4, 8], [330, 1.5, 6], [1200, 1.2, 2]], open: 5000, bank: 0.45, lag: 26, rough: 0.11, rise: 8, noise: 0.28 },
  'I6': { formants: [[170, 1.2, 4], [560, 1.6, 6], [1900, 1.3, 4]], open: 7600, bank: 1, lag: 0, rough: 0.04, uneven: 0.05, rise: 5, noise: 0.18 },
  'I5': { formants: [[140, 1.3, 5], [470, 1.8, 8], [1500, 1.3, 4]], open: 6500, bank: 1, lag: 0, rough: 0.08, uneven: 0.24, rise: 6, noise: 0.25 },
  'I4': { formants: [[125, 1.3, 5], [400, 1.7, 7], [1650, 1.4, 6]], open: 7000, bank: 1, lag: 0, rough: 0.08, uneven: 0.1, rise: 7, noise: 0.3 },
  'I3': { formants: [[110, 1.3, 5], [350, 1.6, 7], [1300, 1.3, 4]], open: 5500, bank: 1, lag: 0, rough: 0.12, uneven: 0.12, rise: 9, noise: 0.28 },
  'R2': { formants: [[210, 1.3, 4], [850, 1.8, 8], [2700, 1.6, 9]], open: 9500, bank: 0.8, lag: 5, rough: 0.16, uneven: 0.08, rise: 3, noise: 0.45 },
};

/** Which entry of BASE an engine is closest to. */
function family(e: Engine): string {
  if (e.layout === 'rotary') return 'R2';
  if (e.layout === 'flat') return e.cylinders <= 4 ? 'F4' : e.cylinders <= 8 ? 'F6' : 'V12';
  if (e.layout === 'inline') return e.cylinders <= 3 ? 'I3' : e.cylinders === 4 ? 'I4' : e.cylinders === 5 ? 'I5' : 'I6';
  return e.cylinders <= 6 ? 'V6' : e.cylinders <= 8 ? (e.flatPlane ? 'V8F' : 'V8') : e.cylinders <= 10 ? 'V10' : 'V12';
}

/** The character of one car. Two cars with the same engine still differ in pipes, roughness and brightness. */
export function designOf(e: Engine, car: Pick<CarFigures, 'maxRpm' | 'race' | 'class' | 'power' | 'mass'>): Design {
  const vary = (n: number, amount: number) => 1 + (((e.seed * 997 * (n + 1.37)) % 1) - 0.5) * 2 * amount;
  const b = { uneven: 0.04, crackle: 0, level: 1, ...BASE[family(e)] } as Design, sporty = Math.min(1, Math.max(0, (car.power / car.mass - 110) / 160));
  // Turbines smooth and muffle the exhaust; race cars have no silencers.
  const turbo = e.aspiration === 'turbo', race = characterOf(car).race;
  return {
    ...b,
    formants: b.formants.map(([f, q, g], i) => [f * vary(i, 0.13), q * vary(i + 3, 0.15), g * vary(i + 6, 0.2) - (turbo && i === 2 ? 5 : 0) + (race && i === 2 ? 2 : 0)]),
    open: Math.min(13000, b.open * (turbo ? 0.62 : 1) * (race ? 1.25 : 1) * vary(9, 0.1)),
    bank: Math.min(1, b.bank * vary(10, 0.08)), rough: b.rough * (race ? 1.25 : 1), rise: b.rise * (turbo ? 1.7 : 1) * (race ? 0.85 : 1),
    noise: b.noise * (turbo ? 1.25 : 1), crackle: e.layout === 'electric' ? 0 : Math.max(sporty * 0.6, race ? 0.9 : 0) * (turbo ? 1 : 0.8),
    level: race ? 1.12 : 0.92 + sporty * 0.08,
  };
}

/** Repeatable random numbers from 0 to 1. */
export function dice(seed: number) {
  let s = Math.floor(seed * 2 ** 31) | 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 2 ** 32; };
}

export interface Wave { real: Float32Array; imag: Float32Array }
/** Scales a wave to a set loudness so that every engine is equally loud before its own level. */
function balance(w: Wave, rms: number): Wave {
  let sum = 0;
  for (let k = 1; k < w.real.length; k++) sum += (w.real[k]! ** 2 + w.imag[k]! ** 2) / 2;
  const g = rms / Math.sqrt(sum || 1);
  for (let k = 0; k < w.real.length; k++) { w.real[k]! *= g; w.imag[k]! *= g; }
  return w;
}

/** Four engine cycles as Fourier coefficients: one pressure pulse per firing, sharp under load and soft without. */
export function engineWave(e: Engine, d: Design, load: boolean): Wave {
  const w: Wave = { real: new Float32Array(PARTIALS), imag: new Float32Array(PARTIALS) };
  const fires = firing(e), rand = dice(e.seed * 0.9 + 0.05), own = fires.map(() => 1 + (rand() - 0.5) * 2 * d.uneven);
  const rough = d.rough * (load ? 1 : 1.9), events: [at: number, size: number][] = [];
  for (let c = 0; c < CYCLES; c++) fires.forEach((f, i) => events.push([
    (c + f.at + (f.bank * d.lag + (rand() - 0.5) * rough * 14) / 720) / CYCLES,
    own[i]! * (f.bank ? d.bank : 1) * (1 + (rand() - 0.5) * 2 * rough)]));
  // The pulse rises within `rise` degrees and dies away over a share of the gap to the next one.
  const rise = (d.rise * (load ? 1 : 2.4)) / 720, fall = (load ? 0.3 : 0.42) / fires.length;
  for (let k = 1; k < PARTIALS; k++) {
    const h = (2 * Math.PI * k) / CYCLES;
    let re = 0, im = 0;
    for (const [at, size] of events) { const a = 2 * Math.PI * k * at; re += size * Math.cos(a); im -= size * Math.sin(a); }
    // Two first-order lags; together with the high-pass of an open pipe end.
    const a = h * rise, b = h * fall, size = b / Math.sqrt((1 + b * b) * (1 + b * b)) / (1 + a * a), turn = Math.PI / 2 - 2 * Math.atan(b) - 2 * Math.atan(a);
    const c = Math.cos(turn) * size, s = Math.sin(turn) * size;
    w.real[k] = re * c - im * s; w.imag[k] = -(re * s + im * c);
  }
  return balance(w, 0.2);
}

/** An electric motor: a few clean tones, none of them a firing engine. The wave repeats 8 times slower than the motor's field. */
export function motorWave(e: Engine, load: boolean): Wave {
  const w: Wave = { real: new Float32Array(400), imag: new Float32Array(400) }, rand = dice(e.seed * 0.9 + 0.05), gear = 19 + Math.floor(rand() * 7);
  for (const [k, size] of [[8, 1], [gear, 0.55], [gear * 2, 0.2], [48, load ? 0.5 : 0.22], [96, load ? 0.22 : 0.08], [144, 0.06], [3, 0.35]] as const) w.imag[k] = size * (0.8 + rand() * 0.4);
  return balance(w, 0.17);
}

const mix = (a: number, b: number, t: number) => a + (b - a) * Math.min(1, Math.max(0, t));

/** Physics idles every engine alike; near idle, use the car's own figure instead. */
export function soundRpm(e: Engine, maxRpm: number, rpm: number): number {
  const idle = Math.min(1100, maxRpm * 0.15), top = Math.max(e.idle, idle) * 2;
  return rpm >= top ? rpm : mix(e.idle, top, (rpm - idle) / (top - idle));
}

export interface EngineState { rpm: number; throttle: number; speed: number }
/** Everything that changes from frame to frame, in audio units. `far` is the distance to the listener in metres. */
export function engineMix(e: Engine, d: Design, car: { maxRpm: number; topSpeed: number }, s: EngineState, far = 0) {
  const electric = e.layout === 'electric';
  // Electric cars have one gear, whatever the physics does.
  const rpm = electric ? 0 : soundRpm(e, car.maxRpm, s.rpm), revs = electric ? Math.min(1.1, Math.abs(s.speed) / car.topSpeed) : rpm / car.maxRpm, load = Math.min(1, Math.max(0, s.throttle));
  const air = 16000 / (1 + (far / 55) ** 1.3);
  if (electric) return {
    hz: (55 + revs * 1050) / 8, on: load, off: 1 - load, level: d.level * (0.05 + 1.05 * Math.sqrt(revs)) * mix(0.55, 1, load) * Math.min(1, revs * 25 + load), cut: Math.min(air, 9000), noise: 0.1 * revs, breath: 2400, wobble: 3, whistleHz: 0, whine: 0, whineHz: 0,
  };
  const idling = 1 - Math.min(1, Math.max(0, (rpm - e.idle) / e.idle));
  return {
    hz: rpm / 120 / CYCLES, on: load, off: 1 - load,
    level: d.level * mix(0.4, 1, revs) * mix(0.42, 1, load),
    // Pipes open up with revs and throttle; distance takes the top end away.
    cut: Math.min(air, mix(700, d.open, revs ** 1.1) * mix(0.42, 1, load)),
    noise: d.noise * mix(0.3, 1, load) * mix(0.4, 1, revs), breath: mix(500, 2600, revs),
    /** cents of slow drift; engines hunt at idle */
    wobble: 5 + idling * (18 + d.rough * 260),
    whistleHz: mix(2600, 7800, revs ** 0.8) * (0.9 + e.seed * 0.2),
    whine: 0.13 * mix(0.35, 1, load) * revs, whineHz: (rpm / 60) * (10 + Math.round(e.seed * 3)),
  };
}

/** Share of each recording at some rpm: equal power between the two nearest. */
export function blend(marks: number[], rpm: number): number[] {
  const hi = marks.findIndex((m) => m >= rpm);
  if (hi <= 0) return marks.map((_, i) => +(i === (hi < 0 ? marks.length - 1 : 0)));
  const t = (rpm - marks[hi - 1]!) / Math.max(1, marks[hi]! - marks[hi - 1]!);
  return marks.map((_, i) => (i === hi ? Math.sin((t * Math.PI) / 2) : i === hi - 1 ? Math.cos((t * Math.PI) / 2) : 0));
}

/** Folds the end of a recording into its start, so that it loops without a click. */
export function seamless(x: Float32Array, fade: number): Float32Array<ArrayBuffer> {
  const f = Math.min(Math.floor(x.length / 3), fade), n = x.length - f, out = new Float32Array(n);
  out.set(x.subarray(0, n));
  for (let i = 0; i < f; i++) { const t = ((i + 0.5) / f) * (Math.PI / 2); out[i] = x[i]! * Math.sin(t) + x[n + i]! * Math.cos(t); }
  return out;
}
