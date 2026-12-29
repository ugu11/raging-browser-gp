// Drives hot laps against records other drivers set, and beats them. Run `npm run build` first.
import assert from 'node:assert/strict';
import { button, drive, laps, open, out, slide, TRACK } from './hotlap.mjs';

const t = await open(Number(process.env.E2E_PORT ?? 8101)), { errors } = t;
try {
  const [ana, bo, me] = [await t.join('Ana'), await t.join('Bo Longname Racer 20'), await t.join('Mia')];
  const p = await t.page({ account: me }), row = (id) => p.locator(`[data-id=${id}Row]`);
  await drive(p);
  await row('world').getByText('None yet').waitFor();
  await row('car').getByText('None yet').waitFor();
  await p.keyboard.press('Escape'); await button(p, 'Back to menu').click();
  await t.call('POST', 'times', { track: TRACK, time: 10_000, car: 'Other car' }, ana.token);
  await t.call('POST', 'times', { track: TRACK, time: 59_999, car: 'Starter GT' }, bo.token);
  await drive(p);
  await row('world').getByText('0:10.000').waitFor();
  assert.equal(await row('world').locator('i').textContent(), 'Ana');
  assert.equal(await row('car').locator('b').textContent(), '0:59.999');
  assert.equal(await row('car').locator('i').textContent(), 'Bo Longname Racer 20');
  await slide(p, 0.6);
  await p.waitForTimeout(4000);
  await p.screenshot({ path: `${out}/records.png` });
  console.log('the world record and the one with this car are shown');
  await slide(p, 1.2);
  await laps(p, 1);
  await p.locator('[data-id=carBy]', { hasText: 'Mia' }).waitFor();
  assert.equal(await row('world').locator('i').textContent(), 'Ana');
  console.log('a new record with this car replaces the old one');
  // The next lap beats everybody.
  await slide(p, 2.4);
  await p.getByText(/number 1 on Starter Raceway, a new world record/).waitFor({ timeout: 60_000 });
  await p.locator('[data-id=worldBy]', { hasText: 'Mia' }).waitFor();
  await p.screenshot({ path: `${out}/records-beaten.png` });
  console.log('so does a new world record');

  // Not where drivers race for places or points.
  await p.evaluate(() => app.practice(true));
  await p.waitForFunction(() => app.session?.drift);
  await p.waitForTimeout(1500);
  assert.equal(await row('world').isVisible(), false);
  const phone = await t.page({ viewport: { width: 780, height: 360 }, hasTouch: true, isMobile: true });
  await drive(phone);
  await phone.locator('[data-id=worldBy]', { hasText: 'Mia' }).waitFor();
  await phone.waitForTimeout(6000);
  await phone.screenshot({ path: `${out}/records-phone.png` });
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { console.error(errors.join('\n')); await t.close(); }
