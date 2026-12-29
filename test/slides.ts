// Prints how well each kind of car slides on tarmac with keys: node test/slides.ts
import * as THREE from 'three';
import type { CarClass } from '../src/ac/class.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { CarPhysics, STEP, type Controls } from '../src/game/physics.ts';
import { flat, launch, shape, slideOf, until } from './bench.ts';

const DEG = 180 / Math.PI, ground = flat();
const CARS: Record<CarClass, [CarSpecs, wheelbase: number]> = {
  road: [{ mass: 1100, power: 97e3, topSpeed: 55, drive: 'FWD', gears: 5, maxRpm: 6800 }, 2.5],
  sports: [{ mass: 1280, power: 260e3, topSpeed: 70, drive: 'RWD', gears: 6, maxRpm: 7500 }, 2.56],
  gt: [{ mass: 1300, power: 395e3, topSpeed: 78, drive: 'RWD', gears: 6, maxRpm: 8000 }, 2.7],
  prototype: [{ mass: 930, power: 447e3, topSpeed: 91, drive: 'RWD', gears: 6, maxRpm: 9000 }, 2.95],
  formula: [{ mass: 740, power: 634e3, topSpeed: 94, drive: 'RWD', gears: 8, maxRpm: 12000 }, 3.4],
};
const make = (kind: CarClass, drive: CarSpecs['drive'], more: Partial<CarSpecs> = {}) => {
  const [specs, wb] = CARS[kind], c = new CarPhysics(shape(wb), { ...specs, class: kind, drive, ...more }, ground);
  c.place(new THREE.Vector3(), 0);
  return c;
};
type Start = 'handbrake' | 'power' | 'lift';
/** Turns in to the left; ends with the tail out, if it comes out. */
function enter(c: CarPhysics, how: Start, v: number, pull: number, each: () => void) {
  launch(c, v);
  until(c, { steer: 1, throttle: how === 'lift' ? 1 : 0 }, () => false, how === 'handbrake' ? 0.2 : 0.6, each);
  if (how === 'handbrake') until(c, { steer: 1, handbrake: true }, () => false, pull, each);
  if (how === 'power') until(c, { steer: 1, throttle: 1 }, () => false, 0.8, each);
  if (how === 'lift') until(c, { steer: 1 }, () => false, 0.6, each);
}
/** Seconds of the longest slide past an angle, gaps under a fifth of a second not counting. */
const longest = (a: number[], deg: number) => { let best = 0, from = -1, last = -1e9; a.forEach((x, i) => { if (Math.abs(x) < deg) return; if (i - last > 0.2 / STEP) from = i; last = i; best = Math.max(best, (last - from) * STEP); }); return best; };

/** Keeps a left-hand slide going: full throttle, a key either way to hold the angle, and perhaps a dab of handbrake. */
function hold(c: CarPhysics, want: number, dab: number, seconds: number, each: () => void) {
  let hand = 0, rest = 0;
  for (let t = 0; t < seconds && c.velocity.length() > 6; t += STEP) {
    const a = -slideOf(c) * DEG;
    rest -= STEP; hand -= STEP;
    if (dab && a < want * 0.6 && rest <= 0) { hand = dab; rest = dab + 0.35; }
    c.step({ throttle: hand > 0 ? 0 : 1, brake: 0, steer: a > want + 4 ? -1 : 1, handbrake: hand > 0 } satisfies Controls);
    each();
  }
}
if (process.argv[1]?.endsWith('slides.ts')) {
  const rows: Record<string, object> = {};
  for (const kind of Object.keys(CARS) as CarClass[]) for (const drive of ['RWD', 'AWD', 'FWD'] as const) {
    const row: Record<string, string> = {};
    for (const how of ['handbrake', 'power', 'lift'] as const) {
      // The best over speeds and lengths of pull that a player would find by trying.
      let best = { most: 0, v: 0, s8: 0, s12: 0 };
      for (const v of [14, 18, 22, 28, 34]) for (const pull of how === 'handbrake' ? [0.3, 0.5, 0.7] : [0]) {
        const c = make(kind, drive), a: number[] = [], note = () => a.push(slideOf(c) * DEG);
        enter(c, how, v, pull, note);
        until(c, { steer: 1, throttle: 1 }, () => c.velocity.length() < 5, 3, note);
        const most = Math.max(...a.map(Math.abs)), s8 = longest(a, 8), s12 = longest(a, 12);
        if (most < 80 && s8 + most / 100 > best.s8 + best.most / 100) best = { most, v, s8, s12 };
      }
      row[how] = `${best.most.toFixed(0)}° ${best.s8.toFixed(1)}s>8° ${best.s12.toFixed(1)}s>12° @${(best.v * 3.6).toFixed(0)}`;
    }
    for (const dab of [0, 0.25]) {
      let best = { s: 0, mean: 0, v: 0, end: 0 };
      for (const v of [16, 22, 28]) for (const pull of [0.3, 0.5]) for (const want of [15, 25, 35]) {
        const c = make(kind, drive), a: number[] = [], note = () => a.push(slideOf(c) * DEG);
        enter(c, 'handbrake', v, pull, note);
        hold(c, want, dab, 6, note);
        const s = longest(a, 10), on = a.filter((x) => Math.abs(x) > 10);
        if (Math.max(...a.map(Math.abs)) < 80 && s > best.s) best = { s, mean: on.reduce((x, y) => x + Math.abs(y), 0) / on.length, v, end: c.velocity.length() };
      }
      row[dab ? 'hold+dabs' : 'hold'] = `${best.s.toFixed(1)}s>10° ø${best.mean.toFixed(0)}° ${(best.v * 3.6).toFixed(0)}→${(best.end * 3.6).toFixed(0)}`;
    }
    // Two corners the opposite way: how long the nose is within 8 degrees between them.
    let link = { gap: 9, peak: 0 };
    for (const v of [22, 28, 34]) for (const pull of [0.3, 0.5]) for (const first of [0.4, 0.8, 1.2]) for (const flick of [0.2, 0.4]) {
      const c = make(kind, drive), a: number[] = [], note = () => a.push(slideOf(c) * DEG);
      enter(c, 'handbrake', v, pull, note);
      until(c, { steer: 1, throttle: 1 }, () => false, first, note);
      until(c, { steer: -1 }, () => false, flick, note);
      until(c, { steer: -1, handbrake: true }, () => false, pull, note);
      until(c, { steer: -1, throttle: 1 }, () => false, 1, note);
      const out = a.findLastIndex((x, i) => x < -10 && a.slice(i).some((y) => y > 10)), back = a.findIndex((x, i) => i > out && x > 10), peak = Math.max(...a);
      if (out > 0 && back > 0 && Math.max(...a.map(Math.abs)) < 80 && (back - out) * STEP < link.gap) link = { gap: (back - out) * STEP, peak };
    }
    row.link = link.gap === 9 ? 'no' : `${link.gap.toFixed(2)}s, then ${link.peak.toFixed(0)}°`;
    rows[`${kind} ${drive}`] = row;
  }
  console.table(rows);
}
