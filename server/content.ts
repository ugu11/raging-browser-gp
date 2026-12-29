import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Bucket } from './bucket.ts';
import type { Catalog } from './catalog.ts';
import type { LobbyManager } from './rooms.ts';
import { HASH, receiveFile } from './receive.ts';

const LOBBY_FILES = 'lobby/';

/**
 * Temporary mod storage so lobby members can fetch each other's cars and the host's track.
 * Files are named by their SHA-256, only reachable by members of a lobby using them, and removed
 * once no lobby has needed them for a while. On hosts without a disk of their own they go to the bucket,
 * filed under their lobby.
 */
export class ContentStore {
  private dir: string;
  private lobbies: LobbyManager;
  private limits: { file: number; total: number; ttl: number };
  private used = 0;
  private catalog: Catalog | undefined;
  private bucket: Bucket | undefined;
  private swept = 0;
  constructor(dir: string, lobbies: LobbyManager, limits: { file: number; total: number; ttl: number }, catalog?: Catalog, bucket?: Bucket) {
    this.dir = dir; this.lobbies = lobbies; this.limits = limits; this.catalog = catalog; this.bucket = bucket;
  }
  async open() {
    await mkdir(this.dir, { recursive: true });
    for (const f of await readdir(this.dir)) if (f.endsWith('.part')) await rm(join(this.dir, f), { force: true });
    await this.sweep();
    setInterval(() => void this.sweep().catch(console.error), 5 * 60_000).unref();
  }
  async sweep() {
    const inUse = new Set([...this.lobbies.rooms.values()].flatMap((r) => [...(r.lobby?.contentKeys() ?? [])]));
    let total = 0;
    for (const f of await readdir(this.dir)) {
      const path = join(this.dir, f), s = await stat(path).catch(() => null);
      if (!s) continue;
      if (HASH.test(f) && !inUse.has(f) && Date.now() - s.mtimeMs > this.limits.ttl) await rm(path, { force: true });
      else total += s.size;
    }
    this.used = total;
  }

  /** The same for the bucket, when someone is about to add to it. */
  private async sweepBucket() {
    if (Date.now() - this.swept < 60_000) return;
    this.swept = Date.now();
    let total = 0;
    const alive = new Map<string, boolean>();
    for (const o of await this.bucket!.list(LOBBY_FILES)) {
      const code = o.key.split('/')[1]!;
      if (Date.now() - o.at > this.limits.ttl) {
        if (!alive.has(code)) alive.set(code, !!(await this.lobbies.find(code)));
        if (!alive.get(code)) { await this.bucket!.delete(o.key); continue; }
      }
      total += o.size;
    }
    this.used = total;
  }

  async handle(req: IncomingMessage, res: ServerResponse, hash: string, link = false) {
    const end = (code: number, message = '') => { res.writeHead(code, { 'content-type': 'text/plain' }).end(message); };
    const lobby = await this.lobbies.find(String(req.headers['x-lobby'] ?? '')), member = lobby?.memberByToken(String(req.headers['x-token'] ?? ''));
    if (!HASH.test(hash)) return end(400, 'Bad content id');
    if (!lobby || !member) return end(403, 'Join the lobby first');
    if (this.bucket) return this.inBucket(this.bucket, req, res, end, lobby.code, lobby.contentKeys().has(hash), hash, link);
    if (link) return end(204);
    const fromCatalog = (await this.catalog?.pathOf(hash)) ?? null, path = fromCatalog ?? join(this.dir, hash), existing = await stat(path).catch(() => null);
    if (req.method === 'PUT') {
      if (existing) { if (!fromCatalog) await utimes(path, new Date(), new Date()); req.resume(); return end(200); }
      return this.receive(req, end, path, hash);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(405);
    if (!existing) return end(404, 'Not uploaded yet');
    if (!fromCatalog) await utimes(path, new Date(), new Date());
    if (req.method === 'GET' && !lobby.contentKeys().has(hash)) return end(403, 'Not in use by this lobby');
    if (req.method === 'HEAD') return end(200);
    await this.give(res, path, existing.size);
  }
  private async give(res: ServerResponse, path: string, size: number) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size, 'cache-control': 'no-store' });
    await pipeline(createReadStream(path), res).catch(() => {}); // the player left mid-download
  }

  private async inBucket(bucket: Bucket, req: IncomingMessage, res: ServerResponse, end: (c: number, m?: string) => void, code: string, inUse: boolean, hash: string, link: boolean) {
    const object = `${LOBBY_FILES}${code}/${hash}`, listed = !!this.catalog?.has(hash);
    if (!listed && !(await bucket.has(object))) {
      if (req.method !== 'PUT') return end(404, 'Not uploaded yet');
      await this.sweepBucket().catch((e) => console.error('Old mods stay in the bucket:', (e as Error).message));
      const path = join(this.dir, `${hash}.${randomBytes(4).toString('hex')}`); // two drivers may bring the same car at once
      return this.receive(req, end, path, hash, async (sent) => { try { await bucket.putFile(object, path, sent); } finally { await rm(path, { force: true }); } });
    }
    if (req.method === 'PUT') { req.resume(); return end(200); }
    if (req.method === 'HEAD') return end(200);
    if (!inUse) return end(403, 'Not in use by this lobby');
    if (link) return end(200, listed ? this.catalog!.link(hash)! : bucket.link(object));
    // The way round for sites the bucket does not allow (CORS).
    const copy = join(this.dir, `${hash}.${randomBytes(4).toString('hex')}`), path = listed ? await this.catalog!.pathOf(hash) : (await bucket.download(object, copy)) ? copy : null;
    if (!path) return end(404, 'No longer available');
    await this.give(res, path, (await stat(path)).size);
    await rm(copy, { force: true });
  }

  private async receive(req: IncomingMessage, end: (c: number, m?: string) => void, path: string, hash: string, then = async (_sent: string) => {}) {
    const { file, total } = this.limits, declared = Number(req.headers['content-length']);
    if (!(declared > 0)) return end(411, 'Length required');
    if (declared > file) return end(413, `Mods are limited to ${Math.round(file / 1048576)} MB on this server`);
    if (this.used + declared > total) return end(507, 'The server has no room for more mods right now');
    this.used += declared;
    try {
      await then(await receiveFile(req, path, hash, declared));
      end(201);
    } catch (e) {
      this.used -= declared;
      if (!req.destroyed || req.complete) end(400, `Upload failed: ${(e as Error).message}`);
    }
  }
}
