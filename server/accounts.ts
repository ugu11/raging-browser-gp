import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { areSectors, bestSectors, BOARD_ROWS, checkName, checkPassword, LAP_LIMITS, type Board, type BoardRow, type Ghost, type SignedIn, type TimeSaved } from '../shared/accounts.ts';
import { isLap, LAP_TEXT } from '../shared/lap.ts';
import { Conflict, type Doc, type Fields, type Firestore, type Write } from './firestore.ts';
import { clean, readJson } from './json.ts';
import { HASH } from './receive.ts';
import { Records } from './records.ts';

/*
 * accounts/{lower-case name}: name, password (scrypt), createdAt, sessions { token hash: expiry }, best { board: ms }
 * boards/{hash of track and layout}: track, layout, name
 * boards/{...}/times/{lower-case name}: name, time (ms), car, at, sectors ("ms,ms,ms", not on older ones)
 * boards/{...}/ghosts/{lower-case name}: time, carKey, lap. Written when the lap is a record, and only shown while it is one
 * carboards/{hash of track, layout and car}: board, track, layout, name, car. Its times and ghosts are like those of boards
 */
interface Account { name: string; password: string; createdAt: number; sessions: Record<string, number>; best: Record<string, number> }
const CAR = 'car-';
const SESSION_MS = 60 * 86400_000, MAX_SESSIONS = 10, MAX_BOARDS = 4000, FRESH_MS = 20_000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const keyOf = (name: string) => name.toLowerCase();
export const boardOf = (track: string, layout: string) => sha(`${track}|${layout}`).slice(0, 40);
const accountPath = (key: string) => `accounts/${key}`;
export const boardPath = (board: string) => `${board.startsWith(CAR) ? 'carboards' : 'boards'}/${board}`;
const timePath = (board: string, key: string) => `${boardPath(board)}/times/${key}`, ghostPath = (board: string, key: string) => `${boardPath(board)}/ghosts/${key}`;
/** Cars go by name, which is what the times from before there were boards for cars have, and what stays when a mod is imported again. */
export const carBoardOf = (track: string, layout: string, car: string) => CAR + sha(`${track}|${layout}|${car.toLowerCase()}`).slice(0, 40);
const carName = (v: unknown) => clean(v, 80) || 'Unknown car';
export const bestTimes = async (db: Firestore, board: string, limit: number): Promise<BoardRow[]> => (await db.lowest(boardPath(board), 'times', 'time', limit)).map((r) => ({ name: String(r.name), time: Number(r.time), car: String(r.car), at: Number(r.at), ...(r.sectors && { sectors: String(r.sectors).split(',').map(Number) }) }));

/** A refusal that is meant for the person at the other end. */
class Refused extends Error { code: number; constructor(code: number, message: string) { super(message); this.code = code; } }

/** One at a time: each takes 32 MB, and small hosts do not have much. */
let hashing: Promise<unknown> = Promise.resolve();
function derive(password: string, salt: Buffer): Promise<Buffer> {
  const run = () => new Promise<Buffer>((ok, fail) => scrypt(password.normalize('NFKC'), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 << 20 }, (e, k) => (e ? fail(e) : ok(k))));
  const next = hashing.then(run, run);
  hashing = next.catch(() => {});
  return next;
}
async function hashPassword(password: string) { const salt = randomBytes(16); return `scrypt-15-8-1$${salt.toString('base64')}$${(await derive(password, salt)).toString('base64')}`; }
async function matches(password: string, stored: string) {
  const [, salt = '', hash = ''] = stored.split('$'), want = Buffer.from(hash, 'base64'), got = await derive(password, Buffer.from(salt, 'base64'));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Counts events per key within a window; keeps guessing and mass sign-ups slow. */
class Limiter {
  private seen = new Map<string, { n: number; until: number }>();
  private max: number;
  private ms: number;
  constructor(max: number, ms: number) { this.max = max; this.ms = ms; }
  full(key: string) { const e = this.seen.get(key); return !!e && e.until > Date.now() && e.n >= this.max; }
  add(key: string) {
    const now = Date.now(), e = this.seen.get(key);
    if (this.seen.size > 10_000) for (const [k, v] of this.seen) if (v.until < now) this.seen.delete(k);
    if (e && e.until > now) e.n++; else this.seen.set(key, { n: 1, until: now + this.ms });
  }
  clear(key: string) { this.seen.delete(key); }
}

/** A board. One for a car also names the one for everybody on that track. */
interface Place { id: string; all?: string; car?: string }
/** Driver accounts and the best laps of each track, kept in Firestore. */
export class Accounts {
  private db: Firestore | undefined;
  private wrongFrom = new Limiter(10, 15 * 60_000);
  private wrongFor = new Limiter(40, 15 * 60_000);
  private signUps = new Limiter(10, 3600_000);
  private requests = new Limiter(240, 60_000);
  private boards = new Map<string, { at: number; rows: BoardRow[]; total: number }>();
  private records: Records | undefined;
  /** `several`: other copies of the server save times too. */
  constructor(db: Firestore | undefined, several = false) { this.db = db; this.records = db && new Records(db, several); }
  get enabled() { return !!this.db; }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, ip: string, isAdmin: () => boolean) {
    const reply = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body)); };
    const route = `${req.method} ${url.pathname.slice(5)}`;
    try {
      if (route === 'GET accounts') return reply(200, { enabled: this.enabled });
      if (!this.db) throw new Refused(403, 'This server has no accounts. Set FIREBASE_SERVICE_ACCOUNT on it');
      if (this.requests.full(ip)) throw new Refused(429, 'Too many requests. Wait a minute');
      this.requests.add(ip);
      if (url.pathname.startsWith('/api/admin/')) {
        if (!isAdmin()) throw new Refused(401, 'Sign in again');
        return reply(200, await this.admin(req, url.pathname));
      }
      switch (route) {
        case 'POST accounts': return reply(201, await this.create(await body(req), ip));
        case 'POST accounts/session': return reply(200, await this.signIn(await body(req), ip));
        case 'DELETE accounts/session': await this.signOut(req); return reply(200, {});
        case 'GET accounts/me': return reply(200, { name: (await this.who(req)).account.name });
        case 'PATCH accounts/me': return reply(200, await this.changePassword(req, ip));
        case 'DELETE accounts/me': return reply(200, await this.close(req, ip));
        case 'GET times': return reply(200, await this.board(req, url));
        case 'GET records': {
          const car = url.searchParams.get('car');
          return reply(200, car === null ? await this.records!.all() : { records: await this.records!.of(carName(car)) });
        }
        case 'GET ghost': return reply(200, { ghost: await this.ghost(url) });
        case 'POST times': return reply(200, await this.addTime(req));
      }
      throw new Refused(404, 'Not found');
    } catch (e) {
      req.resume();
      if (e instanceof Refused) return reply(e.code, { error: e.message });
      // The log says why; players only need to know that it is not their doing.
      console.error('Accounts:', (e as Error).message);
      reply(502, { error: 'Accounts cannot be reached right now. Try again in a moment' });
    }
  }

  private async read(key: string): Promise<{ account: Account; version: string } | null> {
    const d: Doc | null = await this.db!.get(accountPath(key));
    return d && { account: { sessions: {}, best: {}, ...d.data } as unknown as Account, version: d.version };
  }
  /** Reads, changes and saves an account, again from the start if something else got in between. `edit` returns what to save with it. */
  private async change<T>(key: string, edit: (a: Account) => { also?: Write[]; result: T; skip?: boolean }): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const got = await this.read(key);
      if (!got) throw new Refused(401, 'That account no longer exists');
      const { also = [], result, skip } = edit(got.account);
      if (skip) return result;
      try { await this.db!.commit([{ path: accountPath(key), data: got.account as unknown as Fields, unless: got.version }, ...also]); return result; }
      catch (e) { if (!(e instanceof Conflict) || attempt === 5) throw e; }
      await new Promise((r) => setTimeout(r, Math.random() * 60 * attempt));
    }
  }

  private newSession(key: string, a: Account): string {
    const secret = randomBytes(32).toString('base64url'), now = Date.now();
    const live = Object.entries(a.sessions).filter(([, until]) => until > now).sort((x, y) => y[1] - x[1]).slice(0, MAX_SESSIONS - 1);
    a.sessions = { ...Object.fromEntries(live), [sha(secret)]: now + SESSION_MS };
    return `${Buffer.from(key).toString('base64url')}.${secret}`;
  }
  private bearer(req: IncomingMessage) {
    const m = /^Bearer ([\w-]{1,120})\.([\w-]{43})$/.exec(req.headers.authorization ?? '');
    // Only names that could have been registered: this ends up in a document path.
    const name = m && checkName(Buffer.from(m[1]!, 'base64url').toString());
    return name && 'name' in name ? { key: keyOf(name.name), session: sha(m![2]!) } : null;
  }
  private async who(req: IncomingMessage) {
    const b = this.bearer(req), got = b && (await this.read(b.key));
    if (!got || !(got.account.sessions[b.session]! > Date.now())) throw new Refused(401, 'Sign in again');
    return { key: b.key, session: b.session, account: got.account };
  }

  private async create(b: Record<string, unknown>, ip: string): Promise<SignedIn> {
    const n = checkName(b.name), bad = checkPassword(b.password);
    if ('problem' in n) throw new Refused(400, n.problem);
    if (bad) throw new Refused(400, bad);
    if (this.signUps.full(ip)) throw new Refused(429, 'Too many new accounts from here. Try again in an hour');
    const key = keyOf(n.name);
    if (await this.db!.get(accountPath(key))) throw new Refused(409, 'That name is taken');
    this.signUps.add(ip);
    const a: Account = { name: n.name, password: await hashPassword(b.password as string), createdAt: Date.now(), sessions: {}, best: {} }, token = this.newSession(key, a);
    try { await this.db!.commit([{ path: accountPath(key), data: a as unknown as Fields, unless: false }]); }
    catch (e) { throw e instanceof Conflict ? new Refused(409, 'That name is taken') : e; }
    return { name: a.name, token };
  }
  /** Checks a password, counting wrong ones by address and by account. */
  private async verify(key: string, password: unknown, ip: string) {
    if (this.wrongFrom.full(ip) || this.wrongFor.full(key)) throw new Refused(429, 'Too many wrong passwords. Try again in 15 minutes');
    const got = typeof password === 'string' && password.length <= 200 ? await this.read(key) : null;
    if (got && (await matches(password as string, got.account.password))) { this.wrongFrom.clear(ip); return got.account; }
    this.wrongFrom.add(ip); this.wrongFor.add(key);
    throw new Refused(403, 'Wrong name or password');
  }
  private async signIn(b: Record<string, unknown>, ip: string): Promise<SignedIn> {
    const n = checkName(b.name);
    if ('problem' in n) throw new Refused(403, 'Wrong name or password');
    const key = keyOf(n.name), checked = await this.verify(key, b.password, ip);
    return this.change(key, (a) => {
      if (a.password !== checked.password) throw new Refused(403, 'Wrong name or password'); // changed this very moment
      return { result: { name: a.name, token: this.newSession(key, a) } };
    });
  }
  private async signOut(req: IncomingMessage) {
    const b = this.bearer(req);
    if (b) await this.change(b.key, (a) => { const known = b.session in a.sessions; delete a.sessions[b.session]; return { result: null, skip: !known }; }).catch((e) => { if (!(e instanceof Refused)) throw e; });
  }
  /** Ends every other session too: whoever knew the old password is out. */
  private async changePassword(req: IncomingMessage, ip: string): Promise<SignedIn> {
    const { key } = await this.who(req), b = await body(req), bad = checkPassword(b.next);
    if (bad) throw new Refused(400, bad);
    const checked = await this.verify(key, b.password, ip), password = await hashPassword(b.next as string);
    return this.change(key, (a) => {
      if (a.password !== checked.password) throw new Refused(403, 'Wrong name or password');
      a.password = password; a.sessions = {};
      return { result: { name: a.name, token: this.newSession(key, a) } };
    });
  }
  private async close(req: IncomingMessage, ip: string) {
    const { key } = await this.who(req);
    await this.verify(key, (await body(req)).password, ip);
    await this.remove(key);
    return {};
  }

  /** Takes all times of a driver off the boards. Commits hold at most 500 writes. */
  private async clearTimes(key: string) {
    for (;;) {
      const some = await this.change(key, (a) => {
        const list = Object.keys(a.best).slice(0, 200);
        for (const b of list) delete a.best[b];
        return { also: list.flatMap((b) => [timePath, ghostPath].map((path) => ({ path: path(b, key), data: null }))), result: list, skip: !list.length };
      });
      for (const b of some) this.boards.delete(b);
      this.records!.removed(some);
      if (!some.length) return;
    }
  }
  private async remove(key: string) {
    for (let attempt = 1; ; attempt++) {
      await this.clearTimes(key);
      const got = await this.read(key);
      if (!got) return;
      if (Object.keys(got.account.best).length) continue; // a lap came in meanwhile
      try { return await this.db!.commit([{ path: accountPath(key), data: null, unless: got.version }]); }
      catch (e) { if (!(e instanceof Conflict) || attempt === 5) throw e; }
    }
  }

  private async rows({ id, all, car }: Place): Promise<{ at: number; rows: BoardRow[]; total: number }> {
    const known = this.boards.get(id);
    if (known && Date.now() - known.at < FRESH_MS) return known;
    // Times from before cars had boards of their own are only on the one for everybody.
    const [own, everybody] = await Promise.all([bestTimes(this.db!, id, BOARD_ROWS), all ? this.rows({ id: all }) : null]);
    const older = (everybody?.rows ?? []).filter((r) => r.car.toLowerCase() === car!.toLowerCase() && !own.some((o) => o.name === r.name && o.time <= r.time));
    const rows = [...own.filter((o) => !older.some((r) => r.name === o.name)), ...older].sort((a, b) => a.time - b.time).slice(0, BOARD_ROWS);
    const fresh = { at: Date.now(), rows, total: rows.length < BOARD_ROWS ? rows.length : Math.max(rows.length, await this.db!.count(boardPath(id), 'times')) };
    if (this.boards.size > 500) this.boards.clear();
    this.boards.set(id, fresh);
    return fresh;
  }
  private async rank(place: Place, time: number) {
    const { rows } = await this.rows(place), ahead = rows.filter((r) => r.time < time).length;
    return 1 + (ahead < BOARD_ROWS ? ahead : await this.db!.count(boardPath(place.id), 'times', { field: 'time', value: time }));
  }
  private async board(req: IncomingMessage, url: URL): Promise<Board> {
    const place = placeOf(url), b = this.bearer(req), got = b && (await this.read(b.key)), { rows, total } = await this.rows(place);
    const mine = got && got.account.sessions[b.session]! > Date.now() ? got.account.best[place.id] ?? rows.find((r) => r.name === got.account.name)?.time : undefined;
    return { rows, total, mine: mine === undefined ? null : { rank: await this.rank(place, mine), time: mine }, sectors: bestSectors(rows) };
  }
  /** The lap behind the best time of a board, if it came with one. */
  private async ghost(url: URL): Promise<Ghost | null> {
    const place = placeOf(url), best = (await this.rows(place)).rows[0], key = best && keyOf(best.name);
    if (!key) return null;
    for (const id of [place.id, ...(place.all ? [place.all] : [])]) {
      const g = (await this.db!.get(ghostPath(id, key)))?.data;
      if (g && g.time === best.time) return { name: best.name, time: best.time, car: best.car, carKey: String(g.carKey), lap: String(g.lap) };
    }
    return null;
  }
  private async addTime(req: IncomingMessage): Promise<TimeSaved> {
    const { key, session } = await this.who(req), b = await body(req, LAP_TEXT + 5000), t = (b.track ?? {}) as Record<string, unknown>, id = boardFor(t.key, t.layout), time = b.time as number;
    if (!Number.isInteger(time) || time < LAP_LIMITS[0] || time > LAP_LIMITS[1]) throw new Refused(400, 'That is not a lap time');
    const car = carName(b.car), track = { track: t.key as string, layout: t.layout as string, name: clean(t.name, 80) }, own = carBoardOf(track.track, track.layout, car), places: Place[] = [{ id }, { id: own, all: id, car }];
    // A lap that cannot be shown is no reason to turn the time away.
    const lap = typeof b.lap === 'string' && isLap(Buffer.from(b.lap, 'base64'), time / 1000) ? b.lap : '', carKey = typeof b.carKey === 'string' && /^[\w-]{1,80}$/.test(b.carKey) ? b.carKey : '', sectors = areSectors(b.sectors, time) ? b.sectors.join() : '';
    const records = await Promise.all(places.map(async (p) => { const best = lap && (await this.rows(p)).rows[0]; return !!lap && (!best || time < best.time); }));
    const saved = await this.change(key, (a) => {
      if (!(a.sessions[session]! > Date.now())) throw new Refused(401, 'Sign in again');
      const better = places.filter((p) => !(a.best[p.id]! <= time)), done = () => places.map((p) => ({ improved: better.includes(p), time: a.best[p.id]! }));
      if (!better.length) return { result: done(), skip: true };
      if (Object.keys(a.best).length + better.filter((p) => !(p.id in a.best)).length > MAX_BOARDS) throw new Refused(400, 'You have times on too many tracks');
      for (const p of better) a.best[p.id] = time;
      return { result: done(), also: better.flatMap((p): Write[] => [
        { path: boardPath(p.id), data: p.all ? { ...track, board: id, car } : track },
        { path: timePath(p.id, key), data: { name: a.name, time, car, at: Date.now(), ...(sectors && { sectors }) } },
        ...(records[places.indexOf(p)] ? [{ path: ghostPath(p.id, key), data: { time, carKey, lap } }] : []),
      ]) };
    });
    if (saved.some((s) => s.improved)) { for (const p of places) this.boards.delete(p.id); this.records!.saved(track, car); }
    const [all, withCar] = await Promise.all(saved.map(async (s, i) => ({ ...s, rank: await this.rank(places[i]!, s.time) })));
    return { ...all!, car: withCar! };
  }

  /** There is no e-mail address to send a reset link to, so the admin helps out. */
  private async admin(req: IncomingMessage, path: string) {
    const [, raw = '', times] = /^\/api\/admin\/drivers\/([^/]+)(\/times)?$/.exec(path) ?? [], n = checkName(decodeURIComponent(raw)), key = 'name' in n ? keyOf(n.name) : '';
    const got = key ? await this.read(key) : null;
    if (!got) throw new Refused(404, 'There is no driver with that name');
    const about = { name: got.account.name, createdAt: got.account.createdAt, times: Object.keys(got.account.best).filter((b) => !b.startsWith(CAR)).length };
    if (req.method === 'GET' && !times) return about;
    if (req.method === 'DELETE') { await (times ? this.clearTimes(key) : this.remove(key)); return { ...about, times: 0 }; }
    if (req.method === 'PATCH' && !times) {
      const { password } = await body(req), bad = checkPassword(password);
      if (bad) throw new Refused(400, bad);
      const hash = await hashPassword(password as string);
      await this.change(key, (a) => { a.password = hash; a.sessions = {}; return { result: null }; });
      this.wrongFor.clear(key);
      return about;
    }
    throw new Refused(405, 'Not allowed');
  }
}

const body = async (req: IncomingMessage, max = 5000) => { try { return (await readJson(req, max)) as Record<string, unknown>; } catch { throw new Refused(400, 'Bad request'); } };
function boardFor(track: unknown, layout: unknown) {
  if (typeof track !== 'string' || !(HASH.test(track) || track === 'builtin-track') || typeof layout !== 'string' || layout.length > 100) throw new Refused(400, 'Unknown track');
  return boardOf(track, layout);
}
/** The board a request asks for: everybody's, or that of one car. */
function placeOf(url: URL): Place {
  const track = url.searchParams.get('track'), layout = url.searchParams.get('layout') ?? '', all = boardFor(track, layout), car = url.searchParams.get('car');
  return car === null ? { id: all } : { id: carBoardOf(track!, layout, carName(car)), all, car: carName(car) };
}
