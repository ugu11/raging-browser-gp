import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { createGzip } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { Accounts } from './accounts.ts';
import { Bucket } from './bucket.ts';
import { Catalog } from './catalog.ts';
import { ContentStore } from './content.ts';
import { Firestore } from './firestore.ts';
import { LobbyManager } from './lobby.ts';

const env = process.env, MB = 1048576;
const root = resolve(import.meta.dirname, '../dist');
const lobbies = new LobbyManager();
const data = resolve(env.DATA_DIR ?? join(import.meta.dirname, '../data'));
const bucket = Bucket.fromEnv(env);
const catalog = new Catalog(join(data, 'catalog'), env.ADMIN_PASSWORD ?? '', { file: Number(env.MAX_MOD_MB ?? 1024) * MB, total: Number(env.MAX_CATALOG_MB ?? 20480) * MB, cache: Number(env.CATALOG_CACHE_MB ?? 1024) * MB }, bucket);
await catalog.open();
const accounts = new Accounts(Firestore.fromEnv(env));
const content = new ContentStore(join(data, 'shared'), lobbies, {
  file: Number(env.MAX_MOD_MB ?? 1024) * MB, total: Number(env.MAX_STORE_MB ?? 20480) * MB, ttl: Number(env.MOD_TTL_MINUTES ?? 60) * 60_000,
}, (key) => catalog.pathOf(key));
await content.open();

/** Sites other than this server that may use it, e.g. the Vercel address the game is served from. */
const origins = new Set((env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean));

/**
 * Only believes a proxy header when told there is a proxy; otherwise anyone could forge it.
 * With several proxies the last X-Forwarded-For entry is one of them, so TRUST_PROXY can name a better header.
 */
const proxyHeader = !env.TRUST_PROXY ? '' : env.TRUST_PROXY === '1' ? 'x-forwarded-for' : env.TRUST_PROXY.toLowerCase();
const addressOf = (req: IncomingMessage) => (proxyHeader && String(req.headers[proxyHeader] ?? '').split(',').at(-1)?.trim()) || req.socket.remoteAddress || '';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml' };

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    const api = /^\/api\/content\/([^/]+)$/.exec(url.pathname);
    const origin = req.headers.origin;
    if (url.pathname.startsWith('/api/') && origin && origins.has(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      if (req.method === 'OPTIONS') {
        return void res.writeHead(204, { 'access-control-allow-methods': 'GET, HEAD, PUT, POST, PATCH, DELETE', 'access-control-allow-headers': 'x-lobby, x-token, content-type, authorization', 'access-control-max-age': '86400' }).end();
      }
    }
    if (api) return await content.handle(req, res, api[1]!);
    if (/^\/api\/(accounts|times|records|ghost|admin\/drivers)(\/|$)/.test(url.pathname)) return await accounts.handle(req, res, url, addressOf(req), () => catalog.signedIn(req));
    if (/^\/api\/(catalog|catalog-link|admin)(\/|$)/.test(url.pathname)) return await catalog.handle(req, res, url.pathname, addressOf(req));
    if (url.pathname === '/api/health') return void res.end('ok');
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
    let path = resolve(join(root, decodeURIComponent(url.pathname)));
    if (path === root) path = join(root, 'index.html');
    for (const page of ['admin', 'leaderboard']) if (path === join(root, page)) path = join(root, `${page}.html`);
    const info = path.startsWith(root + sep) ? await stat(path).catch(() => null) : null;
    if (!info?.isFile()) return void res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    const ext = extname(path), hashed = path.includes(`${sep}assets${sep}`);
    const headers: Record<string, string> = { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache', 'x-content-type-options': 'nosniff' };
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'])) && ['.html', '.js', '.css', '.wasm'].includes(ext);
    if (gzip) headers['content-encoding'] = 'gzip';
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return void res.end();
    const file = createReadStream(path).on('error', () => res.destroy());
    gzip ? file.pipe(createGzip()).pipe(res) : file.pipe(res);
  } catch (e) {
    console.error(e);
    res.headersSent ? res.destroy() : res.writeHead(400).end();
  }
});
server.requestTimeout = 30 * 60_000; // large mods on slow uplinks

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024, perMessageDeflate: false });
const alive = new WeakSet<object>();
wss.on('connection', (ws, req) => {
  req.socket.setNoDelay(true);
  const ip = addressOf(req);
  const session = lobbies.connect({ send: (d) => { if (ws.readyState === ws.OPEN) ws.send(d); }, close: () => ws.close(), buffered: () => ws.bufferedAmount }, ip);
  let budget = 300;
  const refill = setInterval(() => { budget = 300; }, 2000);
  alive.add(ws);
  ws.on('pong', () => alive.add(ws));
  ws.on('message', (data, binary) => {
    if (--budget < 0) return ws.close(1008, 'Too many messages');
    binary ? session.binary(data as Buffer) : session.text(String(data));
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => { clearInterval(refill); session.close(); });
});
setInterval(() => { for (const ws of wss.clients) { if (!alive.has(ws)) { ws.terminate(); continue; } alive.delete(ws); ws.ping(); } }, 10_000);

const port = Number(env.PORT ?? 8080);
server.listen(port, () => {
  console.log(`Raging Browser GP on http://localhost:${port}`);
  console.log(catalog.enabled ? 'Admin page at /admin' : 'Admin page off: set ADMIN_PASSWORD (8 characters or more) to use it');
  console.log(accounts.enabled ? 'Accounts and leaderboards in Firestore' : 'Accounts and leaderboards off: set FIREBASE_SERVICE_ACCOUNT to use them');
});
