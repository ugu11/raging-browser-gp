import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import type { ServerMessage } from '../shared/protocol.ts';
import { UPLOAD_CHUNK, type UploadRequest } from '../shared/upload.ts';
import { Accounts } from './accounts.ts';
import { Bucket } from './bucket.ts';
import { Catalog } from './catalog.ts';
import { ContentStore } from './content.ts';
import { Firestore } from './firestore.ts';
import { RedisLobbies } from './redis.ts';
import { LobbyManager } from './rooms.ts';
import { receiveUpload } from './upload.ts';

const env = process.env, MB = 1048576;
/**
 * Vercel runs any number of copies of this, ends every connection after some minutes (maxDuration in vercel.json)
 * and only lets them write 500 MB to /tmp, so nothing may depend on this very process.
 */
const vercel = !!env.VERCEL, LIFETIME_MS = Number(env.CONNECTION_SECONDS ?? 300) * 1000;
const redis = env.REDIS_URL?.trim() || env.KV_URL?.trim();
const data = resolve(env.DATA_DIR ?? (vercel ? '/tmp/rbgp' : join(import.meta.dirname, '../data')));
mkdirSync(data, { recursive: true });
const file = Number(env.MAX_MOD_MB ?? (vercel ? 400 : 1024)) * MB, cache = Number(env.CATALOG_CACHE_MB ?? (vercel ? 0 : 1024)) * MB;

const bucket = Bucket.fromEnv(env);
const lobbies = new LobbyManager(redis ? new RedisLobbies(redis) : undefined, vercel ? LIFETIME_MS : undefined);
export const catalog = new Catalog(join(data, 'catalog'), env.ADMIN_PASSWORD ?? '', { file, total: Number(env.MAX_CATALOG_MB ?? 20480) * MB, cache, fresh: vercel ? 0 : undefined }, bucket);
await catalog.open();
export const accounts = new Accounts(Firestore.fromEnv(env), vercel);
const content = new ContentStore(join(data, 'shared'), lobbies, { file, total: Number(env.MAX_STORE_MB ?? 20480) * MB, ttl: Number(env.MOD_TTL_MINUTES ?? 60) * 60_000 }, catalog, vercel ? bucket : undefined);
await content.open();

/** Sites other than this server that may use it, when the game is served from elsewhere. */
const origins = new Set((env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean));

/**
 * Only believes a proxy header when told there is a proxy; otherwise anyone could forge it.
 * With several proxies the last X-Forwarded-For entry is one of them, so TRUST_PROXY can name a better header.
 */
const proxyHeader = vercel ? 'x-real-ip' : !env.TRUST_PROXY ? '' : env.TRUST_PROXY === '1' ? 'x-forwarded-for' : env.TRUST_PROXY.toLowerCase();
const addressOf = (req: IncomingMessage) => (proxyHeader && String(req.headers[proxyHeader] ?? '').split(',').at(-1)?.trim()) || req.socket.remoteAddress || '';

/** Answers what is asked under /api, and leaves the rest to `page`. */
async function route(req: IncomingMessage, res: ServerResponse, ip: string, page?: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<unknown>) {
  try {
    const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname, origin = req.headers.origin;
    if (path.startsWith('/api/') && origin && origins.has(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      if (req.method === 'OPTIONS') {
        return void res.writeHead(204, { 'access-control-allow-methods': 'GET, HEAD, PUT, POST, PATCH, DELETE', 'access-control-allow-headers': 'x-lobby, x-token, content-type, authorization', 'access-control-max-age': '86400' }).end();
      }
    }
    const [, link, key] = /^\/api\/content(-link)?\/([^/]+)$/.exec(path) ?? [];
    if (key) return await content.handle(req, res, key, !!link);
    if (/^\/api\/(accounts|times|records|ghost|admin\/drivers)(\/|$)/.test(path)) return await accounts.handle(req, res, url, ip, () => catalog.signedIn(req));
    if (/^\/api\/(catalog|catalog-link|admin)(\/|$)/.test(path)) return await catalog.handle(req, res, path, ip);
    if (path === '/api/health') return void res.end('ok');
    if (page) return await page(req, res, path);
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  } catch (e) {
    console.error(e);
    res.headersSent ? res.destroy() : res.writeHead(400).end();
  }
}

export function createApp(page?: Parameters<typeof route>[3]) {
  const server = createServer((req, res) => void route(req, res, addressOf(req), page));
  server.requestTimeout = 30 * 60_000; // large mods on slow uplinks

  const wss = new WebSocketServer({ server, maxPayload: UPLOAD_CHUNK + 1024, perMessageDeflate: false });
  const alive = new WeakSet<object>();
  wss.on('connection', (ws, req) => {
    req.socket.setNoDelay(true);
    const ip = addressOf(req);
    const socket = { send: (d: string | Uint8Array) => { if (ws.readyState === ws.OPEN) ws.send(d); }, close: () => ws.close(), buffered: () => ws.bufferedAmount };
    const session = vercel && !redis ? null : lobbies.connect(socket, ip);
    let budget = 300, upload: ((chunk: Buffer) => void) | undefined, first = true;
    const refill = setInterval(() => { budget = 300; }, 2000);
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('message', (data: Buffer, binary) => {
      alive.add(ws);
      if (upload) return void (binary && upload(data));
      if (--budget < 0 || data.length > 16 * 1024) return ws.close(1008, 'Too many messages');
      if (first && !binary) {
        const ask = uploadIn(String(data));
        if (ask) return void (upload = receiveUpload(ws, ask, (q, r) => route(q, r, ip)));
      }
      first = false;
      if (!session) return socket.send(JSON.stringify({ t: 'error', code: 'offline', message: 'Lobbies are not set up on this server yet: it needs REDIS_URL' } satisfies ServerMessage));
      binary ? session.binary(data) : session.text(String(data));
    });
    ws.on('error', () => ws.terminate());
    const over = new Promise<void>((ok) => ws.on('close', () => { clearInterval(refill); session?.close(); void (session?.settled() ?? Promise.resolve()).then(() => ok()); }));
    // Vercel would freeze this copy when its last connection ends, before it has told the others who left.
    (globalThis as Record<symbol, any>)[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(over);
  });
  setInterval(() => { for (const ws of wss.clients) { if (!alive.has(ws)) { ws.terminate(); continue; } alive.delete(ws); ws.ping(); } }, 10_000).unref();
  return server;
}

function uploadIn(text: string): UploadRequest | null {
  try { const m = JSON.parse(text); return m?.t === 'upload' && m.size > 0 && /^\/api\/(content|admin\/catalog)\/\w+$/.test(m.path) ? m : null; } catch { return null; }
}
