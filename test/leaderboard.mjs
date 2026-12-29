// Fills the leaderboards over the API and reads the page with the records of every track. Run `npm run build` first.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { fakeFirestore } from './fake-firestore.ts';

const PORT = Number(process.env.E2E_PORT ?? 9801), GAME = `http://localhost:${PORT}`, OFF = `http://localhost:${PORT + 1}`, out = 'test/output';
mkdirSync(out, { recursive: true });
const fake = fakeFirestore();
await new Promise((r) => fake.listen(0, r));
const serve = async (port, db) => {
  const s = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(port), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), ADMIN_PASSWORD: '', FIREBASE_SERVICE_ACCOUNT: '', FIRESTORE_EMULATOR_HOST: db, S3_ENDPOINT: '', S3_BUCKET: '', S3_KEY_ID: '', S3_SECRET: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => s.stdout.on('data', (d) => { if (/leaderboards (in|off)/.test(d)) r(); }));
  return s;
};
const servers = await Promise.all([serve(PORT, `localhost:${fake.address().port}`), serve(PORT + 1, '')]);
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [];
const page = async (url, width = 1000, init) => {
  const p = await (await browser.newContext({ viewport: { width, height: 760 }, deviceScaleFactor: 2 })).newPage();
  p.on('pageerror', (e) => errors.push(e.stack));
  p.on('console', (m) => { if (m.type() === 'error' && !/50\d/.test(m.text())) errors.push(m.text()); });
  p.setDefaultTimeout(20_000);
  await init?.(p);
  await p.goto(url);
  return p;
};
const api = async (method, path, body, token) => (await fetch(`${GAME}/api/${path}`, { method, body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} })).json();
try {
  const SPA = { key: 'a'.repeat(64), layout: '', name: 'Spa-Francorchamps' }, RING = { key: 'b'.repeat(64), layout: 'tourist', name: 'Nürburgring Nordschleife, Tourist' }, BUILTIN = { key: 'builtin-track', layout: '', name: 'Starter Raceway' };
  const NASTY = { key: 'c'.repeat(64), layout: 'x', name: '<img src=x onerror=alert(1)>' }, drivers = {};
  for (const name of ['Ana Ávila', 'Ben', 'Maximiliano da Silva']) drivers[name] = (await api('POST', 'accounts', { name, password: 'correct horse' })).token;
  for (const [name, track, time, car] of [
    ['Ana Ávila', SPA, 137_482, 'Ferrari 488 GT3 2018'], ['Ben', SPA, 139_120, 'Porsche 911 GT3 R'], ['Ana Ávila', SPA, 141_003, 'Starter GT'], ['Maximiliano da Silva', SPA, 152_640, 'Mazda MX-5 Cup'],
    ['Ben', RING, 438_905, 'Porsche 911 GT3 R'], ['Maximiliano da Silva', RING, 441_250, 'Ferrari 488 GT3 2018'], ['Ben', BUILTIN, 61_234, 'Starter GT'], ['Maximiliano da Silva', NASTY, 90_000, 'Mazda MX-5 Cup'],
    ['Ana Ávila', { ...SPA, key: 'd'.repeat(64) }, 140_000, 'Ferrari 488 GT3 2018'],
  ]) await api('POST', 'times', { track, time, car }, drivers[name]);

  const p = await page(`${GAME}/leaderboard`), rows = p.locator('.results li'), names = (q = p) => q.locator('.results li .where a').allTextContents(), track = p.getByLabel('Track'), car = p.getByLabel('Car');
  await rows.nth(4).waitFor();
  assert.deepEqual(await names(), ['<img src=x onerror=alert(1)>', 'Nürburgring Nordschleife, Tourist', 'Spa-Francorchamps (version aaaaaa)', 'Spa-Francorchamps (version dddddd)', 'Starter Raceway']);
  assert.match(await rows.nth(2).innerText(), /3 drivers[\s\S]*Ana Ávila[\s\S]*Ferrari 488[\s\S]*2:17\.482/);
  await p.screenshot({ path: `${out}/records.png` });

  // A car: its record wherever it has one, also where the driver was faster in another.
  await car.selectOption('Starter GT');
  await p.getByText('2:21.003').waitFor();
  assert.deepEqual(await names(), ['Spa-Francorchamps (version aaaaaa)', 'Starter Raceway']);
  assert.equal(new URL(p.url()).search, '?car=Starter+GT');
  await p.screenshot({ path: `${out}/records-car.png` });
  // On to one of those tracks by keyboard: the car stays, and so does the place on the page.
  await rows.first().getByRole('link').focus();
  await p.keyboard.press('Enter');
  await p.locator('ol.results').waitFor();
  assert.equal(await p.evaluate(() => document.activeElement.textContent), 'Spa-Francorchamps (version aaaaaa), Starter GT');
  assert.equal(await rows.count(), 1);
  await car.selectOption('');
  await rows.nth(2).waitFor();
  assert.deepEqual(await rows.locator('.times b').allTextContents(), ['2:17.482', '2:19.120', '2:32.640']);
  assert.deepEqual(await car.locator('option').allTextContents(), ['All cars', 'Ferrari 488 GT3 2018', 'Mazda MX-5 Cup', 'Porsche 911 GT3 R', 'Starter GT']);
  await p.screenshot({ path: `${out}/records-track.png` });
  await p.goBack(); await p.goBack();
  await p.getByText('1:01.234').waitFor();
  assert.equal(await car.inputValue(), 'Starter GT');
  assert.equal(await track.inputValue(), '');
  await p.goForward(); await p.goForward();
  await rows.nth(2).waitFor();
  const shared = await page(p.url(), 375);
  await shared.locator('.results li').nth(2).waitFor();
  assert.match(await shared.title(), /^Spa-Francorchamps/);
  await track.selectOption({ label: 'Starter Raceway' });
  await car.selectOption('Starter GT');
  await p.locator('ol.results').getByText('Ben').waitFor();
  await p.getByRole('button', { name: 'Show all' }).click();
  await rows.nth(4).waitFor();
  assert.equal(new URL(p.url()).search, '');
  console.log('both filters, the address, Back and a shared link agree');

  const wide = (q) => q.evaluate(() => document.body.scrollWidth - innerWidth);
  assert.equal(await wide(shared), 0);
  await shared.screenshot({ path: `${out}/records-phone-track.png` });
  const phone = await page(`${GAME}/leaderboard`, 375);
  await phone.locator('.results li').nth(4).waitFor();
  assert.equal(await wide(phone), 0);
  await phone.screenshot({ path: `${out}/records-phone.png` });
  const last = phone.getByRole('link', { name: 'Starter Raceway' });
  await phone.setViewportSize({ width: 375, height: 420 });
  await last.scrollIntoViewIfNeeded();
  assert.ok(await phone.evaluate(() => document.body.scrollTop) > 100);
  await last.click();
  await phone.locator('ol.results').waitFor();
  assert.ok((await phone.locator('h2').boundingBox()).y > 0);

  // A server that sleeps, then fails, then works.
  let answer;
  const slow = await page(`${GAME}/leaderboard?track=builtin-track&car=nothing%20like%20it`, 1000, (q) => q.route('**/api/records', async (r) => { if (answer) return r.continue(); await new Promise((ok) => { answer = ok; }); await r.fulfill({ status: 502, body: '{"error":"Out of reach"}' }); }));
  await slow.getByText('The server is waking up').waitFor();
  answer();
  await slow.getByRole('alert').getByText('Out of reach').waitFor();
  await slow.screenshot({ path: `${out}/records-error.png` });
  await slow.getByRole('button', { name: 'Try again' }).click();
  await slow.getByText('Nobody has set a time here with this car yet.').waitFor();
  const off = await page(`${OFF}/leaderboard`);
  await off.getByText('This server keeps no lap times.').waitFor();
  console.log('says when it waits, fails or has nothing');

  // From the game it opens beside it.
  const game = await page(`${GAME}/`), beside = async (name) => { const [q] = await Promise.all([game.waitForEvent('popup'), game.getByRole('link', { name }).click()]); await q.locator('.results li').first().waitFor(); return q; };
  assert.equal(new URL((await beside('Track records')).url()).pathname, '/leaderboard');
  await game.screenshot({ path: `${out}/records-menu.png` });
  await game.getByRole('button', { name: 'Best laps on this track' }).click();
  await game.getByText('1:01.234').waitFor();
  await game.screenshot({ path: `${out}/records-dialog.png` });
  await beside('Records of every track');
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  await Promise.all(browser.contexts().map((c, i) => c.pages()[0]?.screenshot({ path: `${out}/leaderboard-fail-${i}.png` })));
  throw e;
} finally {
  await browser.close();
  for (const s of servers) s.kill();
  fake.close(); fake.closeAllConnections();
}
