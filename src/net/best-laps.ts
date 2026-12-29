import { LapTrace } from '../game/lap-trace.ts';
import type { CarChoice, TrackChoice } from '../../shared/protocol.ts';

/** The best lap of whoever plays in this browser, for each track with each car. A car with a setup drives differently and has its own. */
const idOf = (t: TrackChoice, c: CarChoice) => [t.key, t.layout, c.name.toLowerCase(), c.setup ? 'setup' : ''].join('|');
const memory = new Map<string, string>();
let db: Promise<IDBDatabase> | undefined;
const open = () => (db ??= new Promise((ok, fail) => {
  const r = indexedDB.open('raging-browser-gp-laps', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('laps'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
}));
export async function bestLap(track: TrackChoice, car: CarChoice): Promise<LapTrace | null> {
  const id = idOf(track, car);
  const text = memory.get(id) ?? (await open().then((d) => new Promise<unknown>((ok, fail) => { const r = d.transaction('laps').objectStore('laps').get(id); r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); })).catch(() => null));
  return typeof text === 'string' ? LapTrace.parse(text) : null;
}
export async function keepLap(track: TrackChoice, car: CarChoice, lap: LapTrace) {
  const id = idOf(track, car), text = String(lap);
  memory.set(id, text);
  await open().then((d) => { d.transaction('laps', 'readwrite').objectStore('laps').put(text, id); }).catch(() => { /* private window: kept until the page closes */ });
}
