/** When a car was where, so that gaps can be given in seconds instead of metres. */
export class Pace {
  private at: number[] = [];
  private when: number[] = [];
  progress = -Infinity;
  time = 0;
  private done = false;
  /** `progress` in laps, `time` in seconds on a clock all cars share. */
  add(progress: number, time: number, done = false) {
    if (this.done || time < this.time) return;
    this.done = done; // the clock stops at the finish
    this.progress = progress;
    this.time = time;
    // A reset puts a car back: what it drove beyond that point no longer counts.
    while (this.at.length && this.at.at(-1)! > progress) { this.at.pop(); this.when.pop(); }
    if (this.at.at(-1) === progress) return; // standing still, or finished: it got here earlier
    this.at.push(progress);
    this.when.push(time);
    if (this.at.length > 40_000) { this.at.splice(0, 20_000); this.when.splice(0, 20_000); }
  }
  /** When the car passed a point, or null if it started beyond it, has not got there, or that is too long ago. */
  passed(progress: number): number | null {
    const { at, when } = this;
    if (!at.length || progress < at[0]! || progress > at.at(-1)!) return null;
    let lo = 0, hi = at.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (at[m]! < progress) lo = m + 1; else hi = m; }
    if (!lo) return when[0]!;
    return when[lo - 1]! + ((when[lo]! - when[lo - 1]!) * (progress - at[lo - 1]!)) / (at[lo]! - at[lo - 1]!);
  }
}

/** Seconds `other` is behind `me`; negative when ahead. Null until both have been at the same place. */
export function gapTo(me: Pace, other: Pace, laps: number): number | null {
  const end = laps || Infinity, a = Math.min(me.progress, end), b = Math.min(other.progress, end), at = Math.min(a, b);
  if (!Number.isFinite(at)) return null; // one of them has not set off
  // Whoever is behind is there now, however long they have been standing; a finisher crossed the line when they did.
  const time = (p: Pace, own: number) => (own <= at && own < end ? p.time : p.passed(at));
  const mine = time(me, a), theirs = time(other, b);
  return mine === null || theirs === null ? null : theirs - mine;
}

export function gapText(me: Pace, other: Pace, laps: number): string {
  const lead = Math.min(other.progress, laps || Infinity) - Math.min(me.progress, laps || Infinity), n = Math.floor(Math.abs(lead));
  if (n >= 1 && Number.isFinite(n)) return `${lead > 0 ? '−' : '+'}${n} ${n > 1 ? 'laps' : 'lap'}`;
  const g = gapTo(me, other, laps);
  if (g === null) return '';
  // By place, not by sign: a clock that is slightly off must not swap two cars side by side.
  return `${lead > 0 ? '−' : '+'}${Math.max(0, lead > 0 ? -g : g).toFixed(1)}`;
}

/** Against the clock whoever took less time to the same point is ahead, wherever the cars are on the road. */
export const stageGapText = (gap: number | null) => (gap === null ? '' : `${gap < 0 ? '−' : '+'}${Math.abs(gap).toFixed(1)}`);
