import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { CODE_LENGTH, CODE_RE, MAX_MINUTES, MAX_PLAYERS, MAX_QUALIFYING, MODES, PENALTY_SECONDS, RALLY_GAP, SEND_HZ, STATE_BYTES, outlookOf, type CarChoice, type ClientMessage, type LobbyState, type Player, type Result, type ServerMessage, type Settings } from '../shared/protocol.ts';
import { compareRuns } from '../shared/drift.ts';
import { cleanSetup } from '../shared/setup.ts';
import { cleanRuns } from './drift.ts';

export interface Socket { send(data: string | Uint8Array): void; close(): void; buffered(): number }

/** Tuned for real play; tests shorten them. */
export const timing = { reconnectMs: 30_000, gridWaitMs: 60_000, lightsMs: 5_000, finishWaitMs: 90_000 };

interface Member extends Player {
  token: string;
  socket: Socket | null;
  gridded: boolean;
  laps: number;
  best: number | null;
  total: number | null;
  penalty: number;
  /** Points of every finished drift run. */
  runs: number[];
  latest: Uint8Array | null;
  dropTimer?: ReturnType<typeof setTimeout>;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const digest = (s: string) => createHash('sha256').update(s).digest();
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : '');
const KEY_RE = /^(builtin-(car|track)|[0-9a-f]{64})$/;

function cleanCar(c: unknown): CarChoice | null {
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

export class Lobby {
  readonly code: string;
  readonly members: Member[] = [];
  phase: LobbyState['phase'] = 'lobby';
  settings: Settings = { track: { key: 'builtin-track', layout: '', name: 'Starter Raceway' }, mode: 'laps', laps: 3, minutes: 20, qualifying: 0, collisions: true, limits: true, time: 'day', weather: 'clear' };
  private password: Buffer | null;
  private hostId = '';
  private startAt: number | null = null;
  private results: Result[] = [];
  private qualifying = false;
  private heat = 0;
  /** Ids in qualifying order. */
  private order: string[] = [];
  private raceTimer?: ReturnType<typeof setTimeout>;
  private relay?: ReturnType<typeof setInterval>;
  private finishing = false;
  private onEmpty: () => void;

  constructor(code: string, password: string, onEmpty: () => void) {
    this.code = code;
    this.password = password ? digest(password) : null;
    this.onEmpty = onEmpty;
  }
  /** Starting order: as qualified, then whoever did not, in the order they took their places in the lobby. */
  private grid() {
    const at = (m: Member) => { const i = this.order.indexOf(m.id); return i < 0 ? Infinity : i; };
    return [...this.members].sort((a, b) => (at(a) === at(b) ? a.slot - b.slot : at(a) - at(b)));
  }
  passwordOk(p: string) { return !this.password || timingSafeEqual(this.password, digest(p)); }
  get full() { return this.members.length >= MAX_PLAYERS; }
  /** Content the lobby currently needs; only this may be downloaded with a member's token. */
  contentKeys() { return new Set([this.settings.track.key, ...this.members.map((m) => m.car.key)]); }
  memberByToken(token: string) { return this.members.find((m) => m.token.length === token.length && timingSafeEqual(Buffer.from(m.token), Buffer.from(token))); }

  join(socket: Socket, rawName: string, car: CarChoice): Member {
    let slot = 0;
    while (this.members.some((m) => m.slot === slot)) slot++;
    let name = text(rawName, 20) || 'Driver';
    for (let n = 2, base = name; this.members.some((m) => m.name === name); n++) name = `${base} ${n}`;
    const m: Member = {
      id: randomBytes(6).toString('hex'), token: randomBytes(24).toString('hex'), slot, name, car, socket,
      ready: false, connected: true, loading: 0, racing: false, gridded: false, laps: 0, best: null, total: null, latest: null, penalty: 0, runs: [],
    };
    this.members.push(m);
    this.hostId ||= m.id;
    this.greet(m);
    return m;
  }
  resume(socket: Socket, token: string): Member | undefined {
    const m = this.memberByToken(token);
    if (!m) return;
    clearTimeout(m.dropTimer);
    if (m.socket && m.socket !== socket) m.socket.close();
    m.socket = socket;
    m.connected = true;
    this.greet(m);
    return m;
  }
  private greet(m: Member) {
    this.tell(m, { t: 'joined', id: m.id, token: m.token, state: this.state() });
    this.broadcast();
  }
  /** Connection lost: keep the seat for a while so a flaky network does not end someone's race. */
  dropped(m: Member, socket: Socket) {
    if (m.socket !== socket) return;
    m.socket = null;
    m.connected = false;
    m.dropTimer = setTimeout(() => this.remove(m), timing.reconnectMs);
    this.broadcast();
    this.checkGrid();
  }
  remove(m: Member) {
    const i = this.members.indexOf(m);
    if (i < 0) return;
    clearTimeout(m.dropTimer);
    this.members.splice(i, 1);
    if (!this.members.length) { this.stopRace(); this.onEmpty(); return; }
    if (this.hostId === m.id) this.hostId = (this.members.find((x) => x.connected) ?? this.members[0]!).id;
    this.checkGrid();
    this.checkFinished();
    this.broadcast();
  }

  handle(m: Member, msg: ClientMessage) {
    const host = m.id === this.hostId;
    switch (msg.t) {
      case 'settings': {
        const s = cleanSettings(msg.settings);
        if (!host || this.phase !== 'lobby' || !s) return;
        const changed = s.track.key !== this.settings.track.key;
        this.settings = s;
        if (changed) for (const x of this.members) { x.ready = false; x.loading = 0; }
        break;
      }
      case 'car': {
        const car = cleanCar(msg.car);
        if (!car || this.phase === 'race') return;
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
        if (!host || !target || target === m) return;
        this.tell(target, { t: 'error', code: 'kicked', message: 'The host removed you from the lobby' });
        const s = target.socket;
        target.socket = null;
        this.remove(target);
        s?.close();
        return;
      }
      case 'start':
        if (!host || this.phase === 'race') return;
        if (this.phase === 'grid') {
          // Nobody has to say so again, but a late arrival may still be fetching mods.
          if (this.members.every((x) => x.loading >= 1 || !x.connected)) this.startRace(false);
          return;
        }
        if (!this.members.every((x) => x === m || x.ready || !x.connected)) return;
        this.order = [];
        this.startRace(this.settings.qualifying > 0 && this.settings.mode !== 'rally' && this.settings.mode !== 'drift');
        return;
      case 'gridded': m.gridded = true; this.checkGrid(); return;
      case 'lap': {
        const laps = Number(msg.laps), total = Number(msg.total), { best = null, penalty = 0 } = msg;
        if (this.phase !== 'race' || !m.racing || m.total !== null || !(laps > m.laps) || !(total > 0)) return;
        if (best !== null && !(typeof best === 'number' && best > 0)) return;
        // Penalties come in whole steps and are never taken back.
        if (typeof penalty !== 'number' || !Number.isInteger(penalty / PENALTY_SECONDS) || penalty < m.penalty || penalty > 3600) return;
        if (this.settings.mode === 'drift') {
          const runs = laps <= this.settings.laps ? cleanRuns(msg.runs, m.runs, Math.floor(laps), Math.min(total, this.startAt === null ? 0 : (Date.now() - this.startAt) / 1000)) : null;
          if (!runs) return;
          m.runs = runs;
        }
        m.laps = Math.floor(laps);
        m.best = best ?? m.best;
        m.penalty = this.settings.limits && !this.qualifying ? penalty : 0;
        if (msg.finished === true) m.total = total;
        this.checkFinished();
        break;
      }
      case 'back': if (!host || (this.phase !== 'results' && this.phase !== 'grid')) return; this.phase = 'lobby'; this.order = []; break;
      default: return;
    }
    this.broadcast();
  }

  private startRace(qualifying: boolean) {
    this.stopRace();
    this.qualifying = qualifying;
    this.heat++;
    this.phase = 'race';
    this.startAt = null;
    this.results = [];
    for (const m of this.members) Object.assign(m, { racing: m.connected, gridded: false, ready: false, laps: 0, best: null, total: null, latest: null, penalty: 0, runs: [] });
    this.broadcast();
    for (const m of this.members) if (m.racing) this.tell(m, { t: 'race' });
    this.raceTimer = setTimeout(() => this.lightsOn(), timing.gridWaitMs);
    this.relay = setInterval(() => this.flush(), 1000 / SEND_HZ);
  }
  private checkGrid() {
    if (this.phase === 'race' && this.startAt === null && this.members.every((m) => !m.racing || m.gridded || !m.connected)) this.lightsOn();
  }
  private lightsOn() {
    if (this.phase !== 'race' || this.startAt !== null) return;
    clearTimeout(this.raceTimer);
    this.startAt = Date.now() + timing.lightsMs;
    this.broadcast();
  }
  private checkFinished() {
    if (this.phase !== 'race') return;
    const racing = this.members.filter((m) => m.racing);
    if (racing.every((m) => m.total !== null)) return this.finish();
    if (!this.finishing && racing.some((m) => m.total !== null)) {
      this.finishing = true;
      clearTimeout(this.raceTimer);
      this.raceTimer = setTimeout(() => this.finish(), this.finishWait(racing));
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
  private finish() {
    if (this.qualifying) return this.finishQualifying();
    if (this.settings.mode === 'drift') return this.finishDrift();
    const progress = (m: Member) => (m.latest ? new DataView(m.latest.buffer, m.latest.byteOffset).getFloat32(38, true) || 0 : 0);
    const time = (m: Member) => (m.total === null ? null : m.total + m.penalty);
    // Endurance is about distance: a car that stopped on its last lap still beats one that covered less.
    const laps = (a: Member, b: Member) => (this.settings.mode === 'endurance' ? b.laps - a.laps : 0);
    this.results = this.members.filter((m) => m.racing)
      .sort((a, b) => laps(a, b) || (time(a) ?? Infinity) - (time(b) ?? Infinity) || b.laps - a.laps || progress(b) - progress(a))
      .map((m) => ({ id: m.id, name: m.name, car: m.car.name, time: time(m), bestLap: m.best, laps: m.laps, penalty: m.penalty }));
    this.showResults();
  }
  private showResults() {
    this.stopRace();
    this.phase = 'results';
    for (const m of this.members) m.racing = false;
    this.broadcast();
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
    this.broadcast();
  }
  private stopRace() {
    clearTimeout(this.raceTimer);
    clearInterval(this.relay);
    this.finishing = false;
    this.startAt = null;
  }

  /** Newest state wins: a slow client skips frames rather than falling behind. */
  carState(m: Member, data: Uint8Array) {
    if (this.phase === 'race' && m.racing && data.length === STATE_BYTES) m.latest = Uint8Array.from(data);
  }
  private flush() {
    const live = this.members.filter((m) => m.latest && m.connected);
    for (const to of this.members) {
      if (!to.socket || to.socket.buffered() > 64_000) continue;
      const others = live.filter((m) => m !== to);
      if (!others.length) continue;
      const out = new Uint8Array(others.length * (STATE_BYTES + 1));
      others.forEach((m, i) => { out[i * (STATE_BYTES + 1)] = m.slot; out.set(m.latest!, i * (STATE_BYTES + 1) + 1); });
      to.socket.send(out);
    }
  }

  state(): LobbyState {
    return {
      code: this.code, hostId: this.hostId, hasPassword: !!this.password, phase: this.phase, settings: this.settings, startAt: this.startAt, results: this.results,
      qualifying: this.qualifying, heat: this.heat, grid: this.grid().map((m) => m.id),
      players: this.members.map(({ id, slot, name, car, ready, connected, loading, racing, best }) => ({ id, slot, name, car, ready, connected, loading, racing, best })),
    };
  }
  private tell(m: Member, msg: ServerMessage) { m.socket?.send(JSON.stringify(msg)); }
  private broadcast() {
    const data = JSON.stringify({ t: 'state', state: this.state() } satisfies ServerMessage);
    for (const m of this.members) m.socket?.send(data);
  }
}

export class LobbyManager {
  readonly lobbies = new Map<string, Lobby>();
  private attempts = new Map<string, { count: number; since: number }>();

  create(password: string): Lobby {
    let code: string;
    do code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''); while (this.lobbies.has(code));
    const lobby = new Lobby(code, password, () => this.lobbies.delete(code));
    this.lobbies.set(code, lobby);
    return lobby;
  }
  /** Codes are private, so guessing them is throttled per address. */
  private throttled(ip: string, failed: boolean) {
    const now = Date.now();
    if (this.attempts.size > 10_000) this.attempts.clear();
    let a = this.attempts.get(ip);
    if (!a || now - a.since > 60_000) this.attempts.set(ip, (a = { count: 0, since: now }));
    if (failed) a.count++;
    return a.count > 15;
  }

  connect(socket: Socket, ip: string) {
    let lobby: Lobby | undefined, member: Member | undefined;
    const fail = (code: Extract<ServerMessage, { t: 'error' }>['code'], message: string) => socket.send(JSON.stringify({ t: 'error', code, message } satisfies ServerMessage));
    const enter = (msg: ClientMessage & { t: 'create' | 'join' | 'resume' }) => {
      if (msg.t === 'create') {
        const car = cleanCar(msg.car);
        if (!car) return fail('bad-request', 'Invalid car');
        if (this.lobbies.size >= 2000) return fail('full', 'The server is full. Try again later');
        lobby = this.create(text(msg.password, 64));
        member = lobby.join(socket, msg.name, car);
        return;
      }
      if (this.throttled(ip, false)) return fail('slow-down', 'Too many attempts. Wait a minute and try again');
      const code = text(msg.code, 10).toUpperCase(), found = CODE_RE.test(code) ? this.lobbies.get(code) : undefined;
      if (msg.t === 'resume') {
        member = found?.resume(socket, text(msg.token, 100));
        if (!member) { this.throttled(ip, true); return fail('expired', 'You are no longer in that lobby'); }
        lobby = found;
        return;
      }
      if (!found) { this.throttled(ip, true); return fail('not-found', 'No lobby has that code'); }
      if (!found.passwordOk(text(msg.password, 64))) { this.throttled(ip, true); return fail('password', msg.password ? 'Wrong password' : 'This lobby needs a password'); }
      const car = cleanCar(msg.car);
      if (!car) return fail('bad-request', 'Invalid car');
      if (found.full) return fail('full', `That lobby is full (${MAX_PLAYERS} drivers)`);
      lobby = found;
      member = found.join(socket, msg.name, car);
    };
    return {
      text(raw: string) {
        let msg: ClientMessage;
        try { msg = JSON.parse(raw); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'ping') return socket.send(JSON.stringify({ t: 'pong', at: Number(msg.at), now: Date.now() } satisfies ServerMessage));
        if (!member) { if (msg.t === 'create' || msg.t === 'join' || msg.t === 'resume') enter(msg); return; }
        if (msg.t === 'leave') { lobby!.remove(member); member = lobby = undefined; return; }
        if (lobby!.members.includes(member)) lobby!.handle(member, msg);
      },
      binary(data: Uint8Array) { if (member) lobby!.carState(member, data); },
      close() { if (member) lobby!.dropped(member, socket); },
    };
  }
}
