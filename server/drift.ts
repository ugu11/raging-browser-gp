import { MAX_RATE } from '../shared/drift.ts';

/** Seconds the clocks of a browser and the server may be apart. */
const SLACK = 5;

/**
 * The points of every run so far, or null if they cannot be right: a run that was scored before may not change, and
 * nobody scores faster than the rules allow in the time that has passed. Pages from before there was drifting send no
 * points and get none.
 */
export function cleanRuns(sent: unknown, before: readonly number[], count: number, seconds: number): number[] | null {
  if (sent === undefined) return [...before, ...Array<number>(Math.max(0, count - before.length)).fill(0)];
  if (!Array.isArray(sent) || sent.length !== count || !sent.every((p) => Number.isSafeInteger(p) && p >= 0) || before.some((p, i) => sent[i] !== p)) return null;
  return sent.reduce((a, b) => a + b, 0) <= MAX_RATE * (Math.max(0, seconds) + SLACK) ? sent : null;
}
