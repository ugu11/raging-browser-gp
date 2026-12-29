// Two drivers race for longer than the host lets a connection live. Nobody may lose sight of the other.
// Run through test/vercel.mjs, which cuts connections off: CONNECTION_SECONDS=6 node test/vercel.mjs renew.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const button = (p, name) => p.getByRole('button', { name, exact: true });
const player = async (name) => {
  const p = await (await browser.newContext({ viewport: { width: 480, height: 300 } })).newPage();
  p.setDefaultTimeout(25_000);
  await p.addInitScript((n) => localStorage.setItem('rbgp', JSON.stringify({ name: n, quality: 'low', volume: 0 })), name);
  return p;
};
try {
  const [a, b] = await Promise.all([player('Ana'), player('Bo')]);
  await a.goto(`${process.env.GAME_URL}/?debug`);
  await button(a, 'Create private lobby').click();
  const code = await a.locator('.invite b').textContent();
  await b.goto(`${process.env.GAME_URL}/?debug#${code}`);
  await button(b, 'Join lobby').click();
  await button(b, 'Ready').click();
  await a.getByRole('button', { name: 'Start race' }).click();
  const watch = (p) => p.evaluate(() => {
    const seen = (window.seen = { gap: 0, lost: 0, sockets: new Set(), at: performance.now(), got: 0 }), receive = app.session.receive.bind(app.session);
    app.session.receive = (...x) => { const now = performance.now(); seen.gap = Math.max(seen.gap, now - seen.at); seen.at = now; seen.got++; receive(...x); };
    setInterval(() => { seen.sockets.add(app.net.ws); if (app.reconnecting || app.lobby.players.some((x) => !x.connected)) seen.lost++; }, 20);
  });
  await Promise.all([a, b].map((p) => p.waitForFunction(() => app.session?.started, null, { polling: 100 })));
  await Promise.all([a, b].map(watch));
  await a.waitForTimeout(20_000);
  for (const p of [a, b]) {
    const s = await p.evaluate(() => ({ ...seen, sockets: seen.sockets.size, phase: app.lobby.phase }));
    console.log(`${s.sockets} connections, ${s.got} positions received, longest silence ${Math.round(s.gap)} ms`);
    assert.ok(s.sockets >= 3 && s.lost === 0 && s.got > 100 && s.phase === 'race', JSON.stringify(s));
    assert.ok(s.gap < 1000, 'rivals keep moving');
  }
  console.log('PASS');
} finally { await browser.close(); }
