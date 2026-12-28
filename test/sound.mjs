// Nobody listens to a test run, so this renders the game's sound in a real browser, measures it and writes samples
// to test/output/*.wav. Needs Chrome, or the binary in $CHROME.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const out = 'test/output';
mkdirSync(out, { recursive: true });
const made = await build({ configFile: false, logLevel: 'error', build: { write: false, minify: false, lib: { entry: 'test/sound-page.ts', formats: ['iife'], name: 'page' } }, define: { 'process.argv': '[]' } });
const code = [made].flat()[0].output[0].code;
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }) });
const page = await browser.newPage();
page.on('pageerror', (e) => { console.error(e); process.exitCode = 1; });
await page.addScriptTag({ content: code });

/** Renders a scene and unpacks its samples. */
async function scene(name, ...args) {
  const r = await page.evaluate(([n, a]) => scenes[n](...a), [name, args]), raw = Buffer.from(r.pcm, 'base64');
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2), left = new Float32Array(pcm.length / 2), right = new Float32Array(pcm.length / 2);
  for (let i = 0; i < left.length; i++) { left[i] = pcm[i * 2] / 32767; right[i] = pcm[i * 2 + 1] / 32767; }
  return { ...r, raw, left, right, mono: left.map((v, i) => (v + right[i]) / 2) };
}
function save(name, r) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + r.raw.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(r.rate, 24); h.writeUInt32LE(r.rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(r.raw.length, 40);
  writeFileSync(`${out}/${name}.wav`, Buffer.concat([h, r.raw]));
}
/** Power spectrum, Hann window, averaged over the signal. */
function spectrum(x, rate, size = 32768) {
  const p = new Float64Array(size / 2), re = new Float64Array(size), im = new Float64Array(size);
  for (let at = 0; at + size <= x.length; at += size / 2) {
    for (let i = 0; i < size; i++) { re[i] = x[at + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size)); im[i] = 0; }
    for (let i = 1, j = 0; i < size; i++) { let b = size >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; } }
    for (let n = 2; n <= size; n <<= 1) for (let k = 0; k < n / 2; k++) {
      const c = Math.cos((2 * Math.PI * k) / n), s = -Math.sin((2 * Math.PI * k) / n);
      for (let i = k; i < size; i += n) { const j = i + n / 2, a = re[j] * c - im[j] * s, b = re[j] * s + im[j] * c; re[j] = re[i] - a; im[j] = im[i] - b; re[i] += a; im[i] += b; }
    }
    for (let i = 0; i < p.length; i++) p[i] += re[i] ** 2 + im[i] ** 2;
  }
  return { p, hz: rate / size };
}
const energy = (s, from, to) => { let e = 0; for (let i = Math.max(1, Math.round(from / s.hz)); i < Math.min(s.p.length, to / s.hz); i++) e += s.p[i]; return e; };
const centroid = (s) => { let a = 0, b = 0; for (let i = 1; i < s.p.length; i++) { a += s.p[i] * i * s.hz; b += s.p[i]; } return a / b; };
const rms = (x, from = 0, to = x.length) => { let e = 0; for (let i = Math.round(from); i < to; i++) e += x[i] ** 2; return Math.sqrt(e / (to - from)); };
const db = (v) => 20 * Math.log10(Math.max(1e-6, v));
const tail = (r) => r.mono.subarray(r.rate * 0.5);
/** Strength of a tone against the sound on both sides of it, in dB per Hz. */
const line = (s, hz) => {
  const w = Math.max(hz * 0.015, 2 * s.hz), gap = Math.max(hz * 0.07, 2.5 * w);
  return 10 * Math.log10(energy(s, hz - w, hz + w) / ((energy(s, hz - gap - w, hz - gap + w) + energy(s, hz + gap - w, hz + gap + w)) / 2 + 1e-12));
};
/** Third-octave shape of a sound, loudness removed, in dB. */
const colour = (s) => { const b = Array.from({ length: 24 }, (_, i) => 50 * 2 ** (i / 3)).map((f) => 10 * Math.log10(energy(s, f / 1.122, f * 1.122) + 1e-9)), m = b.reduce((x, y) => x + y) / b.length; return b.map((v) => Math.max(v - m, -30)); };

try {
  const garage = await page.evaluate(() => scenes.garage), engines = await page.evaluate(() => scenes.engines);
  const FIRES = { I3: 3, I4: 4, I5: 5, I6: 6, F4: 4, F6: 6, V6: 6, V8: 8, V8F: 8, V10: 10, V12: 12, R2: 4 };

  // The firing frequency must be there, and in the right place, at any revs.
  const pitch = {}, looks = {}, weak = [];
  for (const [code, fires] of Object.entries(FIRES)) {
    const row = (pitch[code] = {});
    for (const rpm of [2400, 4000, 7500]) {
      const { cylinders, layout, flatPlane } = engines[code], r = await scene('steady', { mass: 1300, power: 300e3, topSpeed: 80, drive: 'RWD', gears: 6, maxRpm: 8000, engine: { cylinders, layout, flatPlane, aspiration: 'na' } }, rpm, 1), s = spectrum(tail(r), r.rate), f = (rpm / 120) * fires;
      row[`${rpm} rpm`] = `${f.toFixed(0)} Hz +${line(s, f).toFixed(0)} dB`;
      if (!(line(s, f) > 6)) weak.push(`${code} at ${rpm} rpm`);
      if (rpm === 4000) { looks[code] = colour(s); Object.assign(row, { 'half orders dB': (10 * Math.log10(energy(s, 10, f * 0.93) / energy(s, f * 0.93, f * 1.07))).toFixed(0), 'centroid Hz': centroid(s).toFixed(0), 'level dB': db(rms(tail(r))).toFixed(1) }); }
      if (rpm === 7500) row['over 14 kHz dB'] = (10 * Math.log10(energy(s, 14000, 24000) / energy(s, 20, 24000))).toFixed(0);
    }
  }
  console.table(pitch);
  assert.deepEqual(weak, [], 'the firing frequency stands out');
  const names = Object.keys(looks), apart = (a, b) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0) / a.length);
  let least = ['', 99];
  names.forEach((a, i) => names.slice(i + 1).forEach((b) => { const d = apart(looks[a], looks[b]); if (d < least[1]) least = [`${a} and ${b}`, d]; }));
  if (process.env.COLOURS) for (const n of names) console.log(n.padEnd(4), looks[n].map((v) => v.toFixed(0).padStart(4)).join(''));
  console.log(`most alike at 4000 rpm: ${least[0]}, ${least[1].toFixed(1)} dB apart on average per third octave`);
  assert.ok(least[1] > 2);

  // Real acceleration and braking for the five reference cars.
  const runs = {};
  for (const name of Object.keys(garage)) {
    const r = await scene('sweep', name);
    save(`engine-${name}`, r);
    // A click is a jump that the sound around it does not explain.
    const jump = (from, to) => { let m = 0; for (let i = Math.max(2, Math.round(from * r.rate)); i < to * r.rate; i++) m = Math.max(m, Math.abs(r.mono[i] - 2 * r.mono[i - 1] + r.mono[i - 2])); return m; };
    const over = r.mono.subarray(Math.round(r.rate * 17.15), Math.round(r.rate * 18.4)), ups = r.shifts.filter((t) => t > 2 && t < 17), worst = Math.max(0, ...ups.map((t) => jump(t - 0.005, t + 0.2) / jump(t - 0.3, t - 0.02)));
    runs[name] = { peak: r.peak.toFixed(2), 'idle dB': db(rms(r.mono, r.rate * 0.5, r.rate * 1.4)).toFixed(1), 'full dB': db(rms(r.mono, r.rate * 8, r.rate * 14)).toFixed(1), 'overrun dB': db(rms(r.mono, r.rate * 17.3, r.rate * 18.4)).toFixed(1), 'overrun peak/rms': (over.reduce((m, v) => Math.max(m, Math.abs(v)), 0) / rms(over)).toFixed(1), shifts: ups.length, 'worst step at a shift': worst.toFixed(2), 'ms per second': (r.ms / r.seconds).toFixed(1) };
    assert.ok(r.peak < 0.98 && worst < 2.5, `${name}: ${JSON.stringify(runs[name])}`);
  }
  console.table(runs);

  // Tyres: loudness against slip angle, and what the surface does to them.
  const tyres = {}, at = async (angle, speed, kind) => { const r = await scene('corner', angle, speed, kind), s = spectrum(tail(r), r.rate, 16384); return { r, s, db: db(rms(tail(r))) }; };
  for (const [what, ...a] of [['straight', 0.005, 40], ['0.6 g', 0.026, 40], ['1 g', 0.06, 40], ['at the limit', 0.13, 40], ['past it', 0.18, 40], ['sliding', 0.3, 40], ['sliding slowly', 0.3, 1], ['in the air', 0.3, 40, 'air'], ['kerb', 0.005, 40, 'kerb'], ['kerb, half speed', 0.005, 20, 'kerb'], ['grass', 0.005, 40, 'grass'], ['grass, sliding', 0.3, 40, 'grass'], ['gravel', 0.005, 40, 'sand']]) {
    const x = await at(...a);
    tyres[what] = { db: +x.db.toFixed(1), 'squeal band dB': +(10 * Math.log10(energy(x.s, 750, 1250) / energy(x.s, 20, 20000))).toFixed(1), 'centroid Hz': Math.round(centroid(x.s)) };
  }
  console.table(tyres);
  const loud = (k) => tyres[k].db;
  assert.ok(loud('0.6 g') > loud('straight') + 3 && loud('1 g') > loud('0.6 g') + 3 && loud('at the limit') > loud('1 g') + 3 && loud('sliding') >= loud('at the limit'));
  assert.ok(tyres.sliding['centroid Hz'] < tyres['at the limit']['centroid Hz'] && loud('sliding slowly') < -50 && loud('in the air') < loud('straight') + 1);

  const quiet = await scene('lap', 'flat-six', 40, true), full = await scene('lap', 'flat-six', 40), groups = { straight: [], corner: [], limit: [] }, step = quiet.rate / 60;
  save('lap-tyres-only', quiet); save('lap-flat-six', full);
  quiet.log.forEach((l, i) => { if (i > 120 && i < quiet.log.length - 8) groups[l.angle < 0.03 ? 'straight' : l.angle < 0.09 ? 'corner' : 'limit'].push(rms(quiet.mono, Math.round((i + 3) * step), Math.round((i + 7) * step))); });
  console.log('lap, tyres only:', Object.entries(groups).map(([k, v]) => `${k} ${db(v.sort((a, b) => a - b)[v.length >> 1]).toFixed(1)} dB (${v.length} frames)`).join(', '), `| with the engine ${db(rms(full.mono, full.rate * 3)).toFixed(1)} dB, peak ${full.peak.toFixed(2)}`);

  const busy = await scene('crowd', 8), far = await scene('crowd', 8, 12, false), alone = await scene('crowd', 8, 1), none = await scene('silent');
  save('crowd', busy);
  console.log(`12 cars at once: peak ${busy.peak.toFixed(3)}, ${(busy.ms / 80).toFixed(1)}% of one core; spread out peak ${far.peak.toFixed(3)}; one car ${(alone.ms / 80).toFixed(1)}%; nothing playing ${(none.ms / 20).toFixed(1)}%`);
  assert.ok(busy.peak < 0.98 && far.peak < 0.98);

  const by = await scene('flyby'), sec = (x, t) => x.subarray(t * by.rate, (t + 1) * by.rate), tone = (t) => { const s = spectrum(sec(by.mono, t), by.rate, 32768); let best = 0, hz = 0; for (let f = 700; f < 1400; f += s.hz) { const e = energy(s, f, f + 2 * s.hz); if (e > best) { best = e; hz = f; } } return hz; };
  save('fly-by', by);
  console.log(`fly-by at 60 m/s: 1000 Hz heard as ${tone(3.5).toFixed(0)} then ${tone(5.8).toFixed(0)} Hz, left/right ${db(rms(sec(by.left, 3.5)) / rms(sec(by.right, 3.5))).toFixed(0)} then ${db(rms(sec(by.left, 5.8)) / rms(sec(by.right, 5.8))).toFixed(0)} dB, voices left ${by.voices}`);

  for (const rpm of [3000, 4000, 6500]) {
    const r = await scene('recorded', rpm), s = spectrum(r.mono.subarray(r.rate), r.rate);
    console.log(`recording at ${rpm} rpm: ${rpm / 10} Hz +${line(s, rpm / 10).toFixed(0)} dB, level ${db(rms(tail(r))).toFixed(1)} dB`);
    assert.ok(line(s, rpm / 10) > 20);
  }
  // The test bank plays a tenth of the rpm off the throttle and a fifth on it.
  for (const [rpm, throttle] of [[2000, 0], [2000, 1], [3500, 1], [6500, 0], [6500, 1]]) {
    const r = await scene('banked', rpm, throttle), s = spectrum(r.mono.subarray(r.rate), r.rate), hz = rpm / (throttle ? 5 : 10);
    console.log(`sound bank at ${rpm} rpm, throttle ${throttle}: ${hz} Hz +${line(s, hz).toFixed(0)} dB, level ${db(rms(tail(r))).toFixed(1)} dB`);
    assert.ok(line(s, hz) > 20 && r.peak < 0.98);
  }
  console.log('PASS');
} finally { await browser.close(); }
