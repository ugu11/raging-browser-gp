// Drives the admin page in a real browser, then checks a player gets the result without importing anything.
// Run `npm run build` first. Same environment variables as e2e.mjs.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';

const PORT = Number(process.env.E2E_PORT ?? 8097), GAME = process.env.GAME_URL ?? `http://localhost:${PORT}`, out = 'test/output', tmp = mkdtempSync(join(tmpdir(), 'rbgp-')), PASSWORD = 'only for this test';
mkdirSync(out, { recursive: true });
const enc = (s) => new TextEncoder().encode(s), read = async (p, f) => new Uint8Array(await p.read(f)), car = buildBuiltinCar(), track = buildBuiltinTrack(), zip = join(tmp, 'mods.zip');
writeFileSync(zip, zipSync({
  'content/cars/test_car/test_car.kn5': await read(car, 'starter.kn5'), 'content/cars/test_car/skins/teal/paint.dds': await read(car, 'skins/Teal/paint.dds'),
  'content/cars/test_car/ui/ui_car.json': enc('{"name":"Club Coupe","specs":{"bhp":"520bhp","weight":"1150kg","topspeed":"300km/h"}}'),
  'content/tracks/test_ring/test_ring.kn5': await read(track, 'raceway.kn5'), 'content/tracks/test_ring/ai/fast_lane.ai': await read(track, 'ai/fast_lane.ai'), 'content/tracks/test_ring/ui/ui_track.json': enc('{"name":"Club Ring"}'),
}));
const start = async (data) => {
  const s = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: join(tmp, data), ADMIN_PASSWORD: PASSWORD }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => s.stdout.on('data', (d) => { if (/Admin page at/.test(d)) r(); }));
  return s;
};
let server = await start('data');
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [], button = (p, name) => p.getByRole('button', { name, exact: true });
const page = async (path, size = { width: 1100, height: 760 }, scale = 1) => {
  const p = await (await browser.newContext({ viewport: size, deviceScaleFactor: scale })).newPage();
  p.on('pageerror', (e) => errors.push(e.stack));
  p.on('console', (m) => { if (m.type() === 'error' && !/40[14]|CORS|ERR_FAILED|ERR_CONNECTION_REFUSED/.test(m.text())) errors.push(m.text()); });
  p.setDefaultTimeout(20_000);
  await p.addInitScript(() => localStorage.setItem('rbgp', localStorage.getItem('rbgp') ?? JSON.stringify({ quality: 'low', volume: 0 })));
  await p.goto(GAME + path);
  return p;
};
try {
  const a = await page('/admin', undefined, 2);
  await a.getByLabel('Password').fill('not it');
  await button(a, 'Sign in').click();
  await a.getByText('Wrong password').waitFor();
  await a.getByLabel('Password').fill(PASSWORD);
  await button(a, 'Sign in').click();
  await a.getByText('No cars added yet').waitFor();
  await a.setInputFiles('input[type=file]', zip);
  await a.getByText('Added Club Coupe, Club Ring.').waitFor();
  assert.equal(await a.locator('.outline path').count(), 1);
  console.log('signed in and added a car and a track from one zip');

  await button(a, 'Edit Club Coupe').click();
  await a.getByLabel('Name').fill('Club Rocket');
  await a.getByLabel('Power (hp)').fill('800');
  await a.getByLabel('Weight (kg)').fill('900');
  await a.getByLabel('Driven wheels').selectOption('AWD');
  await a.getByLabel('Engine sound').selectOption('F6');
  await a.getByLabel('Air intake').selectOption('turbo');
  await a.screenshot({ path: `${out}/admin.png` });
  await button(a, 'Save').click();
  await a.getByText('800 hp, 900 kg, AWD, 300 km/h').waitFor();
  await button(a, 'Edit Club Rocket').click(); // the form shows what was saved
  assert.deepEqual([await a.getByLabel('Power (hp)').inputValue(), await a.getByLabel('Driven wheels').inputValue(), await a.getByLabel('Type').inputValue(), await a.getByLabel('Engine sound').inputValue(), await a.getByLabel('Air intake').inputValue()], ['800', 'AWD', '', 'F6', 'turbo']);
  await button(a, 'Cancel').click();
  await button(a, 'Edit Club Rocket').click();
  assert.equal(await a.getByLabel('Type').locator('option').first().textContent(), 'As in the mod (Sports car)');
  await a.getByLabel('Type').selectOption('gt');
  await a.screenshot({ path: `${out}/admin-type.png` });
  await button(a, 'Save').click();
  await a.locator('.editor').waitFor({ state: 'detached' });
  await button(a, 'Edit Club Rocket').click();
  assert.equal(await a.getByLabel('Type').inputValue(), 'gt');
  await button(a, 'Cancel').click();
  await button(a, 'Edit Club Ring').click();
  await a.getByLabel('Name').fill('Our Ring');
  await button(a, 'Save').click();
  await a.getByText('Our Ring').waitFor();
  console.log('renamed both and retuned the car');

  // With a bucket (S3_* set), a new machine with an empty disk must carry on where the old one stopped.
  const direct = [];
  if (process.env.S3_ENDPOINT) {
    await new Promise((r) => { server.once('exit', r); server.kill(); });
    server = await start('new-disk');
    await a.reload();
    await a.getByLabel('Password').fill(PASSWORD);
    await button(a, 'Sign in').click();
    await a.getByText('Our Ring').waitFor();
    if (process.env.EXPECT_DIRECT === '0') await a.getByText('The bucket does not accept downloads').waitFor();
    else assert.equal(await a.getByText('The bucket does not accept downloads').count(), 0);
    console.log('restarted with an empty disk, nothing lost');
  }
  const p = await page('/?debug');
  p.on('response', (r) => { if (r.url().includes('X-Amz-Signature')) direct.push(r.status()); });
  await button(p, 'Change car').click();
  const row = p.locator('.mods li', { hasText: 'Club Rocket' });
  await row.getByText('From this server').waitFor();
  assert.equal(await row.getByRole('button', { name: 'Remove' }).count(), 0);
  await row.getByRole('button', { name: 'Select' }).click();
  await p.getByText('800 hp, 900 kg, AWD').waitFor();
  await button(p, 'Change').click();
  await p.locator('.mods li', { hasText: 'Our Ring' }).getByRole('button', { name: 'Select' }).click();
  await button(p, 'Drive').click();
  await p.waitForFunction(() => app.session);
  assert.deepEqual(await p.evaluate(() => { const s = app.session.car.specs; return [s.mass, s.drive, Math.round(s.power / 745.7), app.session.track.spline.length > 1000, app.session.me.model.engine.layout, app.session.me.model.engine.aspiration]; }), [900, 'AWD', 800, true, 'flat', 'turbo']);
  assert.equal(await p.evaluate(() => app.session.car.specs.class), 'gt');
  console.log(`a player drives them without importing anything, ${direct.filter((s) => s === 200).length} files straight from the bucket`);
  if (process.env.EXPECT_DIRECT) assert.equal(direct.filter((s) => s === 200).length, Number(process.env.EXPECT_DIRECT));

  await p.reload(); // the choice survives, and nothing is downloaded twice
  await p.getByRole('heading', { name: 'Club Rocket' }).waitFor();
  await a.getByRole('switch', { name: 'Show Club Rocket to players' }).click();
  await a.getByText('Hidden', { exact: true }).waitFor();
  await button(a, 'Delete Our Ring').click();
  await button(a, 'Really delete Our Ring?').click();
  await a.getByText('No tracks added yet').waitFor();
  await p.reload();
  await p.getByRole('heading', { name: 'Starter GT' }).waitFor();
  await p.getByText('Starter Raceway').waitFor();
  console.log('hidden and deleted items are gone for players');

  await a.setViewportSize({ width: 390, height: 760 });
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits a phone');
  await a.evaluate(() => sessionStorage.setItem('rbgp-admin', 'old'));
  await button(a, 'Try again').or(a.getByRole('switch').first()).first().click();
  await a.getByText('Your session ended').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  await Promise.all(browser.contexts().map((c, i) => c.pages()[0]?.screenshot({ path: `${out}/admin-fail-${i}.png` })));
  throw e;
} finally {
  await browser.close();
  server.kill();
}
