/**
 * How the owner of a car has set it up. A car with one drives with slides that follow from what the car is; without one
 * it drives as before. Whatever is left out stays as the car has it.
 */
export interface Setup {
  /** Grip of the rear tyres as a share of what they had. */
  rear?: number;
  /** How far the differential locks, 0 open to 1 welded. */
  diff?: number;
  /** Front camber, degrees, leaning in below zero. */
  camber?: number;
  /** Rear toe, degrees, pointing in above zero. */
  toe?: number;
  /** How far the front wheels turn, degrees. */
  lock?: number;
  /** Engine power as a share of what it had. */
  power?: number;
}
export const SETUP_LIMITS: Record<keyof Setup, [lo: number, hi: number]> = { rear: [0.8, 1.1], diff: [0, 1], camber: [-8, 0], toe: [-0.5, 0.5], lock: [20, 65], power: [0.7, 1.6] };

/** Only known figures, within their limits. Null where there is no setup at all. */
export function cleanSetup(v: unknown): Setup | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Setup = {};
  for (const [k, [lo, hi]] of Object.entries(SETUP_LIMITS) as [keyof Setup, [number, number]][]) {
    const n = (v as Setup)[k];
    if (typeof n === 'number' && Number.isFinite(n)) out[k] = Math.min(hi, Math.max(lo, n));
  }
  return out;
}
/** Whether anything differs from how the car came. */
export const isTuned = (s: Setup | null | undefined) => !!s && Object.keys(s).length > 0;
