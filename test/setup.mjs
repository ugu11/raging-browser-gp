// Turns the new sliding physics on, sets the car up, drives and shows it in a lobby. Run `npm run build` first.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.E2E_PORT ?? 8099), GAME = `http://localhost:${PORT}/?debug`, out = 'test/output';
mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), S3_ENDPOINT: '', FIREBASE_SERVICE_ACCOUNT: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [];
try {
  const p = await (await browser.newContext({ viewport: { width: 960, height: 760 } })).newPage(), button = (name) => p.getByRole('button', { name, exact: true });
  p.on('pageerror', (e) => errors.push(e.stack));
  p.setDefaultTimeout(25_000);
  await p.addInitScript(() => { if (!localStorage.getItem('rbgp')) localStorage.setItem('rbgp', JSON.stringify({ name: 'Ana', quality: 'low', volume: 0 })); });
  await p.goto(GAME);
  await button('Setup').click();
  const on = p.getByRole('switch', { name: 'New sliding physics' });
  assert.equal(await on.getAttribute('aria-checked'), 'false');
  await on.click();
  await button('Easy drift').waitFor(); // the starter car is a sports car
  assert.deepEqual(await p.evaluate(() => app.saved.car.setup), {});
  const as = (kind) => p.evaluate((kind) => { app.cars[0].manifest.specs = { ...app.cars[0].manifest.specs, class: kind }; app.changed(); }, kind);
  await as('gt');
  await p.getByText('Racing cars cannot be set up').waitFor();
  await as('sports');
  await button('Easy drift').click();
  await button('Adjust it yourself').click();
  await p.getByLabel('Steering angle').fill('55');
  await p.screenshot({ path: `${out}/setup.png` });
  assert.deepEqual(await p.evaluate(() => app.saved.car.setup), { diff: 0.9, lock: 55 });
  await button('Close').click();
  // A slide on the throttle, in the real game: swing it out with the handbrake, then only throttle and steering.
  await button('Drive').click();
  await p.waitForFunction(() => app.session?.me.setup?.lock === 55);
  assert.equal(await p.evaluate(() => app.session.onBest), null); // not for the leaderboards
  console.log('setup: chosen, driven with, and off the leaderboards');
  const slid = await p.evaluate(() => {
    const { car } = app.session, V = car.velocity.constructor, step = (n, k, each) => { for (let i = 0; i < n * 120; i++) { car.step({ throttle: 0, brake: 0, steer: 0, handbrake: false, ...k }); each?.(); } };
    car.velocity.copy(new V(0, 0, 22).applyQuaternion(car.rotation));
    step(0.2, { steer: 1 }); step(0.4, { steer: 1, handbrake: true });
    const from = car.velocity.length();
    let on = 0;
    step(1.2, { steer: 1, throttle: 1 }, () => { if (car.sliding > 0.3) on += 1 / 120; });
    return { on, kept: car.velocity.length() / from };
  });
  assert(slid.on > 1 && slid.kept > 0.8, JSON.stringify(slid));
  await p.evaluate(() => app.leaveSession());
  await p.reload();
  await button('Create private lobby').click();
  await p.locator('.drivers').getByText('Own setup').or(p.locator('.drivers').getByText('New physics')).waitFor();
  await p.screenshot({ path: `${out}/setup-lobby.png` });
  await button('Setup').click();
  await on.click();
  await button('Close').click();
  await p.waitForFunction(() => !app.lobby.players[0].car.setup);
  console.log('setup: remembered, shown in the lobby, and switched off again');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { await browser.close(); server.kill(); }
