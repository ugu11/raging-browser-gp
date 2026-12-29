// Mods stored uncompressed are compressed from the admin page, and the chosen track is there before anyone presses Drive.
// Run `npm run build` first. Same environment variables as e2e.mjs.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { gzipSync } from 'node:zlib';
import { Pack } from '../src/ac/pack.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';

const PORT = Number(process.env.E2E_PORT ?? 8095), GAME = `http://localhost:${PORT}`, data = mkdtempSync(join(tmpdir(), 'rbgp-')), dir = join(data, 'catalog'), PASSWORD = 'only for this test';
mkdirSync(dir, { recursive: true });
mkdirSync('test/output', { recursive: true });
const items = [];
for (const [pack, name] of [[buildBuiltinCar(), 'Old Car'], [buildBuiltinTrack(), 'Old Ring']]) {
  // A pack of its own: the game has the originals built in.
  const { files: _, ...manifest } = pack.manifest, bytes = Buffer.from(await pack.blob.arrayBuffer()), key = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(dir, key), bytes);
  items.push({ key, size: bytes.length, manifest: { ...manifest, name }, name, visible: true, addedAt: 1 });
}
writeFileSync(join(dir, 'catalog.json'), JSON.stringify(items));
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: data, ADMIN_PASSWORD: PASSWORD }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const button = (p, name) => p.getByRole('button', { name, exact: true }), errors = [];
const page = async (path, saved = {}) => {
  const p = await (await browser.newContext({ viewport: { width: 1000, height: 640 } })).newPage();
  p.on('pageerror', (e) => errors.push(e.stack));
  p.setDefaultTimeout(20_000);
  await p.addInitScript((s) => localStorage.setItem('rbgp', localStorage.getItem('rbgp') ?? JSON.stringify({ quality: 'low', volume: 0, ...s })), saved);
  await p.goto(GAME + path);
  return p;
};
const [car, track] = items, kept = (p) => p.evaluate(() => new Promise((ok) => { indexedDB.open('raging-browser-gp').onsuccess = (e) => { const q = e.target.result.transaction('entries').objectStore('entries').getAll(); q.onsuccess = () => ok(q.result.map((x) => x.key)); }; }));
try {
  const early = await page('/?debug', { track: { key: track.key, layout: '', name: 'Old Ring' } }); // still stored loose
  await early.waitForFunction(() => window.app);
  await assert.doesNotReject(async () => { for (let i = 0; !(await kept(early)).includes(track.key); i++) { assert.ok(i < 100, 'the chosen track is fetched ahead'); await early.waitForTimeout(100); } });
  console.log('an uncompressed track arrives before anyone presses Drive');

  const a = await page('/admin');
  await a.getByLabel('Password').fill(PASSWORD);
  await button(a, 'Sign in').click();
  await a.getByText('2 mods are stored uncompressed').waitFor();
  await a.screenshot({ path: 'test/output/compress.png' });
  await button(a, 'Compress now').click();
  await a.getByText('Compressed. Players now download').waitFor();
  assert.equal(await a.getByText('stored uncompressed').count(), 0);
  const now = JSON.parse(readFileSync(join(dir, 'catalog.json'), 'utf8'));
  for (const i of now) { assert.ok(i.packed < i.size, `${i.packed} of ${i.size}`); assert.equal(readFileSync(join(dir, i.key)).length, i.packed); }
  assert.deepEqual(now.map((i) => [i.name, i.addedAt]), [['Old Car', 1], ['Old Ring', 1]]);
  console.log('compressed from the admin page:', now.map((i) => `${i.name} ${i.size} -> ${i.packed}`).join(', '));

  const p = await page('/?debug', { car: { key: car.key, name: 'Old Car' }, track: { key: track.key, layout: '', name: 'Old Ring' } });
  await button(p, 'Drive').click();
  await p.waitForFunction(() => app.session);
  assert.deepEqual((await kept(p)).sort(), [car.key, track.key].sort());
  await p.reload();
  const asked = [];
  p.on('request', (r) => { if (r.url().includes(track.key) || r.url().includes(car.key)) asked.push(r.url()); });
  await button(p, 'Drive').click();
  await p.waitForFunction(() => app.session);
  assert.deepEqual(asked, []);
  console.log('driven from the compressed mods, and not fetched again');

  // Real mods are hundreds of MB. Small ones hide a download that is held up by the menu drawing its car.
  const { files: _, ...about } = buildBuiltinTrack().manifest, token = await a.evaluate(() => sessionStorage.getItem('rbgp-admin'));
  for (const how of ['loose', 'compressed']) {
    const big = Buffer.from(await Pack.build(about, [{ path: 'noise', data: new Uint8Array(randomBytes(60e6)) }]).blob.arrayBuffer()), key = createHash('sha256').update(big).digest('hex');
    const res = await fetch(`${GAME}/api/admin/catalog/${key}`, { method: 'PUT', headers: { authorization: `Bearer ${token}` }, body: how === 'loose' ? big : gzipSync(big, { level: 1 }) });
    assert.ok(res.ok, await res.text());
    const q = await page('/?debug');
    await q.evaluate((key) => localStorage.setItem('rbgp', JSON.stringify({ quality: 'low', volume: 0, track: { key, layout: '', name: 'Big Ring' } })), key);
    await q.reload();
    const start = Date.now();
    while (!(await kept(q)).includes(key)) { assert.ok(Date.now() - start < 20_000, `60 MB ${how} takes too long`); await q.waitForTimeout(200); }
    console.log(`60 MB ${how} is there ${Date.now() - start} ms after opening the game`);
    await q.context().close();
  }

  // Old ones go, except the last five of each kind.
  const left = await p.evaluate(async () => {
    const db = await new Promise((ok) => { indexedDB.open('raging-browser-gp').onsuccess = (e) => ok(e.target.result); }), t = db.transaction('entries', 'readwrite'), s = t.objectStore('entries');
    s.clear();
    for (let i = 1; i <= 8; i++) s.put({ key: `old${i}`, manifest: { kind: 'car', id: 'x', name: 'x', files: [] }, size: 1, borrowed: true, addedAt: Date.now() - 30 * 86400_000, usedAt: Date.now() - (10 + i) * 86400_000 });
    s.put({ key: 'mine', manifest: { kind: 'car', id: 'x', name: 'x', files: [] }, size: 1, borrowed: false, addedAt: 1 });
    await new Promise((ok) => { t.oncomplete = ok; });
  }).then(async () => { await p.evaluate(() => localStorage.clear()); await p.reload(); await button(p, 'Drive').waitFor(); for (let i = 0; i < 50 && (await kept(p)).includes('old8'); i++) await p.waitForTimeout(200); return kept(p); });
  assert.deepEqual(left.filter((k) => /^(old|mine)/.test(k)).sort(), ['mine', 'old1', 'old2', 'old3', 'old4', 'old5']);
  console.log('keeps the last five');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { await browser.close(); server.kill(); }
