import { BOARD_ROWS, type BoardRow, type CarRecord, type Records as Overview, type TrackRecord } from '../shared/accounts.ts';
import { boardOf, bestTimes, boardPath, carBoardOf } from './accounts.ts';
import type { Fields, Firestore } from './firestore.ts';

/** Firestore charges for each document read, so there is an end to what one look at the page can cost. */
const MAX_TRACKS = 200, MAX_CAR_BOARDS = 2000, AT_ONCE = 10;
/** Times this server writes show at once, through `saved` and `removed`. This is for changes made by hand, and for those of other servers. */
const KEEP_MS = 3600_000, KEEP_SHARED_MS = 120_000;

interface TrackBoard { track: string; layout: string; name: string; best?: Promise<{ rows: BoardRow[]; total: number }> }
interface CarBoard { board: string; car: string; best?: Promise<BoardRow | undefined> }
interface Known { tracks: Map<string, TrackBoard>; cars: Map<string, CarBoard>; more: boolean }

async function each<T>(list: T[], what: (v: T) => Promise<unknown>) {
  const left = list.values();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (const v of left) await what(v); }));
}
/** Asks once however many are waiting, and again after a failure. */
function once<T>(at: { best?: Promise<T> }, read: () => Promise<T>): Promise<T> {
  if (!at.best) { const p = read(); at.best = p; p.catch(() => { if (at.best === p) at.best = undefined; }); }
  return at.best;
}

/** The record of every track, and of every car on every track. Remembered here, and only read again where something changed. */
export class Records {
  private db: Firestore;
  private known: { until: number; is: Promise<Known> } | null = null;
  private keep: number;
  constructor(db: Firestore, several = false) { this.db = db; this.keep = several ? KEEP_SHARED_MS : KEEP_MS; }

  private load(): Promise<Known> {
    if (this.known && this.known.until > Date.now()) return this.known.is;
    const read = async (): Promise<Known> => {
      const [boards, cars] = await Promise.all([this.db.lowest('', 'boards', 'name', MAX_TRACKS + 1), this.db.lowest('', 'carboards', 'name', MAX_CAR_BOARDS)]);
      const known: Known = { tracks: new Map(), cars: new Map(), more: boards.length > MAX_TRACKS };
      for (const b of boards.slice(0, MAX_TRACKS)) add(known, b);
      for (const c of cars) add(known, c, String(c.car));
      return known;
    };
    const mine = { until: Date.now() + this.keep, is: read() };
    this.known = mine;
    mine.is.catch(() => { if (this.known === mine) this.known = null; });
    return mine.is;
  }
  /** New entries take the place of the old, so that a read which began before the change cannot fill them. */
  private change(what: (k: Known) => void) { void this.known?.is.then(what, () => {}); }
  saved(track: Fields, car: string) { this.change((k) => { add(k, track); add(k, track, car); }); }
  removed(boards: string[]) {
    this.change(({ tracks, cars }) => {
      for (const id of boards) for (const m of [tracks, cars] as Map<string, TrackBoard | CarBoard>[]) { const b = m.get(id); if (b) m.set(id, { ...b, best: undefined }); }
    });
  }

  private times(id: string, t: TrackBoard) {
    return once(t, async () => {
      const rows = await bestTimes(this.db, id, BOARD_ROWS);
      return { rows, total: rows.length < BOARD_ROWS ? rows.length : await this.db.count(boardPath(id), 'times') };
    });
  }
  private top(id: string, c: CarBoard) { return once(c, async () => (await bestTimes(this.db, id, 1))[0]); }
  /** Every track somebody has a time on. */
  private async tracks(known: Known) {
    const found: { id: string; t: TrackBoard; rows: BoardRow[]; total: number }[] = [];
    await each([...known.tracks], async ([id, t]) => { const { rows, total } = await this.times(id, t); if (rows.length) found.push({ id, t, rows, total }); });
    return found.sort((a, b) => a.t.name.localeCompare(b.t.name, 'en', { numeric: true, sensitivity: 'base' }) || a.t.layout.localeCompare(b.t.layout) || (a.id < b.id ? -1 : 1));
  }

  async all(): Promise<Overview> {
    const known = await this.load(), tracks = await this.tracks(known), names = new Map<string, string>(), on = new Map(tracks.map((t) => [t.id, new Set<string>()]));
    for (const { id, rows } of tracks) for (const { car } of rows) if (car) { const key = car.toLowerCase(); on.get(id)!.add(key); if (!names.has(key)) names.set(key, car); }
    // Boards of cars outlive their times. Only cars that no track's own board vouches for need a look.
    const unsure = new Map<string, [string, CarBoard][]>();
    for (const [id, c] of known.cars) {
      const key = c.car.toLowerCase();
      if (!on.has(c.board)) continue;
      if (!names.has(key)) unsure.set(key, [...(unsure.get(key) ?? []), [id, c]]);
      on.get(c.board)!.add(key);
    }
    await each([...unsure], async ([key, boards]) => { for (const [id, c] of boards) if (await this.top(id, c)) return void names.set(key, c.car); });
    const cars = [...names].sort((a, b) => a[1].localeCompare(b[1], 'en', { numeric: true, sensitivity: 'base' })), at = new Map(cars.map(([key], i) => [key, i]));
    return {
      tracks: tracks.map(({ id, t, rows, total }): TrackRecord => ({ track: t.track, layout: t.layout, name: t.name, best: rows[0]!, drivers: total, cars: [...on.get(id)!].flatMap((key) => at.get(key) ?? []).sort((a, b) => a - b) })),
      cars: cars.map(([, name]) => name), more: known.more,
    };
  }
  /** Where a car has been driven, and its best lap there. */
  async of(car: string): Promise<CarRecord[]> {
    const known = await this.load(), tracks = await this.tracks(known), best = new Map<string, BoardRow>(), key = car.toLowerCase();
    await each(tracks, async ({ id, t, rows }) => {
      const own = carBoardOf(t.track, t.layout, car), c = known.cars.get(own), top = c && (await this.top(own, c));
      // Times from before cars had boards of their own are only on the one for everybody.
      const older = rows.find((r) => r.car.toLowerCase() === key), first = top && older ? (older.time < top.time ? older : top) : top ?? older;
      if (first) best.set(id, first);
    });
    return tracks.flatMap(({ id, t }) => { const b = best.get(id); return b ? [{ track: t.track, layout: t.layout, name: t.name, best: b }] : []; });
  }
}

function add({ tracks, cars }: Known, b: Fields, car?: string) {
  const track = String(b.track), layout = String(b.layout), board = boardOf(track, layout);
  if (car === undefined) tracks.set(board, { track, layout, name: String(b.name) });
  else cars.set(carBoardOf(track, layout, car), { board, car });
}
