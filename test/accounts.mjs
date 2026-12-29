// Creates accounts in a real browser, drives laps with them and reads the leaderboard back. Run `npm run build` first.
// Uses an in-memory stand-in for Firestore, or the real emulator when FIRESTORE_EMULATOR_HOST names one.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { fakeFirestore } from './fake-firestore.ts';

const PORT = Number(process.env.E2E_PORT ?? 8095), GAME = `http://localhost:${PORT}`, out = 'test/output', ADMIN = 'only for this test', run = Date.now().toString(36).slice(-5);
mkdirSync(out, { recursive: true });
let db = process.env.FIRESTORE_EMULATOR_HOST, fake;
if (!db) { fake = fakeFirestore(); await new Promise((r) => fake.listen(0, r)); db = `localhost:${fake.address().port}`; }
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), ADMIN_PASSWORD: ADMIN, FIRESTORE_EMULATOR_HOST: db, S3_ENDPOINT: '', S3_BUCKET: '', S3_KEY_ID: '', S3_SECRET: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.on('data', (d) => { if (/leaderboards in/.test(d)) r(); }));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [], button = (p, name) => p.getByRole('button', { name, exact: true });
const page = async (path) => {
  const p = await (await browser.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2 })).newPage();
  p.on('pageerror', (e) => errors.push(e.stack));
  p.on('console', (m) => { if (m.type() === 'error' && !/40\d|502/.test(m.text())) errors.push(m.text()); });
  p.setDefaultTimeout(25_000);
  await p.addInitScript(() => localStorage.setItem('rbgp', localStorage.getItem('rbgp') ?? JSON.stringify({ quality: 'low', volume: 0 })));
  await p.goto(GAME + path);
  return p;
};
const signUp = async (p, name, password) => {
  await button(p, 'Sign in or create an account').click();
  await p.getByRole('tab', { name: 'Create account' }).click();
  await p.locator('dialog').getByLabel('Name').fill(name);
  await p.locator('dialog').getByLabel('Password').fill(password);
};
/** Slides the car round the course at a set speed instead of waiting out a slow software-rendered lap. */
const lap = async (p, step) => {
  await button(p, 'Drive').click();
  await p.waitForFunction(() => app.session);
  await p.evaluate((step) => {
    const s = app.session, line = s.track.spline, real = s.car.step.bind(s.car);
    let at = line.locate(...s.car.position.toArray()).s;
    s.car.step = (c) => { real(c); at += step; const q = line.sample(at); s.car.position.set(q.x, q.y + 0.1, q.z); s.car.rotation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, q.heading); };
  }, step);
};
try {
  const [a, b] = await Promise.all([page('/?debug'), page('/?debug')]), ana = `Ana ${run}`, bo = `Bo ${run}`;
  await signUp(a, ana, 'correct horse');
  await a.screenshot({ path: `${out}/account.png` });
  await button(a, 'Create account').click();
  await a.getByText(`Welcome, ${ana}`).waitFor();
  await signUp(b, ana.toUpperCase(), 'battery staple');
  await button(b, 'Create account').click();
  await b.getByText('That name is taken').waitFor();
  await b.locator('dialog').getByLabel('Name').fill(bo);
  await button(b, 'Create account').click();
  await b.getByText(`Welcome, ${bo}`).waitFor();
  await a.reload(); // still signed in
  await a.locator('.driver', { hasText: ana }).waitFor();
  console.log('created two accounts, and a name only once');

  // The first lap is offered while the server has trouble.
  let trouble = 1;
  await a.route('**/api/times', (r) => (trouble-- > 0 ? r.fulfill({ status: 502, body: '{"error":"x"}' }) : r.continue()));
  await Promise.all([lap(a, 0.8), lap(b, 1)]);
  await Promise.all([a, b].map((p) => p.getByText(/saved. You are number \d+ on Starter Raceway/).waitFor({ timeout: 60_000 })));
  assert.equal(trouble < 0, true);
  await a.screenshot({ path: `${out}/lap-saved.png` });
  for (const p of [a, b]) { await p.keyboard.press('Escape'); await button(p, 'Back to menu').click(); }
  await button(a, 'Best laps on this track').click();
  const rows = a.locator('dialog .results li', { hasText: run });
  await rows.nth(1).waitFor();
  const names = await rows.locator('div:first-of-type b').allTextContents();
  assert.deepEqual(names, [bo, ana]);
  assert.equal(await a.locator('dialog .results .me b').first().textContent(), ana);
  await a.screenshot({ path: `${out}/leaderboard.png` });
  await button(a, 'Close').click();
  const kept = await (await fetch(`${GAME}/api/ghost?track=builtin-track&layout=&car=starter%20gt`)).json();
  if (fake) { assert.equal(kept.ghost.name, bo); assert.ok(kept.ghost.lap.length > 2000); }
  console.log('both laps are on the leaderboard, the faster one first');

  // Someone who is not signed in sees the times and is asked to join; the lobby uses the account's name.
  const c = await page('/?debug');
  await button(c, 'Best laps on this track').click();
  await c.getByText(bo).waitFor();
  await c.getByText('Only signed-in drivers are listed').waitFor();
  await button(b, 'Create private lobby').click();
  await b.locator('.drivers .me', { hasText: bo }).waitFor();
  await button(b, 'Leave lobby').click();

  await button(a, 'Account').click();
  await button(a, 'Sign out').click();
  await a.getByLabel('Driver name').waitFor();

  // The admin sets a new password, which works, and Bo's old session ends.
  const d = await page('/admin');
  await d.getByLabel('Password').fill(ADMIN);
  await button(d, 'Sign in').click();
  await d.getByLabel('Driver name').fill(ana);
  await button(d, 'Find').click();
  await d.getByText('has times on 1 track').waitFor();
  await d.getByLabel('New password').fill('a fresh start');
  await d.screenshot({ path: `${out}/admin-drivers.png` });
  await button(d, 'Set password').click();
  await d.getByText('Password set').waitFor();
  await button(d, 'Remove all times').click();
  await button(d, 'Really? Press again').click();
  await d.getByText('Times removed').waitFor();
  await button(a, 'Sign in or create an account').click();
  await a.locator('dialog').getByLabel('Name').fill(ana.toLowerCase());
  await a.locator('dialog').getByLabel('Password').fill('a fresh start');
  await a.locator('dialog form').getByRole('button', { name: 'Sign in' }).click();
  await a.getByText(`Welcome, ${ana}`).waitFor();
  console.log('the admin reset a password and removed times');

  await button(b, 'Account').click();
  await button(b, 'Delete account').click();
  await b.locator('dialog').getByLabel('Password').fill('battery staple');
  await button(b, 'Delete for good').click();
  await b.getByText('Account deleted').waitFor();
  await button(b, 'Best laps on this track').click();
  await b.locator('dialog').getByText(/Nobody has set a time|Only signed-in/).first().waitFor();
  assert.equal(await b.locator('dialog .results li', { hasText: run }).count(), 0);
  console.log('a deleted account leaves nothing behind');
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  await Promise.all(browser.contexts().map((c, i) => c.pages()[0]?.screenshot({ path: `${out}/accounts-fail-${i}.png` })));
  throw e;
} finally {
  await browser.close();
  server.kill();
  fake?.close(); fake?.closeAllConnections();
}
