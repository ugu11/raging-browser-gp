import { Redis } from 'ioredis';
import type { Saved, Shared } from './rooms.ts';

/** How long a lobby outlives the last server that looked at it. Servers with drivers look every 15 seconds. */
const KEEP_S = 120;
/** A lobby is stored as "version\nJSON". Saves it only on top of the version it was made from, and tells the other servers. */
const SWAP = `
local now = redis.call('GET', KEYS[1])
local version = now and string.match(now, '^%d+') or '0'
if version ~= ARGV[1] then return now or '0' end
local saved = string.format('%d', tonumber(version) + 1) .. '\\n' .. ARGV[2]
if ARGV[2] == '' then redis.call('DEL', KEYS[1]) else redis.call('SET', KEYS[1], saved, 'EX', ${KEEP_S}) end
redis.call('PUBLISH', KEYS[1], saved)
return 1`;

const keyOf = (code: string) => `rbgp:lobby:${code}`, carsOf = (code: string) => `rbgp:cars:${code}`;
function parse(text: string | null): Saved {
  const at = text?.indexOf('\n') ?? -1;
  return { version: Number(at < 0 ? text ?? 0 : text!.slice(0, at)), lobby: at < 0 ? null : text!.slice(at + 1) || null };
}

/** Lobbies in Redis, for hosts that run several copies of the server or replace them while people play. */
export class RedisLobbies implements Shared {
  private db: Redis;
  private ears: Redis;
  private heard = new Map<string, (message: Buffer) => void>();
  constructor(url: string) {
    // Hosts freeze idle servers, and their connections die unnoticed. Hence the short limits: a new one is made quickly.
    this.db = new Redis(url, { lazyConnect: true, commandTimeout: 4000, connectTimeout: 5000, maxRetriesPerRequest: 2, keepAlive: 5000 });
    this.ears = this.db.duplicate({ commandTimeout: undefined });
    for (const c of [this.db, this.ears]) c.on('error', (e: Error) => console.error('Redis:', e.message));
    this.ears.on('messageBuffer', (channel: Buffer, message: Buffer) => this.heard.get(String(channel))?.(message));
  }
  async read(code: string) { return parse(await this.db.getex(keyOf(code), 'EX', KEEP_S)); }
  async swap(code: string, version: number, lobby: string | null) {
    const r = (await this.db.eval(SWAP, 1, keyOf(code), version, lobby ?? '')) as string | 1;
    return r === 1 ? { done: true, version: version + 1, lobby } : { done: false, ...parse(r) };
  }
  async follow(code: string, changed: (s: Saved) => void, cars: (data: Uint8Array) => void) {
    const key = keyOf(code), drive = carsOf(code);
    this.heard.set(key, (m) => changed(parse(String(m))));
    this.heard.set(drive, cars);
    const stop = () => { this.heard.delete(key); this.heard.delete(drive); this.ears.unsubscribe(key, drive).catch(() => {}); };
    let timer;
    const slow = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('no answer from Redis')), 8000); });
    try { await Promise.race([this.ears.subscribe(key, drive), slow]); } catch (e) { stop(); throw e; } finally { clearTimeout(timer); }
    return stop;
  }
  cars(code: string, data: Uint8Array) { this.db.publish(carsOf(code), Buffer.from(data)).catch(() => {}); }
  close() { this.db.disconnect(); this.ears.disconnect(); }
}
