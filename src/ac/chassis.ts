import type { CarSpecs } from './pack.ts';
import { characterOf } from './class.ts';
import { lookUp, num, parseLut, vec, type Ini } from './text.ts';

/** The files of a mod's data folder that say how its chassis behaves. */
export interface Data { suspension: Ini; /** The front one of the set it starts on. */ tyre?: Ini[string]; brakes: Ini; aero: Ini; engine: Ini; /** Text of another file there. */ table: (name: string) => Promise<string | undefined> }

const G = 9.81, AIR = 1.225;
const fits = (v: number, lo: number, hi: number) => (v >= lo && v <= hi ? v : undefined);

/**
 * What wings, springs, bars, dampers, tyres, brakes and turbo add up to, in the few figures the game's physics can use.
 * Anything missing or out of the ordinary is left out, and the car then gets what is usual for its class.
 */
export async function readChassis(d: Data, car: CarSpecs): Promise<Partial<CarSpecs>> {
  const { mass } = car, front = car.frontWeight ?? 0.5, height = car.cgHeight ?? 0.5, ft = d.tyre;
  const S = d.suspension, wheelbase = fits(num(S.BASIC?.WHEELBASE) ?? 0, 1.5, 4.5) ?? 2.6;
  const out: Partial<CarSpecs> = {};

  const axle = (k: 'FRONT' | 'REAR', share: number) => {
    const s = S[k], hub = num(s?.HUB_MASS) ?? 40, rate = num(s?.SPRING_RATE) ?? 0, damp = ((num(s?.DAMP_BUMP) ?? 0) + (num(s?.DAMP_REBOUND) ?? 0)) / 2;
    // The hubs hang on the springs' other end. A third spring shares the load, but does nothing in a corner.
    const carried = Math.max(50, (mass * share - hub * 2) / 2), heave = (num(S[`HEAVE_${k}`]?.SPRING_RATE) ?? 0) / 2;
    return { rate: rate + heave, carried, damp, across: (rate / 2 + (num(S.ARB?.[k]) ?? 0)) * (fits(num(s?.TRACK) ?? 0, 1, 2.3) ?? 1.5) ** 2 };
  };
  const f = axle('FRONT', front), r = axle('REAR', 1 - front);
  if (f.rate > 5e3 && r.rate > 5e3) {
    const stiff = f.rate + r.rate, own = Math.sqrt(stiff / (f.carried + r.carried)), damping = (f.damp + r.damp) / (2 * Math.sqrt(stiff * (f.carried + r.carried)));
    if (fits(own, 5, 60) && fits(damping, 0.1, 3)) out.spring = [own, damping];
    // Part of the weight moves across through the suspension arms, whatever the springs.
    if (f.across > 1e3 && r.across > 1e3) {
      out.rollFront = 0.3 * front + 0.7 * (f.across / (f.across + r.across));
      const arm = 0.7 * mass * G * height, along = 2 * (f.rate * ((1 - front) * wheelbase) ** 2 + r.rate * (front * wheelbase) ** 2);
      out.lean = [arm / (f.across + r.across), arm / along].map((a) => (a * 180) / Math.PI) as [number, number];
    }
  }

  const less = fits(num(ft?.LS_EXPY) ?? 0, 0.5, 1), level = fits(num(ft?.FALLOFF_LEVEL) ?? 0, 0.5, 1);
  if (less) out.loadGrip = less;
  if (level) out.falloff = level;
  // Friction is given for one load. What counts is the load this car puts on it.
  const at = fits(num(ft?.FZ0) ?? 0, 500, 12000);
  const most = characterOf(car).race ? 0.03 : 0.12;
  if (less && at && car.grip) out.grip = Math.min(1.8, Math.max(0.9, car.grip * Math.min(1 + most, Math.max(1 - most, ((mass * G) / 4 / at) ** (less - 1)))));

  const torque = num(d.brakes.DATA?.MAX_TORQUE), radius = fits(num(ft?.RADIUS) ?? 0, 0.15, 0.6) ?? 0.32;
  // Shared between the axles, and the same for both wheels of one.
  if (torque) { const share = fits((2 * torque) / radius / (mass * G * (out.grip ?? car.grip ?? 1.3)), 0.3, 6); if (share) out.brakes = share; }

  let spool: CarSpecs['spool'], strongest = 0;
  for (const [k, t] of Object.entries(d.engine)) {
    const bar = Math.min(num(t.MAX_BOOST) ?? 0, num(t.WASTEGATE) || 9), rpm = num(t.REFERENCE_RPM) ?? 0, lag = num(t.LAG_UP) ?? 0;
    // The lag is what is left of the gap after a 333rd of a second.
    if (/^TURBO_\d+$/.test(k) && bar > strongest && rpm > 500 && lag > 0.5 && lag < 1) { strongest = bar; spool = [rpm, fits(num(t.GAMMA) ?? 0, 0.3, 6) ?? 1, (1 - lag) * 333]; }
  }
  if (spool) out.spool = spool;
  const aero = await wings(d, height, front, wheelbase);
  if (aero) out.aero = aero;
  return out;
}

/** All wings together at the angle they come at, or nothing when one of them cannot be read. */
async function wings({ aero, table }: Data, height: number, front: number, wheelbase: number): Promise<CarSpecs['aero']> {
  let down = 0, ahead = 0, any = false;
  for (const [k, w] of Object.entries(aero)) {
    if (!/^WING_\d+$/.test(k)) continue;
    any = true;
    const area = (num(w.CHORD) ?? 0) * (num(w.SPAN) ?? 0), gain = num(w.CL_GAIN) ?? 1;
    if (!area || !gain || !w.LUT_AOA_CL) continue;
    const read = async (name: string) => parseLut((await table(name)) ?? '');
    const lift = await read(w.LUT_AOA_CL), near = w.LUT_GH_CL ? await read(w.LUT_GH_CL) : [], [, y = 0, z = 0] = vec(w.POSITION);
    if (!lift.length) return undefined;
    const force = 0.5 * AIR * area * gain * lookUp(lift, num(w.ANGLE) ?? 0) * (near.length ? lookUp(near, Math.max(0, height + y)) : 1);
    down += force;
    ahead += force * (z / wheelbase + front);
  }
  if (!any || !Number.isFinite(down) || down > 40) return undefined;
  // Many road cars lift a little. The game leaves those without wings.
  return down < 0.02 ? [0, front] : [down, Math.min(1, Math.max(0, ahead / down))];
}

/** Peak-normalised power by revs from the torque in power.lut, for mods whose description has no curve. */
export async function readPower({ engine, table }: Data): Promise<CarSpecs['powerCurve']> {
  const torque = parseLut((await table(engine.HEADER?.POWER_CURVE ?? 'power.lut')) ?? '').filter(([r, t]) => r >= 0 && t >= 0);
  const turbos = Object.entries(engine).filter(([k]) => /^TURBO_\d+$/.test(k)).map(([, t]) => ({ bar: Math.min(num(t.MAX_BOOST) ?? 0, num(t.WASTEGATE) || 9), rpm: num(t.REFERENCE_RPM) || 1, gamma: num(t.GAMMA) ?? 1 }));
  const power = torque.map(([r, t]) => [r, r * t * (1 + turbos.reduce((s, b) => s + b.bar * Math.min(1, (r / b.rpm) ** b.gamma), 0))] as [number, number]), peak = Math.max(0, ...power.map((p) => p[1]));
  return power.length >= 4 && peak > 0 ? power.map(([r, w]) => [r, w / peak]) : undefined;
}
