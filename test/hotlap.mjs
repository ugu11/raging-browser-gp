// Server, database and browser for the checks that drive hot laps. Run `npm run build` first.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { fakeFirestore } from './fake-firestore.ts';
import { encodeLap } from '../shared/lap.ts';

export const out = 'test/output', TRACK = { key: 'builtin-track', layout: '', name: 'Starter Raceway' };
export async function open(port) {
  mkdirSync(out, { recursive: true });
  const db = fakeFirestore(), GAME = `http://localhost:${port}`, errors = [];
  await new Promise((r) => db.listen(0, r));
  const server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(port), DATA_DIR: mkdtempSync(join(tmpdir(), 'rbgp-')), FIRESTORE_EMULATOR_HOST: `localhost:${db.address().port}`, S3_ENDPOINT: '', S3_BUCKET: '', S3_KEY_ID: '', S3_SECRET: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => server.stdout.on('data', (d) => { if (/leaderboards in/.test(d)) r(); }));
  const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const call = async (method, path, body, token) => {
    const r = await fetch(`${GAME}/api/${path}`, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  return {
    errors, call,
    /** A driver with an account and, where given, a session in the page. */
    join: (name) => call('POST', 'accounts', { name, password: 'correct horse' }),
    async page({ path = '/?debug', saved = {}, account, ...context } = {}) {
      const p = await (await browser.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2, ...context })).newPage();
      p.on('pageerror', (e) => errors.push(e.stack));
      p.on('console', (m) => { if (m.type() === 'error' && !/40\d|502/.test(m.text())) errors.push(m.text()); });
      p.setDefaultTimeout(30_000);
      await p.addInitScript(([s, a]) => { localStorage.getItem('rbgp') ?? localStorage.setItem('rbgp', s); if (a) localStorage.setItem('rbgp-account', a); }, [JSON.stringify({ quality: 'low', volume: 0, ...saved }), account ? JSON.stringify(account) : '']);
      await p.goto(GAME + path);
      return p;
    },
    async close() { await browser.close(); server.kill(); db.close(); db.closeAllConnections(); },
  };
}
export const button = (p, name) => p.getByRole('button', { name, exact: true });
export async function drive(p) { await button(p, 'Drive').click(); await p.waitForFunction(() => app.session); }
/** From here on the car follows the course at a set speed, in metres per step of 1/120 s, instead of a slow software-rendered lap. */
export const slide = (p, step) => p.evaluate((step) => {
  const s = app.session, line = s.track.spline;
  globalThis.pace = step;
  if (s.sliding) return;
  s.sliding = true;
  const real = s.car.step.bind(s.car);
  let at = line.locate(...s.car.position.toArray()).s;
  s.car.step = (c) => { real(c); at += globalThis.pace; const q = line.sample(at); s.car.position.set(q.x, q.y + 0.1, q.z); s.car.rotation.setFromAxisAngle({ x: 0, y: 1, z: 0 }, q.heading); s.car.velocity.set(Math.sin(q.heading), 0, Math.cos(q.heading)).multiplyScalar(globalThis.pace * 120); };
}, step);
export const laps = (p, n) => p.waitForFunction((n) => app.session.tracker.laps >= n, n, { timeout: 60_000 });
/** A lap of the starter track in so many seconds, `aside` metres off the line, as sent with a time. */
export const lapOn = (p, seconds, aside = 0) => p.evaluate(([seconds, aside]) => {
  const { spline: line, startS } = app.session.track, n = Math.ceil(seconds * 10);
  return Array.from({ length: n + 1 }, (_, i) => { const part = Math.min(1, i / (seconds * 10)), q = line.sample(startS + part * line.length); return { x: q.x + Math.cos(q.heading) * aside, y: q.y + 0.1, z: q.z - Math.sin(q.heading) * aside, qx: 0, qy: Math.sin(q.heading / 2), qz: 0, qw: Math.cos(q.heading / 2), part }; });
}, [seconds, aside]).then((samples) => Buffer.from(encodeLap(samples, 0.1, seconds)).toString('base64'));
