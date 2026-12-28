import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { SPEC_LIMITS, type CatalogChange, type CatalogItem, type SpecChanges } from '../shared/catalog.ts';
import { Pack } from '../src/ac/pack.ts';
import { HASH, receiveFile } from './receive.ts';

const SESSION_MS = 12 * 3600_000, LOCKOUT_MS = 15 * 60_000, MAX_FAILURES = 8;
const digest = (s: string) => createHash('sha256').update(s).digest();
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : '');

/** Permanent content for every player, edited by whoever knows ADMIN_PASSWORD. */
export class Catalog {
  private dir: string;
  private limits: { file: number; total: number };
  private password: Buffer | null;
  private items = new Map<string, CatalogItem>();
  private sessions = new Map<string, number>();
  private failures = new Map<string, { count: number; until: number }>();
  private writing: Promise<void> = Promise.resolve();
  private incoming = 0;

  constructor(dir: string, password: string, limits: { file: number; total: number }) {
    this.dir = dir; this.limits = limits;
    this.password = password.length >= 8 ? digest(password) : null;
  }
  get enabled() { return !!this.password; }
  async open() {
    await mkdir(this.dir, { recursive: true });
    const saved = await readFile(join(this.dir, 'catalog.json'), 'utf8').catch(() => '[]');
    for (const i of JSON.parse(saved) as CatalogItem[]) if (await stat(join(this.dir, i.key)).catch(() => null)) this.items.set(i.key, i);
    for (const f of await readdir(this.dir)) if (/\.(part|tmp)$/.test(f)) await rm(join(this.dir, f), { force: true });
  }
  /** Path of a pack we hold, visible or not: a lobby already using a hidden one should not break. */
  pathOf(key: string) { return this.items.has(key) ? join(this.dir, key) : null; }

  private save() {
    const write = async () => {
      const path = join(this.dir, 'catalog.json');
      await writeFile(`${path}.tmp`, JSON.stringify([...this.items.values()], null, 1));
      await rename(`${path}.tmp`, path);
    };
    return (this.writing = this.writing.then(write, write));
  }
  private signedIn(req: IncomingMessage) {
    const until = this.sessions.get(/^Bearer (\w+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    return !!until && until > Date.now();
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string, ip: string) {
    const reply = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body)); };
    const fail = (code: number, error: string) => { req.resume(); reply(code, { error }); };
    const [, area, key = ''] = /^\/api\/(catalog|admin\/login|admin\/catalog)(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!area) return fail(404, 'Not found');
    if (area === 'catalog') {
      if (req.method !== 'GET') return fail(405, 'Not allowed');
      if (!key) return reply(200, [...this.items.values()].filter((i) => i.visible));
      const item = this.items.get(key);
      if (!item?.visible) return fail(404, 'No longer available');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': item.size, 'cache-control': 'public, max-age=31536000, immutable' });
      return void (await pipeline(createReadStream(join(this.dir, key)), res).catch(() => {}));
    }
    if (!this.password) return fail(403, 'The admin page is off. Set ADMIN_PASSWORD (8 characters or more) on the server and restart it');
    if (area === 'admin/login') return this.login(req, reply, fail, ip);
    if (!this.signedIn(req)) return fail(401, 'Sign in again');
    if (!key) return req.method === 'GET' ? reply(200, [...this.items.values()]) : fail(405, 'Not allowed');
    if (!HASH.test(key)) return fail(400, 'Bad content id');
    if (req.method === 'PUT') return this.upload(req, reply, fail, key);
    const item = this.items.get(key);
    if (!item) return fail(404, 'Not in the catalogue');
    if (req.method === 'PATCH') {
      const change = await readJson(req).catch(() => null);
      if (!change) return fail(400, 'Bad request');
      apply(item, change as CatalogChange);
      await this.save();
      return reply(200, item);
    }
    if (req.method === 'DELETE') {
      this.items.delete(key);
      await this.save();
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
    for (const [t, until] of this.sessions) if (until < now) this.sessions.delete(t);
    const token = randomBytes(32).toString('hex');
    this.sessions.set(token, now + SESSION_MS);
    reply(200, { token });
  }

  private async upload(req: IncomingMessage, reply: (c: number, b: unknown) => void, fail: (c: number, e: string) => void, key: string) {
    const known = this.items.get(key);
    if (known) { req.resume(); return reply(200, known); }
    const size = Number(req.headers['content-length']);
    if (!(size > 0)) return fail(411, 'Length required');
    if (size > this.limits.file) return fail(413, `Mods are limited to ${Math.round(this.limits.file / 1048576)} MB on this server`);
    const used = [...this.items.values()].reduce((s, i) => s + i.size, this.incoming);
    if (used + size > this.limits.total) return fail(507, 'The catalogue is full. Delete something first');
    this.incoming += size;
    const path = join(this.dir, key);
    try {
      await receiveFile(req, path, key, size);
      const { files: _files, ...manifest } = (await Pack.open(await openAsBlob(path))).manifest;
      const item: CatalogItem = { key, size, manifest: { ...manifest, name: clean(manifest.name, 80) || manifest.id }, visible: true, addedAt: Date.now() };
      this.items.set(key, item);
      await this.save();
      reply(201, item);
    } catch (e) {
      if (!this.items.has(key)) await rm(path, { force: true });
      if (req.complete) fail(400, `Upload failed: ${(e as Error).message}`);
    } finally { this.incoming -= size; }
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 200_000) throw new Error('too long'); }
  const v = JSON.parse(text);
  if (!v || typeof v !== 'object') throw new Error('not an object');
  return v;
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
    if (typeof c.specs.race === 'boolean') s.race = c.specs.race;
    item.specs = Object.keys(s).length ? s : undefined;
  }
  const layouts = new Set(item.manifest.layouts?.map((l) => l.id));
  const perLayout = (v: Record<string, unknown>, ok: (s: string) => string) =>
    Object.fromEntries(Object.entries(v).filter(([k]) => layouts.has(k)).map(([k, s]) => [k, ok(String(s))]).filter(([, s]) => s));
  if (c.layoutNames && typeof c.layoutNames === 'object') item.layoutNames = perLayout(c.layoutNames, (s) => clean(s, 80));
  if (c.outlines && typeof c.outlines === 'object') item.outlines = perLayout(c.outlines, (s) => (/^[MLZ\d. -]{1,6000}$/.test(s) ? s : ''));
}
