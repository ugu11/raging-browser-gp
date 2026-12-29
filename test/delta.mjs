// Drives laps faster and slower than the best one and reads the difference on the screen. Run `npm run build` first.
import assert from 'node:assert/strict';
import { button, drive, laps, open, out, slide } from './hotlap.mjs';

const t = await open(Number(process.env.E2E_PORT ?? 8102)), { errors } = t;
try {
  const p = await t.page(), delta = p.locator('[data-id=delta]'), read = async (q = p) => Number((await q.locator('[data-id=delta]').textContent()).replace('−', '-').replace('±', ''));
  await drive(p);
  await slide(p, 2);
  await laps(p, 1);
  // The way to the line does not count; the first lap has nothing to be compared with.
  const first = await p.evaluate(() => app.session.tracker.lapTimes[0]);
  assert.equal(await p.evaluate(() => Math.abs(app.session.personal.time - app.session.tracker.lapTimes[0]) < 1e-6), true);
  await p.waitForFunction(() => { const s = app.session.tracker; return s.progress - s.laps > 0.25; });
  const even = await read();
  assert.ok(Math.abs(even) < 0.6, `level with the best lap: ${even}`);
  await slide(p, 2.4);
  await p.waitForFunction(() => { const s = app.session.tracker; return s.laps === 1 && s.progress - s.laps > 0.8; });
  const ahead = await read();
  assert.ok(ahead < -0.4, `faster: ${ahead}`);
  assert.equal(await delta.getAttribute('data-state'), 'ahead');
  await p.screenshot({ path: `${out}/delta-ahead.png` });
  await laps(p, 2);
  await p.waitForTimeout(400);
  const whole = await p.evaluate(() => app.session.tracker.lapTimes[1] - app.session.tracker.lapTimes[0]);
  assert.ok(Math.abs((await read()) - whole) < 0.011, `the whole lap: ${await read()} for ${whole}`);
  console.log(`first lap ${first.toFixed(3)}; second: ${ahead} near the end, ${whole.toFixed(3)} at the line`);
  await slide(p, 1.4);
  await p.waitForFunction(() => { const s = app.session.tracker; return s.laps === 2 && s.progress - s.laps > 0.6; });
  const behind = await read();
  assert.ok(behind > 0.5, `slower: ${behind}`);
  await p.screenshot({ path: `${out}/delta-behind.png` });

  // The best lap is still there another day, and nowhere in a drift event.
  await p.reload();
  await drive(p);
  await p.waitForFunction(() => app.session.personal);
  await slide(p, 2);
  await p.waitForFunction(() => app.session.tracker.progress > 0.3);
  assert.equal(await delta.isVisible(), true);
  await p.evaluate(() => app.practice(true));
  await p.waitForFunction(() => app.session?.drift);
  await p.waitForTimeout(1000);
  assert.equal(await delta.isVisible(), false);
  console.log('kept for the next visit, and not shown when drifting');

  const phone = await t.page({ viewport: { width: 780, height: 360 }, hasTouch: true, isMobile: true });
  await drive(phone);
  await slide(phone, 2.4);
  await laps(phone, 1);
  await slide(phone, 2);
  await phone.waitForFunction(() => app.session.tracker.progress > 1.4);
  await phone.screenshot({ path: `${out}/delta-phone.png` });
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { console.error(errors.join('\n')); await t.close(); }
