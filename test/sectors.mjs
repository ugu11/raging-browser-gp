// Drives laps in a real browser and checks the colour of each sector, also on a phone. Run `npm run build` first.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { fakeFirestore } from './fake-firestore.ts';

const PORT = Number(process.env.E2E_PORT ?? 8099), GAME = `http://localhost:${PORT}`, out = 'test/output';
mkdirSync(out, { recursive: true });
const fake = fakeFirestore();
await new Promise((r) => fake.listen(0, r));
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), FIRESTORE_EMULATOR_HOST: `localhost:${fake.address().port}`, S3_ENDPOINT: '', S3_BUCKET: '', S3_KEY_ID: '', S3_SECRET: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.on('data', (d) => { if (/leaderboards in/.test(d)) r(); }));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [], button = (p, name) => p.getByRole('button', { name, exact: true });
const page = async (options = {}, saved = {}) => {
  const p = await (await browser.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2, ...options })).newPage();
  p.on('pageerror', (e) => errors.push(e.stack));
  p.setDefaultTimeout(45_000);
  await p.addInitScript((s) => localStorage.setItem('rbgp', localStorage.getItem('rbgp') ?? JSON.stringify({ quality: 'low', volume: 0, ...s })), saved);
  await p.goto(`${GAME}/?debug`);
  return p;
};
/** Slides the car round the course, `app.pace` metres every step, and stands still at the share of a lap in `app.stop`. */
const drive = async (p) => {
  await button(p, 'Drive').click();
  await p.waitForFunction(() => app.session);
  await p.evaluate(() => {
    const s = app.session, line = s.track.spline, real = s.car.step.bind(s.car);
    let at = line.locate(...s.car.position.toArray()).s;
    app.pace = 0; app.stop = 0;
    s.car.step = (c) => { real(c); if (s.tracker.progress < app.stop) at += app.pace; const q = line.sample(at); s.car.position.set(q.x, q.y + 0.1, q.z); s.car.rotation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, q.heading); };
  });
};
const go = async (p, stop, pace) => { await p.evaluate(([s, v]) => { app.stop = s; app.pace = v; }, [stop, pace]); await p.waitForFunction((s) => app.session.tracker.progress >= s, stop); await p.waitForTimeout(200); };
const cells = (p) => p.locator('.sectors li').evaluateAll((l) => l.map((e) => [e.dataset.tone, e.getAttribute('aria-label')]));
const tones = async (p) => (await cells(p)).map(([t]) => t);
/** The bar is on the screen and clear of what else is there. */
const fits = async (p, others) => {
  const box = await p.locator('.sectors').boundingBox(), { width, height } = p.viewportSize();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, 'on the screen');
  for (const s of others) { const b = await p.locator(s).boundingBox(); assert.ok(box.x + box.width <= b.x || b.x + b.width <= box.x || box.y + box.height <= b.y || b.y + b.height <= box.y, `clear of ${s}`); }
};
try {
  const a = await page();
  await button(a, 'Sign in or create an account').click();
  await a.getByRole('tab', { name: 'Create account' }).click();
  await a.locator('dialog').getByLabel('Name').fill('Ana');
  await a.locator('dialog').getByLabel('Password').fill('correct horse');
  await button(a, 'Create account').click();
  await a.getByText('Welcome, Ana').waitFor();
  await drive(a);
  assert.deepEqual(await tones(a), ['', '', '']);
  await go(a, 0.4, 1.75);
  assert.deepEqual(await tones(a), ['green', '', '']);
  await go(a, 0.7, 2); await go(a, 1.01, 1.75);
  await a.getByText(/saved. You are number 1/).waitFor({ timeout: 60_000 });
  const board = await (await fetch(`${GAME}/api/times?track=builtin-track&layout=`)).json();
  assert.equal(board.sectors.length, 3);
  assert.equal(board.sectors.reduce((x, y) => x + y, 0), board.rows[0].time);
  await a.context().close();
  console.log('the sectors of a lap add up to it and are on the leaderboard');

  // Somebody else, who starts slower than the record and then beats a part of it.
  const b = await page(), asked = b.waitForResponse(/api\/times/);
  await drive(b);
  await asked;
  await go(b, 1.01, 1.5);
  assert.deepEqual(await tones(b), ['green', 'green', 'green']);
  await go(b, 1.4, 2.5); await go(b, 1.7, 1.75); await go(b, 1.98, 1.25);
  assert.deepEqual(await tones(b), ['purple', 'green', '']);
  await go(b, 2.02, 1.25);
  const all = await cells(b);
  assert.deepEqual(all.map(([t]) => t), ['purple', 'green', 'yellow']);
  assert.match(all[0][1], /^Sector 1, \d+\.\d{3}, fastest of anyone$/);
  assert.match(all[2][1], /slower than your best$/);
  await fits(b, ['.map', '.dash']);
  await b.screenshot({ path: `${out}/sectors.png` });
  await b.waitForTimeout(6500);
  assert.deepEqual(await tones(b), ['', '', '']);
  await go(b, 2.4, 2.25);
  await b.evaluate(() => app.session.tracker.invalidate());
  await b.waitForTimeout(200);
  const [[tone, said]] = await cells(b);
  assert.equal(tone, ''); assert.match(said, /lap invalid$/);
  await b.screenshot({ path: `${out}/sectors-invalid.png` });
  await b.context().close();
  console.log('purple, green and yellow, and no colour for an invalid lap');

  // On phones, with everything the timing block can hold.
  const phone = await page({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
  await drive(phone);
  await go(phone, 1.01, 1.5); await go(phone, 1.4, 2.5); await go(phone, 1.7, 1.75); await go(phone, 2.02, 1.25);
  assert.deepEqual(await tones(phone), ['purple', 'green', 'yellow']);
  await fits(phone, ['.pedals', '.stick', '.dash', '.taps', '.map', '.board']);
  await phone.screenshot({ path: `${out}/sectors-phone.png` });
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.waitForTimeout(400);
  await fits(phone, ['.pedals', '.stick', '.dash', '.taps', '.map', '.board']);
  await phone.screenshot({ path: `${out}/sectors-portrait.png` });
  // Those rows are for races, which show no records.
  await phone.evaluate(() => { for (const id of ['worldRow', 'carRow']) document.querySelector(`[data-id=${id}]`).hidden = true; for (const id of ['leftRow', 'limitsRow', 'penaltyRow']) { const e = document.querySelector(`[data-id=${id}]`); Object.defineProperty(e, 'hidden', { set() {} }); e.removeAttribute('hidden'); e.lastElementChild.textContent = '0:00'; } });
  await fits(phone, ['.map', '.pedals']);
  await phone.setViewportSize({ width: 844, height: 390 });
  await phone.waitForTimeout(400);
  await phone.screenshot({ path: `${out}/sectors-phone-full.png` });
  await fits(phone, ['.pedals', '.map']);
  await phone.context().close();
  console.log('fits on a phone, both ways up');

  // A car with a setup is not compared with records, and a server that does not answer is no trouble.
  const c = await page();
  await c.route('**/api/times*', () => {});
  await drive(c);
  await c.evaluate(() => { app.session.me.setup = {}; app.session.setSectorRecord([1e6, 1e6, 1e6]); });
  await go(c, 1.01, 2.25); await go(c, 1.4, 2.5);
  assert.deepEqual(await tones(c), ['green', '', '']);
  await c.context().close();
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  await Promise.all(browser.contexts().map((c, i) => c.pages()[0]?.screenshot({ path: `${out}/sectors-fail-${i}.png` })));
  throw e;
} finally {
  await browser.close();
  server.kill();
  fake.close(); fake.closeAllConnections();
}
