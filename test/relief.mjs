// Normal maps are easy to get inside out, and nothing fails when they are. This renders a bump lit from each side in a real
// browser and checks which side is bright. Needs Chrome, or the binary in $CHROME.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const made = await build({ configFile: false, logLevel: 'error', build: { write: false, minify: false, lib: { entry: 'test/relief-page.ts', formats: ['iife'], name: 'page' } }, define: { 'process.argv': '[]' } });
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addScriptTag({ content: [made].flat()[0].output[0].code });
  const look = (...a) => page.evaluate((x) => window.look(...x), a);
  const above = [0, 1, 1], left = [-1, 0, 1];
  const lit = (r, side, other, what) => { assert(r.mapped, `${what}: normal map in use`); assert(r[side] > r[other] + 25, `${what}: ${side} side is lit ${JSON.stringify(r)}`); };
  // A road is a different kind of material than a wall, and a kerb a third.
  for (const name of ['wall', 'asphalt', 'kerb']) for (const shading of [1, 2]) for (const map of ['plain', 'png', 'two-channel', 'swizzled']) {
    const what = `${name}, ${shading === 2 ? 'high' : 'medium'}, ${map}`;
    lit(await look(map, 'upright', above, false, shading, name), 'top', 'bottom', what);
    lit(await look(map, 'upright', left, false, shading, name), 'left', 'right', what);
  }
  // However the picture lies on the wall, and in a mirrored part of the model, a bump stays a bump.
  for (const layout of ['upright', 'mirrored', 'upside down', 'on its side']) for (const flipped of [false, true]) {
    const what = `${layout}${flipped ? ', mirrored model' : ''}`;
    lit(await look('plain', layout, above, flipped, 2, 'wall'), 'top', 'bottom', what);
    lit(await look('plain', layout, left, flipped, 2, 'wall'), 'left', 'right', what);
  }
  for (const map of ['picture', 'flat']) {
    const r = await look(map, 'upright', above, false, 2, 'wall');
    assert(!r.mapped && Math.abs(r.top - r.bottom) < 2, `${map} is not used as a normal map ${JSON.stringify(r)}`);
  }
  // Lacquered (0.5) and bare (1) surfaces both take txMaps, and black there means no shine.
  for (const max of [0.5, 1]) {
    const [on, off] = [await page.evaluate((m) => window.paint(255, m), max), await page.evaluate((m) => window.paint(0, m), max)];
    assert(on > off * 1.3, `txMaps takes the shine away: ${on} ${off}`);
  }
  for (const shading of [1, 2]) {
    const r = await page.evaluate((s) => window.ground(s), shading), what = JSON.stringify(r);
    assert(r.change > 0.03, `blades show ${what}`);
    assert(Math.abs(r.grown - r.bare) < r.bare * 0.25 && r.grown > r.red, `and are as green as the ground ${what}`);
    assert(r.on < r.beside * 0.97, `rubber darkens the racing line ${what}`);
    [80, 120, 50].forEach((v, k) => assert(Math.abs(r.read[k] - v) < 8, `texture read back ${what}`));
  }
  assert.deepEqual(errors, []);
  console.log(`relief ok (${JSON.stringify(await page.evaluate(() => window.gpu))})`);
} finally { await browser.close(); }
