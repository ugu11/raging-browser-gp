import type { CarSpecs } from './pack.ts';

/** What kind of car it is decides how it handles wherever the mod does not say. */
export type CarClass = 'road' | 'sports' | 'gt' | 'prototype' | 'formula';

export interface Character {
  label: string;
  /** Built for racing: slicks, no silencer, quick shifts, and wings that suffer behind another car. */
  race: boolean;
  /** Tyre friction. Left out for cars on road tyres, where it follows from power to weight. */
  grip?: number;
  /** Newtons of downforce per (m/s)². */
  wings: number;
  /** W/kg from which a car of this class carries all of that; weaker ones have smaller wings. */
  full: number;
  /** Slip angle at which the tyres hold best, degrees. */
  peak: number;
  /** Yaw inertia per kg (m²) at the usual weight (kg) and wheelbase (m). */
  yaw: number; mass: number; wheelbase: number;
  /** Height of the centre of gravity, metres. Left out where it follows from the body. */
  cg?: number;
  /** Degrees the body leans per g, and the most it does: sideways, then under braking and power. */
  roll: [number, number]; dive: [number, number];
  /** Braking force as a share of what the tyres could take, and the front axle's part of it. */
  brakes: number; brakeFront: number;
  /** Engine braking at full revs in top gear, m/s². */
  coast: number;
  /** Seconds without drive while changing up. */
  shift: number;
}

export const CLASSES: Record<CarClass, Character> = {
  road: { label: 'Road car', race: false, wings: 0.06, full: 1, peak: 9, yaw: 1.85, mass: 1300, wheelbase: 2.6, roll: [4, 5.5], dive: [1.8, 2.4], brakes: 0.9, brakeFront: 0.74, coast: 0.7, shift: 0.2 },
  sports: { label: 'Sports car', race: false, wings: 0.25, full: 1, peak: 8.6, yaw: 1.85, mass: 1300, wheelbase: 2.6, roll: [3.1, 4.5], dive: [1.4, 1.9], brakes: 0.92, brakeFront: 0.68, coast: 0.8, shift: 0.13 },
  gt: { label: 'GT or touring race car', race: true, grip: 1.55, wings: 2, full: 280, peak: 8.2, yaw: 1.95, mass: 1300, wheelbase: 2.7, cg: 0.38, roll: [0.7, 1.5], dive: [0.55, 1], brakes: 0.86, brakeFront: 0.66, coast: 1, shift: 0.06 },
  prototype: { label: 'Prototype', race: true, grip: 1.6, wings: 3.5, full: 420, peak: 7, yaw: 1.5, mass: 950, wheelbase: 3, cg: 0.3, roll: [0.38, 1.1], dive: [0.35, 0.7], brakes: 0.9, brakeFront: 0.62, coast: 1.3, shift: 0.05 },
  formula: { label: 'Formula car', race: true, grip: 1.7, wings: 4.6, full: 650, peak: 6.2, yaw: 1.2, mass: 720, wheelbase: 3.3, cg: 0.28, roll: [0.22, 0.9], dive: [0.2, 0.6], brakes: 0.88, brakeFront: 0.61, coast: 2, shift: 0.04 },
};
export const isClass = (v: unknown): v is CarClass => typeof v === 'string' && Object.hasOwn(CLASSES, v);

/** What a mod says about itself. */
export interface Words { id?: string; name?: string; tags?: string; class?: string; year?: number; /** Its weight is a guess. */ unweighed?: boolean }
type Figures = Pick<CarSpecs, 'mass' | 'power'> & Partial<Pick<CarSpecs, 'class' | 'race' | 'grip'>>;

const FORMULA = /\b(?:formula|f[1-4]|f3000|gp[23]|single.?seaters?|open.?wheel(?:er|ers|s)?|indy ?cars?|monoposto)\b/;
const PROTOTYPE = /\b(?:lmp\w*|lmdh|lmh|gtp|dpi|prototypes?|group ?c)\b/;
const RALLY = /\b(?:wrc|rally\w*|group ?b)\b/;
const GT = /\b(?:gt[1-4]|gt[35]00|gte|gtlm|gt-?m|f1 gtr|dtm|tcr|[bw]tcc|wtcr|(?:super ?)?touring ?cars?|nascar|stock ?cars?)\b/;
const RACE = /\b(?:race|racing|race ?cars?|motorsports?|wec|elms|imsa)\b/;
/** Porsche sells road cars called GT3, GT4 and GT2; the ones for racing add something to the name. */
const PORSCHE = /\b(?:porsche|911|99[1267]|cayman)\b.*\bgt[234]\b/, PORSCHE_RACE = /\b(?:cup|rsr|clubsport|gt[234] ?r|evo)\b/;

/**
 * The class of a car. Cars imported before there were classes only know whether they are race cars
 * (`race`), so what is missing comes from the name and then from weight and power.
 */
export function classOf(car: Figures, says: Words = {}): CarClass {
  if (isClass(car.class)) return car.class;
  const plain = (s = '') => s.toLowerCase().replace(/[_#]+/g, ' '), name = `${plain(says.name)} | ${plain(says.id)}`, kind = plain(says.class), all = `${name} | ${plain(says.tags)} | ${kind}`;
  const ratio = car.power / car.mass, upTo = (kg: number) => says.unweighed || car.mass <= kg;
  const everyday: CarClass = ratio >= 140 ? 'sports' : 'road', street = /\b(?:street|road)\b/.test(kind) || car.race === false;
  if (car.race === false) return everyday;
  // Race cars from before wings slide about on narrow tyres.
  const year = says.year ?? Number(/\b19\d\d\b/.exec(all)?.[0] ?? 2000), winged = (c: CarClass): CarClass => (year > 1900 && year < 1968 ? 'sports' : c);
  // The weight tells a McLaren F1 or a drift car from Formula Drift from the real thing.
  if (FORMULA.test(all) && upTo(950)) return winged('formula');
  if (PROTOTYPE.test(all) && upTo(1250)) return winged('prototype');
  if (/\bhypercar\b/.test(all) && !street && car.mass <= 1120) return 'prototype'; // also what people call a very fast road car
  if (RALLY.test(all)) return ratio >= 110 ? 'sports' : 'road';
  if (PORSCHE.test(name) && !PORSCHE_RACE.test(name) && !/\brac/.test(kind)) return everyday;
  const race = car.race || (!street && (GT.test(all) || RACE.test(all) || /\btouring\b(?<!grand touring)/.test(`${plain(says.tags)} ${kind}`) || (car.grip ?? 0) >= 1.5));
  if (race && GT.test(all)) return winged('gt');
  if (!street && !says.unweighed) {
    if (car.mass <= 850 && ratio >= (race ? 400 : 500)) return winged('formula');
    if (car.mass <= 1120 && ratio >= 440) return winged('prototype');
  }
  return race && ratio >= 130 ? winged('gt') : everyday;
}
export const characterOf = (car: Figures): Character => CLASSES[classOf(car)];

const within = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** The figures of a class fitted to one car, with the mod's own where it has them. */
export function handlingOf(car: CarSpecs, wheelbase: number) {
  const c = characterOf(car), ratio = car.power / car.mass, front = car.frontWeight ?? (car.drive === 'FWD' ? 0.6 : car.drive === 'AWD' ? 0.54 : 0.48);
  /** What the mod says, as far from the usual as its class allows. Racing cars stay close to each other. */
  const near = (v: number | undefined, usual: number, road: [number, number], raced: number) => (v === undefined ? usual : c.race ? within(v, usual * (1 - raced), usual * (1 + raced)) : within(v, ...road));
  // Mods can shade the character of their class, not leave it.
  const box = car.yawInertia ? within(car.yawInertia, c.yaw * 0.85, c.yaw * 1.15) : c.yaw * within(wheelbase / c.wheelbase, 0.75, 1.3);
  return {
    ...c,
    grip: within(car.grip ?? c.grip ?? within(1.1 + ratio / 1200, 1.15, 1.4), 0.9, 1.8),
    /** m/s² per (m/s)²: the same wing presses a heavy car down less. Very light cars carry smaller ones. */
    downforce: near(car.aero?.[0], c.wings * within(ratio / c.full, 0.35, 1), [0, 1.5], 0.12) / Math.max(car.mass, c.mass * 0.75),
    /** Front axle's part of the downforce. Too much there would let the tail go at speed. */
    aeroFront: car.aero && within(car.aero[1], front - (c.race ? 0.04 : 0.2), front + (c.race ? 0.01 : 0.03)),
    /** Front axle's part of the weight that moves across. */
    rollFront: car.rollFront === undefined ? undefined : c.race ? within(car.rollFront, front - 0.03, front + 0.05) : within(car.rollFront, 0.38, 0.68),
    /** See `loadGrip`. Undefined for the usual tyres. */
    loadGrip: car.loadGrip === undefined ? undefined : c.race ? within(car.loadGrip, 0.89, 0.93) : within(car.loadGrip, 0.72, 0.96),
    falloff: car.falloff === undefined ? undefined : c.race ? within(car.falloff, 0.8, 0.86) : within(car.falloff, 0.72, 0.97),
    spring: car.spring && ([c.race ? within(car.spring[0], 11, 14) : within(car.spring[0], 7, 26), within(car.spring[1], c.race ? 0.6 : 0.4, c.race ? 0.8 : 1)] as const),
    // Beside those of its class, so that the most it leans changes along with it.
    lean: ([c.roll[0], c.dive[0]] as const).map((usual, i) => near(car.lean?.[i], usual, [usual * 0.4, usual * 1.7], 0.2) / usual) as [number, number],
    /** What says how this one car behaves comes from its mod, so the driver's help should not hide it. */
    known: car.rollFront !== undefined && car.loadGrip !== undefined,
    /** radians */
    peak: (within(car.peakSlip ?? c.peak, c.peak - 1, c.peak + 1) * Math.PI) / 180,
    // More than bare physics says: a heavy car should feel it.
    yaw: box * within(car.mass / c.mass, 0.6, 2) ** 0.5,
    brakes: near(car.brakes, c.brakes, [0.75, 1], 0.03),
    brakeFront: within(car.brakeFront ?? c.brakeFront, c.brakeFront - 0.08, c.brakeFront + 0.08),
    coast: within(car.coast ?? c.coast, c.coast * 0.6, c.coast * 1.5),
    shift: within(car.shift ?? c.shift, c.shift * 0.5, Math.min(0.25, c.shift * 2)),
    /** Part of an engine's power that waits for its turbo. */
    lag: within(car.turbo ? car.turbo / (1 + car.turbo) : 0.28, 0.15, 0.45),
  };
}
