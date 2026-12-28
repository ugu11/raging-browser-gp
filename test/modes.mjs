// Drives an endurance race, a rally stage and qualifying with two browsers each. Run `npm run build` first.
// Name one of them to run only that: node test/modes.mjs rally
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.E2E_PORT ?? 8096), GAME = `http://localhost:${PORT}`, out = 'test/output';
mkdirSync(out, { recursive: true });
const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), S3_ENDPOINT: '', FIREBASE_SERVICE_ACCOUNT: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const errors = [], button = (p, name) => p.getByRole('button', { name, exact: true });
const player = async (name) => {
  const p = await (await browser.newContext({ viewport: { width: 960, height: 760 } })).newPage();
  p.on('pageerror', (e) => errors.push(`${name}: ${e.stack}`));
  p.setDefaultTimeout(25_000);
  await p.addInitScript((n) => localStorage.setItem('rbgp', JSON.stringify({ name: n, quality: 'low', volume: 0 })), name);
  return p;
};
/** Two drivers in a lobby, the host having picked a type of race. */
const lobby = async (type) => {
  const [a, b] = await Promise.all([player('Ana'), player('Bo')]);
  await a.goto(`${GAME}/?debug`);
  await button(a, 'Create private lobby').click();
  await b.goto(`${GAME}/?debug#${await a.locator('.invite b').textContent()}`);
  await button(b, 'Join lobby').click();
  await button(a, type).click();
  await b.locator('b', { hasText: new RegExp(`^${type}$`) }).waitFor();
  return [a, b];
};
const go = async (a, b, start = 'Start race') => { await button(b, 'Ready').click(); await button(a, start).click(); await Promise.all([a, b].map((p) => p.waitForFunction(() => app.session && app.lobby.startAt))); };
/** Slides the car along the course at a set speed as soon as it may go. */
const slide = (p, metres) => p.evaluate((metres) => {
  const s = app.session, line = s.track.spline, real = s.car.step.bind(s.car);
  let at = null;
  s.car.step = (c) => { real(c); if (!s.started) return; at ??= line.locate(...s.car.position.toArray()).s; at += metres; const q = line.sample(at); s.car.position.set(q.x, q.y + 0.1, q.z); s.car.rotation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, q.heading); };
}, metres);
const results = async (a, b) => {
  await Promise.all([a, b].map((p) => p.getByRole('heading', { name: /Results/ }).waitFor({ timeout: 80_000 })));
  return { names: await a.locator('.results li > div:first-of-type b').allTextContents(), times: await a.locator('.results .times > b').allTextContents() };
};

const races = {
  async endurance() {
    const [a, b] = await lobby('Endurance');
    await button(a, 'Longer race').click();
    await b.getByText('30 min').waitFor();
    await a.screenshot({ path: `${out}/endurance-lobby.png` });
    await a.evaluate(() => app.setLobby({ minutes: 1 }));
    await b.getByText('1 min').waitFor();
    await go(a, b);
    await Promise.all([slide(a, 0.5), slide(b, 1.1)]);
    await a.waitForFunction(() => app.session.time > 45, null, { timeout: 60_000 });
    await a.getByText('Time left').waitFor();
    await a.locator('.board li', { hasText: /Bo.*−\d lap/ }).waitFor();
    await a.screenshot({ path: `${out}/endurance.png` });
    await a.getByText('Time is up. Finish this lap').waitFor();
    const r = await results(a, b);
    await a.screenshot({ path: `${out}/endurance-results.png` });
    assert.deepEqual(r.names, ['Bo', 'Ana']);
    assert.match(r.times[0], /^\d laps$/);
    assert.match(r.times[1], /^−\d laps?$/);
    console.log('endurance: the most laps when time ran out wins', r.times.join(', '));
  },
  async rally() {
    const [a, b] = await lobby('Rally stage');
    assert.equal(await a.getByText('Car contact').count(), 0);
    await a.screenshot({ path: `${out}/rally-lobby.png` });
    await go(a, b);
    await Promise.all([slide(a, 0.7), slide(b, 0.9)]);
    await a.waitForFunction(() => app.session.started);
    assert.equal(await b.evaluate(() => app.session.started), false);
    await b.getByText(/You start in \d+ s/).waitFor();
    await b.screenshot({ path: `${out}/rally-wait.png` });
    await b.waitForFunction(() => app.session.started);
    const line = await b.evaluate(() => { const s = app.session; return Math.abs(s.tracker.s - s.track.spline.locate(...s.track.spawns[0].position.toArray()).s); });
    assert.ok(line < 60, 'sets off from the front of the grid');
    // Bo is behind on the road and ahead on time.
    await b.locator('.board li').first().filter({ hasText: 'Bo' }).waitFor();
    await b.locator('.board li', { hasText: /Ana\+\d/ }).waitFor();
    await b.screenshot({ path: `${out}/rally.png` });
    const r = await results(a, b);
    await a.screenshot({ path: `${out}/rally-results.png` });
    assert.deepEqual(r.names, ['Bo', 'Ana']);
    assert.match(r.times[1], /^\+\d+\.\d{3}$/);
    console.log('rally: the fastest wins, whoever set off first', r.times.join(', '));
  },
  async qualifying() {
    const [a, b] = await lobby('Laps');
    await button(a, 'Fewer laps').click();
    await button(a, 'Fewer laps').click();
    await button(a, 'More qualifying laps').click();
    await b.locator('.options b', { hasText: /^1 lap$/ }).waitFor();
    await a.screenshot({ path: `${out}/qualifying-lobby.png` });
    await go(a, b, 'Start qualifying');
    await Promise.all([slide(a, 0.8), slide(b, 1.1)]);
    await a.getByText('Qualifying lap').waitFor();
    await a.getByText('The clock starts at the line').waitFor();
    await a.locator('.board li').first().filter({ hasText: /Bo.*0:\d\d\.\d{3}/ }).waitFor({ timeout: 60_000 });
    await a.screenshot({ path: `${out}/qualifying.png` });
    await Promise.all([a, b].map((p) => p.getByRole('heading', { name: /Starting grid/ }).waitFor({ timeout: 60_000 })));
    await a.screenshot({ path: `${out}/qualifying-grid.png` });
    assert.deepEqual(await a.locator('.results li > div:first-of-type b').allTextContents(), ['Bo', 'Ana']);
    await button(a, 'Start race').click();
    await Promise.all([a, b].map((p) => p.waitForFunction(() => app.session && app.lobby.startAt)));
    // Pole is the first slot, and everyone agrees on it.
    const slot = (p) => p.evaluate(() => { const s = app.session, near = (v) => s.track.spawns.findIndex((q) => Math.hypot(q.position.x - v.x, q.position.z - v.z) < 2); return [near(s.car.position), near([...s.remotes.values()][0].position)]; });
    assert.deepEqual([await slot(a), await slot(b)], [[1, 0], [0, 1]]);
    await Promise.all([slide(a, 1.1), slide(b, 0.9)]);
    const r = await results(a, b);
    assert.deepEqual(r.names, ['Ana', 'Bo']);
    console.log('qualifying: the best lap starts first, then the race counts');
  },
};
try {
  for (const name of process.argv[2] ? [process.argv[2]] : Object.keys(races)) await races[name]();
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (e) {
  console.error(errors.join('\n'));
  await Promise.all(browser.contexts().map((c, i) => c.pages()[0]?.screenshot({ path: `${out}/modes-fail-${i}.png` })));
  throw e;
} finally {
  await browser.close();
  server.kill();
}
