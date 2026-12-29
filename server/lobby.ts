import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { MAX_MINUTES, MAX_PLAYERS, MAX_QUALIFYING, MODES, PENALTY_SECONDS, RALLY_GAP, outlookOf, type CarChoice, type ClientMessage, type LobbyState, type Player, type Result, type Settings } from '../shared/protocol.ts';
import { compareRuns } from '../shared/drift.ts';
import { cleanSetup } from '../shared/setup.ts';
import { cleanRuns } from './drift.ts';

/** Tuned for real play; tests shorten them. */
export const timing = { reconnectMs: 30_000, gridWaitMs: 60_000, lightsMs: 5_000, finishWaitMs: 90_000 };

export interface Member extends Player {
  token: string;
  /** The connection that holds this seat, and when it is over at the latest if nobody gets to say so. */
  conn: string | null;
  until: number | null;
  /** When an empty seat is given up. */
  dropAt: number | null;
  gridded: boolean;
  laps: number;
  best: number | null;
  total: number | null;
  penalty: number;
  /** Points of every finished drift run. */
  runs: number[];
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : '');
const KEY_RE = /^(builtin-(car|track)|[0-9a-f]{64})$/;

export function cleanCar(c: unknown): CarChoice | null {
  const v = c as CarChoice | undefined;
  if (!v || typeof v.key !== 'string' || !KEY_RE.test(v.key)) return null;
  return { key: v.key, name: text(v.name, 80) || 'Car', skin: v.skin ? text(v.skin, 120) : undefined, setup: cleanSetup(v.setup) ?? undefined };
}
function cleanSettings(s: unknown): Settings | null {
  const v = s as Settings | undefined;
  if (!v?.track || typeof v.track.key !== 'string' || !KEY_RE.test(v.track.key)) return null;
  const laps = Math.round(Number(v.laps)), minutes = Math.round(Number(v.minutes)), qualifying = Math.round(Number(v.qualifying));
  return {
    track: { key: v.track.key, layout: text(v.track.layout, 120), name: text(v.track.name, 80) || 'Track' },
    mode: MODES.includes(v.mode) ? v.mode : 'laps', laps: laps >= 1 && laps <= 99 ? laps : 3, minutes: minutes >= 1 && minutes <= MAX_MINUTES ? minutes : 20,
    qualifying: qualifying >= 1 && qualifying <= MAX_QUALIFYING ? qualifying : 0, collisions: v.collisions !== false, limits: v.limits !== false, ...outlookOf(v),
  };
}

/**
 * The rules of one lobby. Everything in it is plain data, deadlines included, so that it can be written
 * down and carried on by another copy of the server. See rooms.ts for who is connected and who hears what.
 */
export class Lobby {
  code: string;
  members: Member[] = [];
  phase: LobbyState['phase'] = 'lobby';
  settings: Settings = { track: { key: 'builtin-track', layout: '', name: 'Starter Raceway' }, mode: 'laps', laps: 3, minutes: 20, qualifying: 0, collisions: true, limits: true, time: 'day', weather: 'clear' };
  hostId = '';
  private password: string | null;
  private startAt: number | null = null;
  private results: Result[] = [];
  private qualifying = false;
  heat = 0;
  /** Ids in qualifying order. */
  private order: string[] = [];
  /** When waiting for the grid, or for the last drivers, is over. */
  private raceAt: number | null = null;
  private finishing = false;

  constructor(code: string, password: string) {
    this.code = code;
    this.password = password ? digest(password) : null;
  }
  static from(saved: string): Lobby { return Object.assign(new Lobby('', ''), JSON.parse(saved)); }

  /** The next moment something happens by itself. */
  get deadline() { return Math.min(this.raceAt ?? Infinity, ...this.members.map((m) => Math.min(m.dropAt ?? Infinity, m.until ?? Infinity))); }
  /** Does what is overdue; false when nothing was. `progress` says how far round someone is. */
  due(now: number, progress: (id: string) => number): boolean {
    let any = false;
    for (const m of [...this.members]) {
      if (m.until !== null && m.until <= now) { this.dropped(m, m.conn!); any = true; }
      if (m.dropAt !== null && m.dropAt <= now) { this.remove(m); any = true; }
    }
    if (this.raceAt !== null && this.raceAt <= now) { this.finishing ? this.finish(progress) : this.lightsOn(); any = true; }
    return any;
  }
  /** Starting order: as qualified, then whoever did not, in the order they took their places in the lobby. */
  private grid() {
    const at = (m: Member) => { const i = this.order.indexOf(m.id); return i < 0 ? Infinity : i; };
    return [...this.members].sort((a, b) => (at(a) === at(b) ? a.slot - b.slot : at(a) - at(b)));
  }
  passwordOk(p: string) { return !this.password || same(this.password, digest(p)); }
  get full() { return this.members.length >= MAX_PLAYERS; }
  /** Content the lobby currently needs; only this may be downloaded with a member's token. */
  contentKeys() { return new Set([this.settings.track.key, ...this.members.map((m) => m.car.key)]); }
  memberByToken(token: string) { return this.members.find((m) => same(m.token, token)); }

  join(conn: string, until: number | null, rawName: string, car: CarChoice): Member {
    let slot = 0;
    while (this.members.some((m) => m.slot === slot)) slot++;
    let name = text(rawName, 20) || 'Driver';
    for (let n = 2, base = name; this.members.some((m) => m.name === name); n++) name = `${base} ${n}`;
    const m: Member = {
      id: randomBytes(6).toString('hex'), token: randomBytes(24).toString('hex'), slot, name, car, conn, until, dropAt: null,
      ready: false, connected: true, loading: 0, racing: false, gridded: false, laps: 0, best: null, total: null, penalty: 0, runs: [],
    };
    this.members.push(m);
    this.hostId ||= m.id;
    return m;
  }
  resume(conn: string, until: number | null, token: string): Member | undefined {
    const m = this.memberByToken(token);
    return m && Object.assign(m, { conn, until, dropAt: null, connected: true });
  }
  /** Connection lost: keep the seat for a while so a flaky network does not end someone's race. */
  dropped(m: Member, conn: string): boolean {
    if (m.conn !== conn) return false;
    Object.assign(m, { conn: null, until: null, dropAt: Date.now() + timing.reconnectMs, connected: false });
    this.checkGrid();
    return true;
  }
  remove(m: Member) {
    const i = this.members.indexOf(m);
    if (i < 0) return;
    this.members.splice(i, 1);
    if (!this.members.length) return;
    if (this.hostId === m.id) this.hostId = (this.members.find((x) => x.connected) ?? this.members[0]!).id;
    this.checkGrid();
    this.checkFinished();
  }

  /** Says whether anything changed. */
  handle(m: Member, msg: ClientMessage): boolean {
    const host = m.id === this.hostId;
    switch (msg.t) {
      case 'settings': {
        const s = cleanSettings(msg.settings);
        if (!host || this.phase !== 'lobby' || !s) return false;
        const changed = s.track.key !== this.settings.track.key;
        this.settings = s;
        if (changed) for (const x of this.members) { x.ready = false; x.loading = 0; }
        break;
      }
      case 'car': {
        const car = cleanCar(msg.car);
        if (!car || this.phase === 'race') return false;
        const other = car.key !== m.car.key;
        if (other) for (const x of this.members) x.loading = 0;
        // Qualified in another car, or in one that drove differently: to the back.
        if (other || JSON.stringify(car.setup) !== JSON.stringify(m.car.setup)) this.order = this.order.filter((id) => id !== m.id);
        m.car = car;
        m.ready = false;
        break;
      }
      case 'ready': m.ready = msg.ready === true; break;
      case 'loading': m.loading = Math.min(1, Math.max(0, Number(msg.value) || 0)); break;
      case 'kick': {
        const target = this.members.find((x) => x.id === msg.id);
        if (!host || !target || target === m) return false;
        this.remove(target);
        break;
      }
      case 'start':
        if (!host || this.phase === 'race') return false;
        if (this.phase === 'grid') {
          // Nobody has to say so again, but a late arrival may still be fetching mods.
          if (!this.members.every((x) => x.loading >= 1 || !x.connected)) return false;
          this.startRace(false);
          break;
        }
        if (!this.members.every((x) => x === m || x.ready || !x.connected)) return false;
        this.order = [];
        this.startRace(this.settings.qualifying > 0 && this.settings.mode !== 'rally' && this.settings.mode !== 'drift');
        break;
      case 'gridded': m.gridded = true; this.checkGrid(); break;
      case 'lap': {
        const laps = Number(msg.laps), total = Number(msg.total), { best = null, penalty = 0 } = msg;
        if (this.phase !== 'race' || !m.racing || m.total !== null || !(laps > m.laps) || !(total > 0)) return false;
        if (best !== null && !(typeof best === 'number' && best > 0)) return false;
        // Penalties come in whole steps and are never taken back.
        if (typeof penalty !== 'number' || !Number.isInteger(penalty / PENALTY_SECONDS) || penalty < m.penalty || penalty > 3600) return false;
        if (this.settings.mode === 'drift') {
          const runs = laps <= this.settings.laps ? cleanRuns(msg.runs, m.runs, Math.floor(laps), Math.min(total, this.startAt === null ? 0 : (Date.now() - this.startAt) / 1000)) : null;
          if (!runs) return false;
          m.runs = runs;
        }
        m.laps = Math.floor(laps);
        m.best = best ?? m.best;
        m.penalty = this.settings.limits && !this.qualifying ? penalty : 0;
        if (msg.finished === true) m.total = total;
        this.checkFinished();
        break;
      }
      case 'back': if (!host || (this.phase !== 'results' && this.phase !== 'grid')) return false; this.phase = 'lobby'; this.order = []; break;
      default: return false;
    }
    return true;
  }

  private startRace(qualifying: boolean) {
    this.stopRace();
    this.qualifying = qualifying;
    this.heat++;
    this.phase = 'race';
    this.startAt = null;
    this.results = [];
    for (const m of this.members) Object.assign(m, { racing: m.connected, gridded: false, ready: false, laps: 0, best: null, total: null, penalty: 0, runs: [] });
    this.raceAt = Date.now() + timing.gridWaitMs;
  }
  private checkGrid() {
    if (this.phase === 'race' && this.startAt === null && this.members.every((m) => !m.racing || m.gridded || !m.connected)) this.lightsOn();
  }
  private lightsOn() {
    if (this.phase !== 'race' || this.startAt !== null) return;
    if (!this.finishing) this.raceAt = null;
    this.startAt = Date.now() + timing.lightsMs;
  }
  private checkFinished() {
    if (this.phase !== 'race') return;
    const racing = this.members.filter((m) => m.racing);
    if (racing.every((m) => m.total !== null)) return this.finish();
    if (!this.finishing && racing.some((m) => m.total !== null)) {
      this.finishing = true;
      this.raceAt = Date.now() + this.finishWait(racing);
    }
  }
  /** How long the others get once the first driver has finished, in ms. */
  private finishWait(racing: Member[]) {
    const { mode } = this.settings, usual = timing.finishWaitMs;
    // The last to set off may still be waiting for their turn, and stages spread people out.
    if (mode === 'rally') return usual * 2 + RALLY_GAP * 1000 * (racing.length - 1);
    if (mode !== 'endurance' && mode !== 'drift' && !this.qualifying) return usual;
    // Everyone gets to complete the lap they are on, however long the track is.
    const lap = Math.max(...racing.map((m) => m.best ?? 0), ...racing.map((m) => (m.total ? m.total / m.laps : 0)));
    return Math.max(usual, Math.min(30 * 60, lap * 1.5) * 1000);
  }
  private finish(progress: (id: string) => number = () => 0) {
    if (this.qualifying) return this.finishQualifying();
    if (this.settings.mode === 'drift') return this.finishDrift();
    const time = (m: Member) => (m.total === null ? null : m.total + m.penalty);
    // Endurance is about distance: a car that stopped on its last lap still beats one that covered less.
    const laps = (a: Member, b: Member) => (this.settings.mode === 'endurance' ? b.laps - a.laps : 0);
    this.results = this.members.filter((m) => m.racing)
      .sort((a, b) => laps(a, b) || (time(a) ?? Infinity) - (time(b) ?? Infinity) || b.laps - a.laps || progress(b.id) - progress(a.id))
      .map((m) => ({ id: m.id, name: m.name, car: m.car.name, time: time(m), bestLap: m.best, laps: m.laps, penalty: m.penalty }));
    this.showResults();
  }
  private showResults() {
    this.stopRace();
    this.phase = 'results';
    for (const m of this.members) m.racing = false;
  }
  private finishDrift() {
    // Whoever ran out of time keeps the runs they finished. If every run is level, whoever was done first.
    this.results = this.members.filter((m) => m.racing).sort((a, b) => compareRuns(a.runs, b.runs) || (a.total ?? 1e9) - (b.total ?? 1e9))
      .map((m) => ({ id: m.id, name: m.name, car: m.car.name, time: m.total, bestLap: null, laps: m.laps, penalty: 0, runs: m.runs }));
    this.showResults();
  }
  private finishQualifying() {
    // Without a valid lap you start behind those who have one.
    const racing = this.members.filter((m) => m.racing).sort((a, b) => (a.best ?? Infinity) === (b.best ?? Infinity) ? a.slot - b.slot : (a.best ?? Infinity) - (b.best ?? Infinity));
    this.order = racing.map((m) => m.id);
    this.results = racing.map((m) => ({ id: m.id, name: m.name, car: m.car.name, time: m.total, bestLap: m.best, laps: m.laps, penalty: 0 }));
    this.stopRace();
    this.phase = 'grid';
    this.qualifying = false;
    for (const m of this.members) m.racing = false;
  }
  private stopRace() {
    this.raceAt = null;
    this.finishing = false;
    this.startAt = null;
  }

  state(): LobbyState {
    return {
      code: this.code, hostId: this.hostId, hasPassword: !!this.password, phase: this.phase, settings: this.settings, startAt: this.startAt, results: this.results,
      qualifying: this.qualifying, heat: this.heat, grid: this.grid().map((m) => m.id),
      players: this.members.map(({ id, slot, name, car, ready, connected, loading, racing, best }) => ({ id, slot, name, car, ready, connected, loading, racing, best })),
    };
  }
}
