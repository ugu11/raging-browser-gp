import { randomInt, randomUUID } from 'node:crypto';
import { CODE_LENGTH, CODE_RE, MAX_PLAYERS, SEND_HZ, STATE_BYTES, type ClientMessage, type ServerMessage } from '../shared/protocol.ts';
import { cleanCar, Lobby, text, type Member } from './lobby.ts';

export interface Socket { send(data: string | Uint8Array): void; close(): void; buffered(): number }
/** One lobby as saved: a number that goes up with every change, and null once it is gone. */
export interface Saved { version: number; lobby: string | null }
/** Keeps lobbies where several copies of the server can reach them. See redis.ts. */
export interface Shared {
  read(code: string): Promise<Saved>;
  /** Saves unless somebody else did since `version`; gives what is there now. */
  swap(code: string, version: number, lobby: string | null): Promise<Saved & { done: boolean }>;
  /** Calls back for every change, and for cars driven elsewhere, until told to stop. */
  follow(code: string, changed: (s: Saved) => void, cars: (data: Uint8Array) => void): Promise<() => void>;
  cars(code: string, data: Uint8Array): void;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', RECORD = STATE_BYTES + 1;
/** Cars cross between servers at half the rate: rivals are drawn from predictions, and hosted stores limit what they take. */
const SHARE_EVERY = 2, REREAD_MS = 15_000;

interface Seat { socket: Socket; conn: string; /** version last told */ seen: number; heat: number }
/** A lobby as far as this server is concerned: who is connected here, and the newest it knows of the lobby. */
interface Room {
  code: string; lobby: Lobby | null; version: number;
  seats: Map<string, Seat>;
  latest: Map<string, Uint8Array>;
  heat: number;
  queue: Promise<unknown>;
  timer?: ReturnType<typeof setTimeout>; relay?: ReturnType<typeof setInterval>; reread?: ReturnType<typeof setInterval>;
  leave?: () => void;
}
/** Changes the lobby it is given and returns it, or a new one; undefined leaves things as they are. May run again when another server was quicker. */
type Edit = (l: Lobby | null) => Lobby | null | undefined;

export class LobbyManager {
  /** Lobbies with someone connected to this server. */
  readonly rooms = new Map<string, Room>();
  private attempts = new Map<string, { count: number; since: number }>();
  private shared: Shared | undefined;
  private lifetime: number | undefined;

  /** `lifetime`: ms after which the host ends every connection, if it does. */
  constructor(shared?: Shared, lifetime?: number) { this.shared = shared; this.lifetime = lifetime; }

  /** The lobby with this code, wherever its drivers are connected. */
  find(code: string): Lobby | null | Promise<Lobby | null> {
    const here = this.rooms.get(code)?.lobby;
    if (here || !this.shared || !CODE_RE.test(code)) return here ?? null;
    return this.shared.read(code).then((s) => (s.lobby === null ? null : Lobby.from(s.lobby)));
  }

  private room(code: string): Room {
    let r = this.rooms.get(code);
    if (!r) this.rooms.set(code, (r = { code, lobby: null, version: 0, seats: new Map(), latest: new Map(), heat: 0, queue: Promise.resolve() }));
    return r;
  }
  /** At once when this is the only server. Otherwise one after the other, each on top of what the other servers did. */
  private change(code: string, edit: Edit, saved: () => void = () => {}, failed: () => void = () => {}) {
    const r = this.room(code), progress = (id: string) => { const s = r.latest.get(id); return s ? new DataView(s.buffer, s.byteOffset).getFloat32(38, true) || 0 : 0; };
    const run = (l: Lobby | null): Lobby | null | undefined => {
      const late = l?.due(Date.now(), progress), before = l?.members.length ? l : null, after = edit(before);
      if (after === undefined) return late ? before : undefined;
      return after?.members.length ? after : null;
    };
    if (!this.shared) {
      const next = run(r.lobby);
      if (next !== undefined) { r.lobby = next; r.version++; }
      saved();
      return this.settle(r);
    }
    const shared = this.shared;
    const attempt = async () => {
      if (!r.leave) {
        const leave = await shared.follow(code, (s) => this.heard(r, s), (d) => this.carsFrom(r, d));
        try { Object.assign(r, take(await shared.read(code))); } catch (e) { leave(); throw e; }
        r.leave = leave;
        // Messages can get lost, and a lobby nobody reads is forgotten.
        r.reread = setInterval(() => void shared.read(code).then((s) => this.heard(r, s), () => {}), REREAD_MS);
      }
      for (;;) {
        const next = run(r.lobby && Lobby.from(JSON.stringify(r.lobby)));
        if (next === undefined) break;
        const s = await shared.swap(code, r.version, next && JSON.stringify(next));
        if (s.version > r.version) Object.assign(r, take(s));
        // Its count starts again when a lobby has been forgotten.
        else if (!s.done) Object.assign(r, take(await shared.read(code)));
        if (s.done) break;
      }
    };
    r.queue = r.queue.then(attempt).then(saved, (e) => { console.error('Lobby store:', (e as Error).message); failed(); }).then(() => this.settle(r));
  }
  private heard(r: Room, s: Saved) {
    if (s.version <= r.version) return;
    Object.assign(r, take(s));
    this.settle(r);
  }

  /** Brings everyone connected here up to date, and sees to it that deadlines are met. */
  private settle(r: Room) {
    const l = r.lobby, state = l && l.state(), say = (s: Seat, m: ServerMessage) => s.socket.send(JSON.stringify(m));
    if (l && l.heat !== r.heat) { r.heat = l.heat; r.latest.clear(); }
    for (const [id, seat] of r.seats) {
      const m = l?.members.find((x) => x.id === id);
      if (m?.conn === seat.conn) {
        if (seat.seen < 0) { seat.heat = m.racing ? l!.heat : -1; say(seat, { t: 'joined', id, token: m.token, state: state!, renew: this.lifetime && this.lifetime * 0.8 }); }
        else if (seat.seen !== r.version) say(seat, { t: 'state', state: state! });
        seat.seen = r.version;
        if (l!.phase === 'race' && m.racing && seat.heat !== l!.heat) { seat.heat = l!.heat; say(seat, { t: 'race' }); }
        continue;
      }
      r.seats.delete(id);
      // Still a member: the driver is back on another connection, so this one is of no use.
      if (!m) say(seat, { t: 'error', code: 'kicked', message: 'The host removed you from the lobby' });
      seat.socket.close();
    }
    clearTimeout(r.timer);
    if (l && l.deadline < Infinity) {
      // Whichever server gets there first does it for all; the others then find nothing left to do.
      const wait = Math.max(this.shared ? 50 + Math.random() * 100 : 0, l.deadline - Date.now());
      r.timer = setTimeout(() => this.change(r.code, () => undefined), Math.min(wait, 2 ** 31 - 1));
    }
    const racing = l?.phase === 'race' && r.seats.size > 0;
    if (racing && !r.relay) { let n = 0; r.relay = setInterval(() => this.flush(r, ++n), 1000 / SEND_HZ); }
    if (!racing && r.relay) { clearInterval(r.relay); r.relay = undefined; }
    // Without a shared store, a lobby waits here for drivers who lost their connection.
    if (this.shared ? !r.seats.size : !l) this.forget(r);
  }
  private forget(r: Room) {
    const tidy = () => { clearTimeout(r.timer); clearInterval(r.reread); r.leave?.(); r.leave = undefined; this.rooms.delete(r.code); };
    if (!this.shared) return tidy();
    const last = r.queue; // someone may be on their way in
    void last.then(() => { if (!r.seats.size && r.queue === last && this.rooms.get(r.code) === r) tidy(); });
  }

  /** Newest state wins: a slow client skips frames rather than falling behind. */
  private flush(r: Room, n: number) {
    const live = r.lobby!.members.filter((m) => m.connected && r.latest.has(m.id));
    const records = (list: Member[]) => { const out = new Uint8Array(list.length * RECORD); list.forEach((m, i) => { out[i * RECORD] = m.slot; out.set(r.latest.get(m.id)!, i * RECORD + 1); }); return out; };
    for (const [id, { socket }] of r.seats) {
      if (socket.buffered() > 64_000) continue;
      const others = live.filter((m) => m.id !== id);
      if (others.length) socket.send(records(others));
    }
    if (!this.shared || n % SHARE_EVERY || !r.lobby!.members.some((m) => m.connected && !r.seats.has(m.id))) return;
    const mine = live.filter((m) => r.seats.has(m.id));
    if (mine.length) this.shared.cars(r.code, Buffer.concat([Buffer.of(r.heat & 255), records(mine)]));
  }
  private carsFrom(r: Room, data: Uint8Array) {
    if (data[0] !== (r.heat & 255)) return;
    for (let o = 1; o + RECORD <= data.length; o += RECORD) {
      const m = r.lobby?.members.find((x) => x.slot === data[o]);
      if (m?.racing && !r.seats.has(m.id)) r.latest.set(m.id, Uint8Array.from(data.subarray(o + 1, o + RECORD)));
    }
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
    const conn = randomUUID(), until = () => (this.lifetime ? Date.now() + this.lifetime + 30_000 : null);
    let at: { code: string; id: string } | undefined, entering = false, gone = false;
    const fail = (code: Extract<ServerMessage, { t: 'error' }>['code'], message: string) => socket.send(JSON.stringify({ t: 'error', code, message } satisfies ServerMessage));
    const enter = (msg: ClientMessage & { t: 'create' | 'join' | 'resume' }) => {
      const code = msg.t === 'create' ? Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('') : text(msg.code, 10).toUpperCase();
      const car = msg.t === 'resume' ? null : cleanCar(msg.car);
      let id = '', refused: Parameters<typeof fail> | undefined, guessed = false;
      const refuse = (...why: Parameters<typeof fail>): undefined => { refused = why; };
      const wrong = (...why: Parameters<typeof fail>): undefined => { guessed = true; refused = why; };
      if (msg.t !== 'create' && this.throttled(ip, false)) return fail('slow-down', 'Too many attempts. Wait a minute and try again');
      if (msg.t === 'create' && !car) return fail('bad-request', 'Invalid car');
      if (msg.t === 'create' && this.rooms.size >= 2000) return fail('full', 'The server is full. Try again later');
      const edit: Edit = (l) => {
        refused = undefined; guessed = false; id = '';
        if (msg.t === 'create') {
          if (l) return undefined;
          l = new Lobby(code, text(msg.password, 64));
        } else if (msg.t === 'resume') {
          id = l?.resume(conn, until(), text(msg.token, 100))?.id ?? '';
          return id ? l : wrong('expired', 'You are no longer in that lobby');
        } else {
          if (!l) return wrong('not-found', 'No lobby has that code');
          if (!l.passwordOk(text(msg.password, 64))) return wrong('password', msg.password ? 'Wrong password' : 'This lobby needs a password');
          if (!car) return refuse('bad-request', 'Invalid car');
          if (l.full) return refuse('full', `That lobby is full (${MAX_PLAYERS} drivers)`);
        }
        id = l.join(conn, until(), msg.name, car!).id;
        return l;
      };
      const done = () => {
        entering = false;
        if (guessed) this.throttled(ip, true);
        if (refused) return fail(...refused);
        if (!id) return enter(msg); // that code was taken
        at = { code, id };
        // The seat may have been taken over from a connection that is still open here.
        this.rooms.get(code)!.seats.get(id)?.socket.close();
        this.rooms.get(code)!.seats.set(id, { socket, conn, seen: -1, heat: -1 });
        if (gone) queueMicrotask(drop);
      };
      if (!CODE_RE.test(code)) { this.throttled(ip, true); return msg.t === 'resume' ? fail('expired', 'You are no longer in that lobby') : fail('not-found', 'No lobby has that code'); }
      entering = true;
      this.change(code, edit, done, () => { entering = false; fail('offline', 'Lobbies cannot be reached right now. Try again in a moment'); });
    };
    /** Changes this driver's lobby, as long as they still hold the seat on this connection. */
    const mine = (edit: (l: Lobby, m: Member) => boolean) => {
      const { code, id } = at!;
      this.change(code, (l) => { const m = l?.members.find((x) => x.id === id && x.conn === conn); return m && edit(l!, m) ? l : undefined; });
    };
    let last: Promise<unknown> = Promise.resolve();
    const empty = () => { const seats = this.rooms.get(at!.code)?.seats; if (seats?.get(at!.id)?.conn === conn) seats.delete(at!.id); };
    const over = () => { last = this.rooms.get(at!.code)?.queue ?? last; at = undefined; };
    const drop = () => {
      if (!at) return;
      empty();
      mine((l, m) => l.dropped(m, conn));
      over();
    };
    return {
      text(raw: string) {
        let msg: ClientMessage;
        try { msg = JSON.parse(raw); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'ping') return socket.send(JSON.stringify({ t: 'pong', at: Number(msg.at), now: Date.now() } satisfies ServerMessage));
        if (!at) { if (!entering && (msg.t === 'create' || msg.t === 'join' || msg.t === 'resume')) enter(msg); return; }
        if (msg.t === 'leave') {
          empty();
          mine((l, m) => { l.remove(m); return true; });
          return over();
        }
        mine((l, m) => l.handle(m, msg));
      },
      binary: (data: Uint8Array) => {
        const r = at && this.rooms.get(at.code);
        if (r?.lobby?.phase === 'race' && data.length === STATE_BYTES && r.lobby.members.find((m) => m.id === at!.id)?.racing) r.latest.set(at!.id, Uint8Array.from(data));
      },
      close() { gone = true; drop(); },
      /** Settles once everything this driver did has been saved. */
      settled: () => last,
    };
  }
}

const take = (s: Saved) => ({ version: s.version, lobby: s.lobby === null ? null : Lobby.from(s.lobby) });
