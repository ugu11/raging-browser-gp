// Runs browser tests against a stand-in for Vercel: two copies of the function that take turns, connections that
// are cut off, small requests only, and lobbies in Redis. Needs redis-server, and `npm run build` first.
//   node test/vercel.mjs e2e.mjs admin.mjs
// FUNCTION=<path> runs a function built by `vercel build` instead of api/index.ts.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

const BASE = Number(process.env.VERCEL_PORT ?? 8200), [REDIS, S3, SITE] = [BASE + 1, BASE + 2, BASE], SECONDS = Number(process.env.CONNECTION_SECONDS ?? 12), MAX_BODY = 4.5 * 1048576;
const tmp = mkdtempSync(join(tmpdir(), 'rbgp-')), children = [], wait = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, env = {}) => { const c = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] }); children.push(c); return new Promise((ok) => c.stdout.once('data', () => ok(c))); };

// The bucket: everything the game asks of S3.
const store = new Map();
createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'), body = [];
  for await (const c of q) body.push(c);
  r.setHeader('access-control-allow-origin', '*');
  if (u.searchParams.has('list-type')) {
    const p = `/mods/${u.searchParams.get('prefix')}`;
    return r.end([...store].filter(([k]) => k.startsWith(p)).map(([k, v]) => `<Contents><Key>${k.slice(6)}</Key><LastModified>${v.at}</LastModified><Size>${v.data.length}</Size></Contents>`).join(''));
  }
  if (q.method === 'PUT') { store.set(u.pathname, { data: Buffer.concat(body), at: new Date().toISOString() }); return r.end(); }
  if (q.method === 'DELETE') { store.delete(u.pathname); return r.writeHead(204).end(); }
  const f = store.get(u.pathname);
  if (!f) return r.writeHead(404).end('<Code>NoSuchKey</Code>');
  r.writeHead(200, { 'content-length': f.data.length }).end(q.method === 'HEAD' ? undefined : f.data);
}).listen(S3).unref();

await run('redis-server', ['--port', String(REDIS), '--save', '', '--bind', '127.0.0.1']);
const entry = resolve(process.env.FUNCTION ?? 'api/index.ts'), ports = [BASE + 3, BASE + 4];
await Promise.all(ports.map((port, i) => run(process.execPath, ['--input-type=module', '-e', `const { default: s } = await import(${JSON.stringify(entry)}); s.listen(${port}, () => console.log('up'));`], {
  VERCEL: '1', DATA_DIR: join(tmp, String(i)), CONNECTION_SECONDS: String(SECONDS), REDIS_URL: `redis://127.0.0.1:${REDIS}`, ADMIN_PASSWORD: 'only for this test',
  S3_ENDPOINT: `http://localhost:${S3}`, S3_BUCKET: 'mods', S3_KEY_ID: 'id', S3_SECRET: 'secret',
})));

const count = { requests: [0, 0], sockets: [0, 0], cut: 0 };
let turn = 0;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const site = createServer(async (q, r) => {
  const path = new URL(q.url, 'http://x').pathname;
  if (path.startsWith('/api/')) {
    const body = [], i = turn++ % 2;
    for await (const c of q) body.push(c);
    const data = Buffer.concat(body);
    if (data.length > MAX_BODY) return r.writeHead(413).end('FUNCTION_PAYLOAD_TOO_LARGE');
    count.requests[i]++;
    return void request({ port: ports[i], path: q.url, method: q.method, headers: { ...q.headers, 'x-real-ip': '10.0.0.1' } }, (a) => { r.writeHead(a.statusCode, a.headers); a.pipe(r); }).on('error', () => r.destroy()).end(data);
  }
  for (const f of [path === '/' ? '/index.html' : path, `${path}.html`]) {
    const file = join('dist', f);
    try { if (statSync(file).isFile()) return r.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file)); } catch { /* next */ }
  }
  r.writeHead(404).end();
});
site.on('upgrade', (q, socket, head) => {
  const i = turn++ % 2, up = connect(ports[i], '127.0.0.1');
  count.sockets[i]++;
  up.write(`${q.method} ${q.url} HTTP/1.1\r\n${Object.entries({ ...q.headers, 'x-real-ip': '10.0.0.1' }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
  up.write(head);
  up.pipe(socket).pipe(up);
  const end = () => { clearTimeout(limit); up.destroy(); socket.destroy(); }, limit = setTimeout(() => { count.cut++; end(); }, SECONDS * 1000);
  for (const s of [up, socket]) s.on('close', end).on('error', end);
});
await new Promise((ok) => site.listen(SITE, ok));

let failed = 0;
try {
  for (const t of process.argv.slice(2)) {
    console.log(`== ${t} on two functions, connections last ${SECONDS} s`);
    const c = spawn(process.execPath, [`test/${t}`], { env: { ...process.env, GAME_URL: `http://localhost:${SITE}` }, stdio: 'inherit' });
    failed ||= await new Promise((ok) => c.on('exit', (code) => ok(code ?? 1)));
  }
  console.log('requests', count.requests.join('+'), 'sockets', count.sockets.join('+'), `cut off ${count.cut}`, 'in the bucket', [...store.keys()].map((k) => k.slice(6, 30)).join(' '));
} finally { children.forEach((c) => c.kill()); }
await wait(200);
process.exit(failed);
