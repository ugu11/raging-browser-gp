import type { Format, TrackChoice } from '../../shared/protocol.ts';

/** Drifting alone: run after run until the driver has had enough. */
export const DRIFT_ALONE: Format = { mode: 'drift', laps: 0, minutes: 0, qualifying: 0 };

const STORE = 'rbgp-drift', id = (t: TrackChoice) => `${t.key}|${t.layout}`;
function all(): Record<string, number> {
  try { const v: unknown = JSON.parse(localStorage.getItem(STORE) ?? '{}'); return v && typeof v === 'object' ? v as Record<string, number> : {}; } catch { return {}; }
}
/** The best run on a track by whoever plays in this browser. */
export function bestRun(t: TrackChoice): number | null { const v = all()[id(t)]; return Number.isFinite(v) ? v! : null; }
export function saveRun(t: TrackChoice, points: number) {
  if (points <= (bestRun(t) ?? 0)) return;
  try { localStorage.setItem(STORE, JSON.stringify({ ...all(), [id(t)]: points })); } catch { /* private window */ }
}
