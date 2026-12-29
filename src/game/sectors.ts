import type { Track } from '../ac/track.ts';
import { MAX_SECTORS } from '../../shared/accounts.ts';
import { clock, type Hud } from './hud.ts';
import type { LapTrace } from './lap-trace.ts';
import type { LapTracker } from './tracker.ts';

/** Purple: faster than anyone on record. Green: the driver's own best. Yellow: slower than that. */
export type Tone = 'purple' | 'green' | 'yellow';
export interface Cell { /** Whole milliseconds. */ time: number; tone: Tone | null; /** Milliseconds lost to the driver's best. */ gap: number }

/** Metres a timing object may be from the racing line, and the least of the lap a sector may take. */
const NEAR = 40, SHORTEST = 0.05;
/** Seconds that a finished lap stays up. */
const KEEP = 6;
/** Progress is counted in laps, so whole laps cost it its last digits. */
const EPS = 1e-9;

/** Shares of the lap at which one sector ends and the next begins. Null where the lap cannot be split. */
export function sectorLines({ spline, startS, gates }: Pick<Track, 'spline' | 'startS' | 'gates'>): number[] | null {
  const n = gates.length, some = n > 1 && n <= MAX_SECTORS;
  // Without a racing line the car is only ever known to be at one of the gates.
  if (!spline) return some ? gates.slice(1).map((_, i) => (i + 1) / n) : null;
  if (some) {
    const at = gates.map(({ left, right }) => spline.locate((left.x + right.x) / 2, (left.y + right.y) / 2, (left.z + right.z) / 2));
    const lines = at.slice(1).map(({ s }) => spline.wrap(s - startS) / spline.length);
    if (at.every((g) => g.distance < NEAR) && [...lines, 1].every((l, i) => l - (lines[i - 1] ?? 0) >= SHORTEST)) return lines;
  }
  return [1 / 3, 2 / 3];
}
/** Times of the sectors from the moments at which they ended. */
const split = (ends: readonly number[]) => ends.map((t, i) => t - (ends[i - 1] ?? 0));

/** Times each sector of each lap and compares it with the best ones. */
export class Sectors {
  readonly lines: number[];
  /** Sectors of the last finished lap, in whole milliseconds that add up to its time. */
  lap: number[] = [];
  private coarse: boolean;
  /** Best of the driver and of anyone on record. */
  private own: number[] | null = null;
  private record: number[] | null = null;
  /** The lap being driven: when each sector ended, in milliseconds, and how it went. */
  private ends: number[] = [];
  private cells: Cell[] = [];
  private done: { cells: Cell[]; valid: boolean; at: number } | null = null;
  private start = 0;
  private part = 0;
  private time = 0;

  constructor(track: Track, lines: number[]) { this.lines = lines; this.coarse = !track.spline; }

  /** The best sectors on the leaderboard. Ignored when they were split in another way. */
  setRecord(sectors: number[] | undefined) { if (sectors?.length === this.lines.length + 1) this.record = sectors; }
  /** The driver's best lap from another day. */
  remember(lap: LapTrace) {
    // Between two gates a recorded lap only says roughly where the car was; and laps from this session are known better.
    const total = Math.round(lap.time * 1000);
    if (this.coarse || total === this.lap.reduce((a, b) => a + b, 0)) return;
    const times = split([...this.lines.map((l) => Math.round((lap.timeAt(l) ?? 0) * 1000)), total]);
    if (times.every((t) => t > 0)) this.improve(times);
  }
  private improve(times: number[]) { this.own = times.map((t, i) => Math.min(t, this.own?.[i] ?? Infinity)); }

  private end(ms: number) {
    const i = this.ends.length, time = ms - (this.ends[i - 1] ?? 0), own = this.own?.[i] ?? Infinity, record = this.record?.[i];
    this.ends.push(ms);
    this.cells.push({ time, tone: time > own ? 'yellow' : record !== undefined && time < record ? 'purple' : 'green', gap: time - own });
    this.done = null;
  }
  /** After every step of the lap tracker, with the lap time if that step completed one. */
  step(tracker: LapTracker, time: number, lap: number | null) {
    const { lines, ends } = this, part = lap !== null ? 1 : tracker.progress - tracker.laps;
    if (tracker.timed && (lap !== null || !tracker.finished)) {
      if (lap === null) this.start = tracker.lapStart;
      // Put back to before a line, by a reset or for a shortcut: only the next crossing counts.
      while (ends.length && part < lines[ends.length - 1]! - EPS) { ends.pop(); this.cells.pop(); }
      while (ends.length < lines.length && part >= lines[ends.length]! - EPS) {
        // Passing a gate shows in the progress one step later.
        const f = this.coarse ? 0 : Math.min(1, Math.max(0, (lines[ends.length]! - this.part) / (part - this.part || 1)));
        this.end(Math.round((this.time + (time - this.time) * f - this.start) * 1000));
      }
      if (lap !== null) {
        this.end(Math.round(lap * 1000));
        const valid = tracker.lapsValid.at(-1)!;
        this.lap = split(ends);
        if (valid && this.lap.every((t) => t > 0)) this.improve(this.lap);
        this.done = { cells: this.cells, valid, at: time };
        this.ends = []; this.cells = [];
      }
    }
    this.part = tracker.progress - tracker.laps;
    this.time = time;
  }
  /** What to show now: the lap being driven, or the last one until a moment into the next. */
  shown(tracker: LapTracker, time: number): Cell[] {
    const last = this.done && (tracker.finished || time - this.done.at < KEEP) ? this.done : null;
    const { cells, valid } = last ?? { cells: this.cells, valid: tracker.lapValid };
    return valid ? cells : cells.map((c) => ({ ...c, tone: null }));
  }
}

const seconds = (ms: number) => (ms < 60_000 ? (ms / 1000).toFixed(3) : clock(ms / 1000));
const SAID: Record<Tone, string> = { purple: 'fastest of anyone', green: 'your best', yellow: 'slower than your best' };

/** A cell for each sector below the lap times. Each also says in letters what its colour means. */
export class SectorBar {
  private items: HTMLElement[];
  private last: string[] = [];
  constructor(hud: Hud, count: number) {
    const bar = document.createElement('ol');
    bar.className = 'sectors';
    bar.style.setProperty('--n', String(count === 4 ? 2 : Math.min(3, count)));
    this.items = Array.from({ length: count }, () => document.createElement('li'));
    for (const li of this.items) li.setAttribute('role', 'img');
    bar.append(...this.items);
    hud.el.querySelector('.timing')!.append(bar);
  }
  show(cells: Cell[]) {
    this.items.forEach((li, i) => {
      const c = cells[i], key = c ? `${c.time}${c.tone}${c.gap}` : '';
      if (this.last[i] === key) return;
      this.last[i] = key;
      const tag = c?.tone === 'purple' ? 'REC' : c?.tone === 'green' ? 'PB' : c?.tone === 'yellow' ? `+${(c.gap / 1000).toFixed(c.gap < 10_000 ? 3 : 0)}` : '';
      const name = document.createElement('span'), time = document.createElement('b');
      name.textContent = `S${i + 1} ${tag}`; time.textContent = c ? seconds(c.time) : '–';
      li.replaceChildren(name, time);
      li.dataset.tone = c?.tone ?? '';
      li.setAttribute('aria-label', `Sector ${i + 1}${c ? `, ${seconds(c.time)}${c.tone ? `, ${SAID[c.tone]}` : ', lap invalid'}` : ', no time yet'}`);
    });
  }
}
