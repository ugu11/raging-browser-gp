// Drives the real server with real browsers: import, private lobby, mod sharing, a full race, results.
// Run `npm run build` first. Uses installed Chrome, or the binary in $CHROME. Screenshots go to test/output.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';

// GAME_URL tests a page served from somewhere other than the game server.
const PORT = Number(process.env.E2E_PORT ?? 8099), GAME = process.env.GAME_URL ?? `http://localhost:${PORT}`, out = 'test/output', tmp = mkdtempSync(join(tmpdir(), 'rbgp-'));
mkdirSync(out, { recursive: true });
const enc = (s) => new TextEncoder().encode(s), read = async (p, f) => new Uint8Array(await p.read(f));
const carZip = join(tmp, 'car.zip'), trackZip = join(tmp, 'track.zip');
const car = buildBuiltinCar(), track = buildBuiltinTrack();
writeFileSync(carZip, zipSync({
  'content/cars/test_car/test_car.kn5': await read(car, 'starter.kn5'), 'content/cars/test_car/skins/teal/paint.dds': await read(car, 'skins/Teal/paint.dds'),
  'content/cars/test_car/ui/ui_car.json': enc('{"name":"Imported Coupe","specs":{"bhp":"520bhp","weight":"1150kg","topspeed":"300km/h"}}'),
}));
writeFileSync(trackZip, zipSync({
  'test_ring/test_ring.kn5': await read(track, 'raceway.kn5'), 'test_ring/ai/fast_lane.ai': await read(track, 'ai/fast_lane.ai'), 'test_ring/ui/ui_track.json': enc('{"name":"Imported Ring","length":"2.2 km"}'),
}));

const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: join(tmp, 'data') }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [];
const player = async (name) => {
  const ctx = await browser.newContext({ viewport: { width: 960, height: 600 } }), p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(`${name}: ${e.stack}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) errors.push(`${name}: ${m.text()}`); });
  p.setDefaultTimeout(25_000);
  await p.addInitScript((n) => localStorage.setItem('rbgp', JSON.stringify({ name: n, quality: 'low', volume: 0 })), name);
  return p;
};
const button = (p, name) => p.getByRole('button', { name, exact: true });
try {
  const [a, b] = await Promise.all([player('Ana'), player('Bo')]);
  await a.goto(`${GAME}/?debug`);
  await button(a, 'Change car').click();
  await a.setInputFiles('input[type=file]', process.env.CAR_MOD ?? carZip);
  await a.getByText('Added Imported Coupe.').waitFor();
  await a.screenshot({ path: `${out}/garage.png` });
  await button(a, 'Close').click();
  await a.getByRole('button', { name: 'Change', exact: true }).click();
  await a.setInputFiles('input[type=file]', trackZip);
  await a.getByText('Added Imported Ring.').waitFor();
  console.log('imported a car and a track');

  await a.getByRole('textbox', { name: 'Password (optional)' }).fill('box box');
  await button(a, 'Create private lobby').click();
  const code = await a.locator('.invite b').textContent();
  assert.match(code, /^[A-Z2-9]{6}$/);

  await b.goto(`${GAME}/?debug#${code}`);
  await button(b, 'Join lobby').click();
  await b.getByRole('textbox', { name: 'Password' }).fill('box box');
  await button(b, 'Join lobby').click();
  await b.getByText('Imported Ring').waitFor();
  await button(a, 'Fewer laps').click();
  await button(a, 'Fewer laps').click();
  const limits = (on) => b.waitForFunction((v) => app.lobby.settings.limits === v, on);
  await a.getByRole('switch', { name: 'Track limits' }).click();
  await limits(false);
  await a.getByRole('switch', { name: 'Track limits' }).click();
  await limits(true);
  // The host chooses the weather for both, whatever the other had picked.
  await button(a, 'Sunset').click();
  await button(a, 'Rain').click();
  await b.waitForFunction(() => app.lobby.settings.time === 'sunset' && app.lobby.settings.weather === 'rain');
  assert.equal(await button(b, 'Rain').count(), 0);
  await b.locator('.options b', { hasText: /^Rain$/ }).waitFor();
  await b.screenshot({ path: `${out}/lobby-guest.png` });
  await button(b, 'Ready').click();
  console.log('second player joined with the password and received both mods');
  await a.screenshot({ path: `${out}/lobby.png` });
  await button(a, 'Start race').click();
  await Promise.all([a, b].map((p) => p.waitForFunction(() => app.session?.started, null, { polling: 100 })));

  // Each has a wet evening on track, and dry figures for grip.
  const outside = () => Promise.all([a, b].map((p) => p.evaluate(() => { const { rain, wet, disc, sunColour } = app.stage.conditions; return { rain, wet, disc, sunColour, falling: app.session.rain.mesh.visible, grip: app.session.car.under.map((s) => s?.grip) }; })));
  const [ours, theirs] = await outside();
  assert.deepEqual(theirs, ours);
  assert.deepEqual([ours.rain, ours.wet, ours.falling], [1, 1, true]);
  assert.deepEqual(await a.evaluate(() => [JSON.parse(localStorage.rbgp).time, JSON.parse(localStorage.rbgp).weather]), ['sunset', 'rain']);
  console.log('both race in the rain the host chose');
  assert.equal(await b.evaluate(() => [...app.session.remotes.values()][0].view.model.specs.mass), 1150);
  await Promise.all([a.keyboard.down('ArrowUp'), b.keyboard.down('ArrowUp')]);
  await a.waitForTimeout(3500);
  await Promise.all([a, b].map((p, i) => p.screenshot({ path: `${out}/race-${i}.png` })));
  const seen = await Promise.all([a, b].map((p) => p.evaluate(() => ({ own: app.session.car.position.toArray(), other: [...app.session.remotes.values()][0].position.toArray(), v: app.session.car.forwardSpeed }))));
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[2] - q[2]);
  assert.ok(seen[0].v > 8, 'keyboard moves the car');
  assert.ok(dist(seen[0].own, seen[1].other) < 40, 'players see each other where they are');
  console.log('racing in sync', seen.map((s) => `${Math.round(s.v * 3.6)} km/h`).join(', '));

  // A dropped connection must not lose the seat.
  await b.evaluate(() => app.net.ws.close());
  await b.getByText('Reconnecting').waitFor();
  await b.waitForFunction(() => !app.reconnecting && app.self?.connected);
  assert.equal((await outside())[1].rain, 1);
  console.log('reconnected mid-race');

  // Move both cars along the line instead of waiting out a slow software-rendered lap.
  // The first one also runs wide onto the grass until it has used up its warnings and got a penalty.
  await Promise.all([a, b].map((p, i) => p.evaluate((wide) => {
    const s = app.session, line = s.track.spline, step = s.car.step.bind(s.car);
    let at = line.locate(...s.car.position.toArray()).s, n = 0;
    s.car.step = (c) => { step(c); at += 0.8; const q = line.sample(at), side = wide && !s.limits.penalty && ++n % 240 > 120 ? 11 : 0; s.car.position.set(q.x + Math.cos(q.heading) * side, q.y + (side ? 0 : 0.1), q.z - Math.sin(q.heading) * side); s.car.rotation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, q.heading); };
  }, i === 0)));
  await a.getByText('Track limits 1/3').waitFor();
  await a.screenshot({ path: `${out}/limits.png` });
  await a.getByText('Track limits. 5 second penalty').waitFor();
  await a.screenshot({ path: `${out}/penalty.png` });
  console.log('track limits: warnings, then a penalty');
  await Promise.all([a, b].map((p) => p.getByRole('heading', { name: /Results/ }).waitFor()));
  await a.waitForTimeout(500);
  await a.screenshot({ path: `${out}/results.png` });
  assert.equal(await a.locator('.results li').count(), 2);
  assert.equal(await a.getByText('Not finished').count(), 0);
  assert.equal(await a.getByText('Includes +5 s penalty').count(), 1);
  assert.equal(await a.getByText('No valid lap').count(), 1);
  await button(a, 'Back to lobby').click();
  await b.getByText('Lobby code').waitFor();
  assert.equal(await b.evaluate(() => app.stage.conditions.wet), 0);
  console.log('results shown, back in the lobby');
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  throw e;
} finally {
  await browser.close();
  server.kill();
}
