import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { downloadSize, SPEC_LIMITS, type CatalogChange, type CatalogItem, type SpecChanges } from '../shared/catalog.ts';
import { isClass } from '../src/ac/class.ts';
import { ASPIRATIONS, engineCode, ENGINES, type EngineSpecs } from '../src/ac/engine.ts';
import { Pack } from '../src/ac/pack.ts';
import type { Bucket } from './bucket.ts';
import { clean, readJson } from './json.ts';
import { HASH, receiveFile, unpacked } from './receive.ts';

const SESSION_MS = 12 * 3600_000, LOCKOUT_MS = 15 * 60_000, MAX_FAILURES = 8;
const digest = (s: string) => createHash('sha256').update(s).digest();

const RETRY_MS = 10_000;
const INDEX = 'catalog/catalog.json', objectOf = (key: string) => `catalog/${key}`;

/**
 * Permanent content for every player, edited by whoever knows ADMIN_PASSWORD.
 * With a bucket, that is where everything lives and `dir` is only a cache that may vanish at any time.
 */
export class Catalog {
  private dir: string;
  private limits: { file: number; total: number; cache?: number; /** ms that other servers' changes may go unnoticed by players; for ever if left out */ fresh?: number };
  private password: Buffer | null;
  private items = new Map<string, CatalogItem>();
  private failures = new Map<string, { count: number; until: number }>();
  private writing: Promise<void> = Promise.resolve();
  private incoming = 0;
  private bucket: Bucket | undefined;
  private ready = false;
  private readAt = 0;
  private failedAt = 0;
  private reading: Promise<boolean> | null = null;
  private fetching = new Map<string, Promise<boolean>>();

  constructor(dir: string, password: string, limits: { file: number; total: number; cache?: number; /** ms that other servers' changes may go unnoticed by players; for ever if left out */ fresh?: number }, bucket?: Bucket) {
    this.bucket = bucket;
    this.dir = dir; this.limits = limits;
    this.password = password.length >= 8 ? digest(password) : null;
  }
  get enabled() { return !!this.password; }
  async open() {
    await mkdir(this.dir, { recursive: true });
    for (const f of await readdir(this.dir)) if (/\.(part|tmp)$/.test(f)) await rm(join(this.dir, f), { force: true });
    if (!this.bucket) {
      const saved = await readFile(join(this.dir, 'catalog.json'), 'utf8').catch(() => '[]');
      for (const i of JSON.parse(saved) as CatalogItem[]) if (await stat(join(this.dir, i.key)).catch(() => null)) this.items.set(i.key, i);
      this.ready = true;
    } else await this.fresh(0);
  }
  /** Reads the list again if it is older than `age`, as other servers may have changed it. False leaves what we had, which must not be saved then. */
  private async fresh(age: number): Promise<boolean> {
    if (!this.bucket || Date.now() - this.readAt < age) return true;
    await this.writing.catch(() => {});
    return (this.reading ??= (async () => {
      try {
        const saved = JSON.parse((await this.bucket!.getText(INDEX)) ?? '[]') as CatalogItem[];
        this.items = new Map(saved.map((i) => [i.key, i]));
        if (!this.ready) console.log(`Catalogue loaded from the bucket: ${this.items.size} cars and tracks`);
        this.ready = true;
        this.readAt = Date.now();
        return true;
      } catch (e) {
        console.error(`Catalogue unavailable. ${(e as Error).message}`);
        this.failedAt = Date.now();
        return false;
      } finally { this.reading = null; }
    })());
  }
  has(key: string) { return this.items.has(key); }
  link(key: string) { return this.bucket?.link(objectOf(key)) ?? null; }
  /** Path of a pack we hold, visible or not: a lobby already using a hidden one should not break. */
  async pathOf(key: string): Promise<string | null> {
    if (!this.items.has(key)) return null;
    const path = join(this.dir, key);
    if (!this.bucket) return path;
    if (await stat(path).catch(() => null)) { await utimes(path, new Date(), new Date()); return path; }
    let f = this.fetching.get(key);
    if (!f) this.fetching.set(key, (f = this.bucket.download(objectOf(key), path).finally(() => this.fetching.delete(key))));
    if (!(await f)) return null;
    await this.trim(key);
    return path;
  }
  /** Drops the packs unused for longest once the cache outgrows its share of the disk. */
  private async trim(keep: string) {
    const files: { path: string; size: number; at: number }[] = [];
    for (const f of await readdir(this.dir)) {
      const s = HASH.test(f) ? await stat(join(this.dir, f)).catch(() => null) : null;
      if (s) files.push({ path: join(this.dir, f), size: s.size, at: f === keep ? Infinity : s.mtimeMs });
    }
    let used = files.reduce((n, f) => n + f.size, 0);
    for (const f of files.sort((a, b) => a.at - b.at)) {
      if (used <= (this.limits.cache ?? Infinity) || f.at === Infinity) break;
      await rm(f.path, { force: true });
      used -= f.size;
    }
  }

  private save() {
    const write = async () => {
      const text = JSON.stringify([...this.items.values()], null, 1), path = join(this.dir, 'catalog.json');
      if (this.bucket) return this.bucket.putText(INDEX, text);
      await writeFile(`${path}.tmp`, text);
      await rename(`${path}.tmp`, path);
    };
    return (this.writing = this.writing.then(write, write));
  }
  /** Changes one item and saves; if saving fails the item goes back to how it was. */
  private async commit(key: string, next: CatalogItem | null) {
    const before = this.items.get(key);
    next ? this.items.set(key, next) : this.items.delete(key);
    try { await this.save(); }
    catch (e) { before ? this.items.set(key, before) : this.items.delete(key); throw e; }
  }
  /** Sessions are signed rather than remembered, so that they hold on every server and after a restart. */
  private seal(until: string) { return createHmac('sha256', this.password!).update(`admin ${until}`).digest('hex'); }
  signedIn(req: IncomingMessage) {
    const [, until, seal] = /^Bearer (\d{13})x([0-9a-f]{64})$/.exec(req.headers.authorization ?? '') ?? [];
    return !!this.password && !!until && Number(until) > Date.now() && timingSafeEqual(Buffer.from(seal!), Buffer.from(this.seal(until)));
  }

  private mayRead(key: string, req: IncomingMessage) { const i = this.items.get(key); return !!i && (i.visible || this.signedIn(req)); }

  async handle(req: IncomingMessage, res: ServerResponse, path: string, ip: string) {
    const reply = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body)); };
    const fail = (code: number, error: string) => { req.resume(); reply(code, { error }); };
    const [, area, key = ''] = /^\/api\/(catalog|catalog-link|admin\/login|admin\/catalog)(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!area) return fail(404, 'Not found');
    if (!area.startsWith('admin') && Date.now() - this.failedAt > RETRY_MS) await this.fresh(this.ready ? this.limits.fresh ?? Infinity : 0);
    if (area === 'catalog-link') {
      // Straight from the bucket when there is one, which spares this server the traffic.
      if (!this.mayRead(key, req)) return fail(404, 'No longer available');
      return reply(200, { url: this.link(key) });
    }
    if (area === 'catalog') {
      if (req.method !== 'GET') return fail(405, 'Not allowed');
      if (!key) return reply(200, [...this.items.values()].filter((i) => i.visible));
      if (!this.mayRead(key, req)) return fail(404, 'No longer available');
      const path = await this.pathOf(key).catch((e) => { console.error(e); return null; });
      if (!path) return fail(502, 'The file cannot be fetched from storage right now');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': (await stat(path)).size, 'cache-control': 'public, max-age=31536000, immutable' });
      return void (await pipeline(createReadStream(path), res).catch(() => {}));
    }
    if (!this.password) return fail(403, 'The admin page is off. Set ADMIN_PASSWORD (8 characters or more) on the server and restart it');
    if (area === 'admin/login') return this.login(req, reply, fail, ip);
    if (!this.signedIn(req)) return fail(401, 'Sign in again');
    if (!(await this.fresh(0))) return fail(503, 'The storage bucket cannot be read right now. The server log says why');
    if (!key) return req.method === 'GET' ? reply(200, [...this.items.values()]) : fail(405, 'Not allowed');
    if (!HASH.test(key)) return fail(400, 'Bad content id');
    if (req.method === 'PUT') return this.upload(req, reply, fail, key);
    const item = this.items.get(key);
    if (!item) return fail(404, 'Not in the catalogue');
    if (req.method === 'PATCH') {
      const change = await readJson(req).catch(() => null);
      if (!change) return fail(400, 'Bad request');
      const next = structuredClone(item);
      apply(next, change as CatalogChange);
      try { await this.commit(key, next); } catch (e) { return fail(502, `Not saved. ${(e as Error).message}`); }
      return reply(200, next);
    }
    if (req.method === 'DELETE') {
      try { await this.commit(key, null); } catch (e) { return fail(502, `Not deleted. ${(e as Error).message}`); }
      await this.bucket?.delete(objectOf(key)).catch((e) => console.error(`Left ${key} in the bucket:`, e));
      await rm(join(this.dir, key), { force: true });
      return reply(200, {});
    }
    fail(405, 'Not allowed');
  }

  private async login(req: IncomingMessage, reply: (c: number, b: unknown) => void, fail: (c: number, e: string) => void, ip: string) {
    const now = Date.now(), f = this.failures.get(ip);
    if (f && f.until > now && f.count >= MAX_FAILURES) return fail(429, 'Too many wrong passwords. Try again in 15 minutes');
    const body = (await readJson(req).catch(() => null)) as { password?: unknown } | null;
    if (!timingSafeEqual(digest(typeof body?.password === 'string' ? body.password : ''), this.password!)) {
      if (this.failures.size > 10_000) this.failures.clear();
      this.failures.set(ip, { count: (f && f.until > now ? f.count : 0) + 1, until: now + LOCKOUT_MS });
      return fail(401, 'Wrong password');
    }
    this.failures.delete(ip);
    const until = String(now + SESSION_MS);
    reply(200, { token: `${until}x${this.seal(until)}` });
  }

  private async upload(req: IncomingMessage, reply: (c: number, b: unknown) => void, fail: (c: number, e: string) => void, key: string) {
    const known = this.items.get(key);
    if (known?.packed) { req.resume(); return reply(200, known); }
    const size = Number(req.headers['content-length']);
    if (!(size > 0)) return fail(411, 'Length required');
    if (size > this.limits.file) return fail(413, `Mods are limited to ${Math.round(this.limits.file / 1048576)} MB on this server`);
    const used = [...this.items.values()].reduce((s, i) => s + (i.key === key ? 0 : downloadSize(i)), this.incoming);
    if (used + size > this.limits.total) return fail(507, 'The catalogue is full. Delete something first');
    this.incoming += size;
    const path = join(this.dir, key);
    try {
      const sent = await receiveFile(req, path, key, size), { files, ...manifest } = await Pack.peek(await unpacked(path));
      const fresh: CatalogItem = { key, size: files.reduce((n, [, s]) => n + s, 0), packed: size, manifest: { ...manifest, name: clean(manifest.name, 80) || manifest.id }, visible: true, addedAt: Date.now() };
      await this.bucket?.putFile(objectOf(key), path, sent);
      if (!(await this.fresh(0))) throw new Error('the storage bucket cannot be read right now'); // an upload can take minutes
      // Already here, but stored uncompressed until now: only that changes.
      const now = this.items.get(key), item = now ? { ...now, packed: size } : fresh;
      await this.commit(key, item);
      if (this.bucket) await this.trim(key);
      reply(now ? 200 : 201, item);
    } catch (e) {
      if (!this.items.has(key)) await rm(path, { force: true });
      if (req.complete) fail(400, `Upload failed: ${(e as Error).message}`);
    } finally { this.incoming -= size; }
  }
}

/** Only the engines the admin page offers, so nothing odd reaches the sound code. */
function engineChange(v: unknown): Partial<EngineSpecs> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const { aspiration, ...kind } = v as Partial<EngineSpecs>, code = engineCode(kind);
  const { label: _label, ...known } = code ? ENGINES[code]! : { label: '' };
  const out: Partial<EngineSpecs> = { ...(code && { flatPlane: false, ...known }), ...(typeof aspiration === 'string' && Object.hasOwn(ASPIRATIONS, aspiration) && { aspiration }) };
  return Object.keys(out).length ? out : undefined;
}

function apply(item: CatalogItem, c: CatalogChange) {
  if (typeof c.visible === 'boolean') item.visible = c.visible;
  if (c.name !== undefined) item.name = clean(c.name, 80) || undefined;
  if (c.specs && item.manifest.kind === 'car') {
    const s: SpecChanges = {};
    for (const k of ['power', 'mass', 'topSpeed', 'grip'] as const) {
      const v = c.specs[k], [lo, hi] = SPEC_LIMITS[k];
      if (typeof v === 'number' && Number.isFinite(v)) s[k] = Math.min(hi, Math.max(lo, v));
    }
    if (['RWD', 'FWD', 'AWD'].includes(c.specs.drive as string)) s.drive = c.specs.drive;
    if (isClass(c.specs.class)) s.class = c.specs.class;
    else if (typeof c.specs.race === 'boolean') s.race = c.specs.race; // from an admin page opened before there were classes
    const engine = engineChange(c.specs.engine);
    if (engine) s.engine = engine;
    item.specs = Object.keys(s).length ? s : undefined;
  }
  const layouts = new Set(item.manifest.layouts?.map((l) => l.id));
  const perLayout = (v: Record<string, unknown>, ok: (s: string) => string) =>
    Object.fromEntries(Object.entries(v).filter(([k]) => layouts.has(k)).map(([k, s]) => [k, ok(String(s))]).filter(([, s]) => s));
  if (c.layoutNames && typeof c.layoutNames === 'object') item.layoutNames = perLayout(c.layoutNames, (s) => clean(s, 80));
  if (c.outlines && typeof c.outlines === 'object') item.outlines = perLayout(c.outlines, (s) => (/^[MLZ\d. -]{1,6000}$/.test(s) ? s : ''));
}
