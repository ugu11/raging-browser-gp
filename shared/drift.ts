/** The most a driver can score per second: full angle and speed, in a zone, on the highest multiplier. The server turns away more. */
export const ZONE = 2, MAX_MULTIPLIER = 5, BASE_RATE = 250;
export const MAX_RATE = BASE_RATE * ZONE * MAX_MULTIPLIER;

/** Below zero when `a` belongs in front of `b`: the best run counts, then the second best, and so on. Driving fewer runs is no better than scoring nothing in them. */
export function compareRuns(a: readonly number[], b: readonly number[]) {
  const best = (r: readonly number[]) => [...r].sort((x, y) => y - x), x = best(a), y = best(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return (y[i] ?? -1) - (x[i] ?? -1);
  return 0;
}
