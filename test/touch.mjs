// Drives with fingers on a phone-sized screen. Run `npm run build` first.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.E2E_PORT ?? 8098), out = 'test/output';
mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), S3_ENDPOINT: '', FIREBASE_SERVICE_ACCOUNT: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
const p = await context.newPage(), errors = [], button = (name) => p.getByRole('button', { name, exact: true });
p.on('pageerror', (e) => errors.push(e.stack));
p.setDefaultTimeout(20_000);
await p.addInitScript(() => localStorage.setItem('rbgp', localStorage.getItem('rbgp') ?? JSON.stringify({ quality: 'low', volume: 0 })));
const cdp = await context.newCDPSession(p), fingers = new Map();
const send = (type) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [...fingers].map(([id, [x, y]]) => ({ id, x, y })) });
const down = async (id, at) => { fingers.set(id, at); await send('touchStart'); }, move = async (id, at) => { fingers.set(id, at); await send('touchMove'); }, up = async (id) => { fingers.delete(id); await send('touchEnd'); };
const at = async (selector, dx = 0) => { const b = await p.locator(selector).boundingBox(); return [b.x + b.width * (0.5 + dx), b.y + b.height / 2]; };
const car = () => p.evaluate(() => { const c = app.session.car; return { throttle: c.throttle, steer: c.steer, braking: c.braking, v: c.forwardSpeed }; });
const settle = () => p.waitForTimeout(500);
try {
  await p.goto(`http://localhost:${PORT}/?debug`);
  await button('Drive').waitFor();
  await p.screenshot({ path: `${out}/touch-home.png` });
  await button('Drive').tap();
  await p.locator('.stick').waitFor();
  await down(1, await at('[data-pedal=throttle]'));
  await settle(); await settle();
  await down(2, await at('.stick'));
  await move(2, await at('.stick', -0.2)); await settle();
  let c = await car();
  assert.equal(c.throttle, 1);
  assert.ok(c.v > 3 && c.steer > 0.25 && c.steer < 0.75, `drives and steers left in part, got ${JSON.stringify(c)}`);
  await p.screenshot({ path: `${out}/touch.png` });
  await move(2, await at('.stick', 0.5)); await settle();
  assert.ok((await car()).steer < -0.95, 'full right');
  await move(1, await at('[data-pedal=brake]')); await p.waitForTimeout(150);
  c = await car();
  assert.ok(c.braking && c.throttle === 0, 'the thumb rolls from throttle to brake');
  await up(1); await up(2); await settle();
  c = await car();
  assert.ok(!c.braking && c.throttle === 0 && Math.abs(c.steer) < 0.01, 'lets go');
  await p.locator('[data-tap=camera]').tap();
  assert.equal(await p.evaluate(() => app.session.rig.mode), 1);
  console.log('joystick, pedals and buttons work with two thumbs');

  await p.locator('[data-tap=menu]').tap();
  await p.getByLabel('On-screen layout').selectOption('right');
  const grass = p.getByRole('switch', { name: '3D grass' });
  assert.ok(await grass.isDisabled(), 'no 3D grass on Low');
  assert.equal(await p.evaluate(() => app.session.grass), null);
  // Kept, along with every other setting. Nothing grows until the next race, which loads the track for Medium.
  await p.getByLabel('Graphics').selectOption('medium');
  assert.equal(await grass.getAttribute('aria-checked'), 'true');
  await grass.tap();
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem('rbgp')).grass), false);
  await grass.tap();
  await p.getByLabel('Graphics').selectOption('low');
  await p.screenshot({ path: `${out}/touch-settings.png` });
  await button('Keep driving').tap();
  assert.ok((await at('.stick'))[0] > 600 && (await at('[data-pedal=throttle]'))[0] < 200, 'sides swapped');
  await settle();
  await p.screenshot({ path: `${out}/touch-swapped.png` });
  await p.setViewportSize({ width: 390, height: 844 }); await settle();
  await p.screenshot({ path: `${out}/touch-portrait.png` });
  const boxes = await Promise.all(['.stick', '.pedals', '.dash', '.taps', '.map', '.timing'].map((s) => p.locator(s).boundingBox()));
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, 'nothing overlaps upright')));
  await p.keyboard.press('ArrowUp');
  await p.locator('.stick').waitFor({ state: 'hidden' });
  await p.touchscreen.tap(200, 300);
  await p.locator('.stick').waitFor();
  console.log('sides swap, and the controls make way for a keyboard');
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  await p.screenshot({ path: `${out}/touch-fail.png` });
  throw e;
} finally {
  await browser.close();
  server.kill();
}
