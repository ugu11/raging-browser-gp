// The place behind the menu follows the kind of race, which goes with the host into a lobby and comes back after driving.
// Run `npm run build` first. Same environment variables as e2e.mjs.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.E2E_PORT ?? 8096), GAME = `http://localhost:${PORT}/?debug`;
mkdirSync('test/output', { recursive: true });
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [], button = (p, name) => p.getByRole('button', { name, exact: true });
const page = async (saved = {}) => {
  const p = await (await browser.newContext({ viewport: { width: 1000, height: 640 } })).newPage();
  p.on('pageerror', (e) => errors.push(e.stack));
  p.setDefaultTimeout(20_000);
  await p.addInitScript((s) => localStorage.setItem('rbgp', localStorage.getItem('rbgp') ?? JSON.stringify({ quality: 'low', volume: 0, ...s })), saved);
  await p.goto(GAME);
  await p.waitForFunction(() => app.showroom.view);
  return p;
};
const place = (p) => p.evaluate(() => app.showroom.place), becomes = (p, x) => p.waitForFunction((v) => app.showroom.place === v, x);
try {
  const a = await page({ mode: 'nonsense' });
  assert.equal(await place(a), 'pits');
  const day = await a.evaluate(() => app.stage.conditions.sunColour);
  for (const [name, at] of [['Drift', 'meet'], ['Endurance', 'pits'], ['Rally stage', 'service']]) {
    await button(a, name).click();
    await becomes(a, at);
    await a.waitForTimeout(300);
    await a.screenshot({ path: `test/output/menu-${at}.png` });
  }
  assert.notEqual(await a.evaluate(() => app.stage.conditions.sunColour), day, 'each place has its own light');
  await a.reload();
  await a.waitForFunction(() => app.showroom.view);
  assert.equal(await place(a), 'service', 'the choice is remembered');
  console.log('places follow the kind of race');

  await button(a, 'Drive').click();
  await a.waitForFunction(() => app.session);
  assert.deepEqual(await a.evaluate(() => [!!app.session.drift, !!app.showroom.group.parent, app.stage.conditions.reach]), [false, false, undefined], 'nothing of the menu stays on track');
  await a.keyboard.press('Escape');
  await button(a, 'Back to menu').click();
  await becomes(a, 'service');
  assert.equal(await a.evaluate(() => app.stage.conditions === app.showroom.scene.conditions), true);
  await button(a, 'Drift').click();
  await button(a, 'Drive').click();
  await a.waitForFunction(() => app.session?.drift);
  await a.keyboard.press('Escape');
  await button(a, 'Back to menu').click();
  console.log('driving alone drifts only in drift mode, and the menu comes back');

  await button(a, 'Create private lobby').click();
  await a.waitForFunction(() => app.lobby?.settings.mode === 'drift');
  const b = await page();
  await b.goto(`${GAME}#${await a.locator('.invite b').textContent()}`);
  await b.reload();
  await button(b, 'Join lobby').click();
  await becomes(b, 'meet');
  await button(a, 'Rally stage').click();
  await Promise.all([becomes(a, 'service'), becomes(b, 'service')]);
  assert.equal(await b.evaluate(() => app.saved.mode), 'laps', 'a guest keeps their own choice');
  console.log('a lobby shows the same place to everyone');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { await browser.close(); server.kill(); }
