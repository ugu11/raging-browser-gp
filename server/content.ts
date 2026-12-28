import { createReadStream } from 'node:fs';
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { LobbyManager } from './lobby.ts';
import { HASH, receiveFile } from './receive.ts';

/**
 * Temporary mod storage so lobby members can fetch each other's cars and the host's track.
 * Files are named by their SHA-256, only reachable by members of a lobby using them, and removed
 * once no lobby has needed them for a while.
 */
export class ContentStore {
  private dir: string;
  private lobbies: LobbyManager;
  private limits: { file: number; total: number; ttl: number };
  private used = 0;
  /** Finds packs that are in the public catalogue, which need no upload. */
  private shared: (key: string) => Promise<string | null>;
  constructor(dir: string, lobbies: LobbyManager, limits: { file: number; total: number; ttl: number }, shared: (key: string) => Promise<string | null> = async () => null) {
    this.shared = shared;
    this.dir = dir; this.lobbies = lobbies; this.limits = limits;
  }
  async open() {
    await mkdir(this.dir, { recursive: true });
    for (const f of await readdir(this.dir)) if (f.endsWith('.part')) await rm(join(this.dir, f), { force: true });
    await this.sweep();
    setInterval(() => void this.sweep().catch(console.error), 5 * 60_000).unref();
  }
  async sweep() {
    const inUse = new Set([...this.lobbies.lobbies.values()].flatMap((l) => [...l.contentKeys()]));
    let total = 0;
    for (const f of await readdir(this.dir)) {
      const path = join(this.dir, f), s = await stat(path).catch(() => null);
      if (!s) continue;
      if (HASH.test(f) && !inUse.has(f) && Date.now() - s.mtimeMs > this.limits.ttl) await rm(path, { force: true });
      else total += s.size;
    }
    this.used = total;
  }

  async handle(req: IncomingMessage, res: ServerResponse, hash: string) {
    const end = (code: number, message = '') => { res.writeHead(code, { 'content-type': 'text/plain' }).end(message); };
    const lobby = this.lobbies.lobbies.get(String(req.headers['x-lobby'] ?? '')), member = lobby?.memberByToken(String(req.headers['x-token'] ?? ''));
    if (!HASH.test(hash)) return end(400, 'Bad content id');
    if (!lobby || !member) return end(403, 'Join the lobby first');
    const fromCatalog = await this.shared(hash), path = fromCatalog ?? join(this.dir, hash), existing = await stat(path).catch(() => null);
    if (req.method === 'PUT') {
      if (existing) { if (!fromCatalog) await utimes(path, new Date(), new Date()); req.resume(); return end(200); }
      return this.receive(req, end, path, hash);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(405);
    if (!existing) return end(404, 'Not uploaded yet');
    if (!fromCatalog) await utimes(path, new Date(), new Date());
    if (req.method === 'GET' && !lobby.contentKeys().has(hash)) return end(403, 'Not in use by this lobby');
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': existing.size, 'cache-control': 'no-store' });
    if (req.method === 'HEAD') return void res.end();
    await pipeline(createReadStream(path), res).catch(() => {}); // the player left mid-download
  }

  private async receive(req: IncomingMessage, end: (c: number, m?: string) => void, path: string, hash: string) {
    const { file, total } = this.limits, declared = Number(req.headers['content-length']);
    if (!(declared > 0)) return end(411, 'Length required');
    if (declared > file) return end(413, `Mods are limited to ${Math.round(file / 1048576)} MB on this server`);
    if (this.used + declared > total) return end(507, 'The server has no room for more mods right now');
    this.used += declared;
    try {
      await receiveFile(req, path, hash, declared);
      end(201);
    } catch (e) {
      this.used -= declared;
      if (!req.destroyed || req.complete) end(400, `Upload failed: ${(e as Error).message}`);
    }
  }
}
