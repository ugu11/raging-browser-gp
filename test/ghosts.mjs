// Drives against each kind of ghost. Run `npm run build` first.
import assert from 'node:assert/strict';
import { button, drive, lapOn, laps, open, out, slide, TRACK } from './hotlap.mjs';

const t = await open(Number(process.env.E2E_PORT ?? 8103)), { errors } = t;
/** Metres the ghost is ahead of the car along the track, or null when it is not there. */
const ahead = (p) => p.evaluate(() => {
  const s = app.session, g = s.ghost, { spline: line } = s.track;
  if (!g?.root.visible) return null;
  const at = (q) => line.locate(q.x, q.y, q.z).s, d = at(g.root.position) - at(s.pos);
  return d - Math.round(d / line.length) * line.length;
});
const part = (p, lap, f) => p.waitForFunction(([lap, f]) => { const s = app.session.tracker; return s.laps === lap && s.progress - lap > f; }, [lap, f], { timeout: 60_000 });
try {
  const [ana, bo, me] = [await t.join('Ana'), await t.join('Bob'), await t.join('Mia')], p = await t.page({ account: me });
  await drive(p);
  const note = (text) => p.locator('[data-id=note]', { hasText: text }).waitFor();
  await p.keyboard.press('g');
  await note('No best lap here yet with this car');
  await p.keyboard.press('g');
  await note('No ghost for this record yet');
  await t.call('POST', 'times', { track: TRACK, time: 14_000, car: 'Other car', carKey: 'not-here', lap: await lapOn(p, 14, 4) }, ana.token);
  await t.call('POST', 'times', { track: TRACK, time: 16_000, car: 'Starter GT', carKey: 'builtin-car', lap: await lapOn(p, 16, -4) }, bo.token);
  await p.keyboard.press('g');
  await p.waitForFunction(() => app.session.ghost?.lap.time === 16);
  console.log('says why there is no ghost, and finds the record with the same car');

  await p.evaluate(() => app.setGhost('mine'));
  // The first lap has the wait at the start in it, the second one does not.
  await slide(p, 1.25);
  await laps(p, 2);
  await part(p, 2, 0.3);
  const level = await ahead(p);
  assert.ok(level === null || Math.abs(level) < 3, `level with my own lap at the same speed: ${level}`);
  await slide(p, 1.0);
  await part(p, 2, 0.45);
  const mine = await ahead(p);
  assert.ok(mine > 5 && mine < 160, `my ghost pulls away when I am slower: ${mine}`);
  await p.screenshot({ path: `${out}/ghost-mine.png` });
  await p.evaluate(() => app.setGhost('world'));
  await laps(p, 3);
  await part(p, 3, 0.05);
  await p.waitForFunction(() => app.session.ghost);
  // My lap was the best, so its ghost is the record's now.
  assert.equal(await p.evaluate(() => Math.round(app.session.ghost.lap.time * 1000)), (await t.call('GET', 'times?track=builtin-track&layout=')).rows[0].time);
  console.log(`own ghost ${mine.toFixed(0)} m ahead of a slower lap; my record took over the world's ghost`);

  const board = await t.call('GET', 'times?track=builtin-track&layout=');
  const time = board.rows[0].time - 1000;
  await t.call('POST', 'times', { track: TRACK, time, car: 'Other car', carKey: 'not-here', lap: await lapOn(p, time / 1000, 4) }, ana.token);
  await p.evaluate(() => app.practice(false));
  await p.waitForFunction((s) => app.session?.ghost?.lap.time === s, time / 1000);
  await slide(p, 1.3);
  await part(p, 0, 0.12);
  await p.screenshot({ path: `${out}/ghost-world.png` });
  await p.keyboard.press('Escape');
  await p.locator('dialog').getByLabel('Ghost').selectOption('car');
  await p.screenshot({ path: `${out}/ghost-settings.png` });
  await button(p, 'Keep driving').click();
  await p.waitForFunction((s) => app.session.ghost && app.session.ghost.lap.time !== s, time / 1000);
  await p.reload();
  await drive(p);
  await p.waitForFunction(() => app.session.ghost);
  console.log('chosen in the settings too, and remembered');

  // Drifting and racing have none.
  await p.evaluate(() => app.practice(true));
  await p.waitForFunction(() => app.session?.drift);
  await p.keyboard.press('g');
  await note('Ghosts are for practice and qualifying');
  assert.equal(await p.evaluate(() => app.session.ghost), null);
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { console.error(errors.join('\n')); await t.close(); }
