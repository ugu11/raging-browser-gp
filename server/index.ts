import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { createGzip } from 'node:zlib';
import { accounts, catalog, createApp } from './app.ts';

const root = resolve(import.meta.dirname, '../dist');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml' };

const server = createApp(async (req, res, asked) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
  let path = resolve(join(root, decodeURIComponent(asked)));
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
});

const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => {
  console.log(`Raging Browser GP on http://localhost:${port}`);
  console.log(catalog.enabled ? 'Admin page at /admin' : 'Admin page off: set ADMIN_PASSWORD (8 characters or more) to use it');
  console.log(accounts.enabled ? 'Accounts and leaderboards in Firestore' : 'Accounts and leaderboards off: set FIREBASE_SERVICE_ACCOUNT to use them');
});
