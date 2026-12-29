import { expect, it } from 'vitest';
import { Delta } from '../src/game/delta.ts';
import { LapTrace } from '../src/game/lap-trace.ts';

/** A lap of so many seconds at a steady speed. */
const lap = (time: number) => new LapTrace(Array.from({ length: time * 10 + 1 }, (_, i) => ({ x: i, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, part: i / (time * 10) })), 0.1, time);

it('compares with the best lap at the same place, not at the same time', () => {
  const d = new Delta(), best = lap(60);
  expect(d.update(best, 30, 0.5, 0.01)).toBeCloseTo(0);
  expect(d.update(best, 29, 0.5, 0.01)).toBeCloseTo(-1);
  expect(d.update(best, 45, 0.7, 0.01)).toBeCloseTo(3);
  // Standing still, and going back.
  expect(d.update(best, 46, 0.7, 0.01)).toBeCloseTo(4);
  expect(d.update(best, 47, 0.69, 0.01)).toBeCloseTo(5.6);
});
it('says nothing without a best lap, or before the clock runs', () => {
  const d = new Delta();
  d.finish(60, null);
  expect(d.update(null, 5, 0.1, 0.01)).toBeNull();
  expect(d.update(lap(60), null, 0.1, 0.01)).toBeNull();
  expect(d.update(lap(60), 0.1, 0, 0.01)).toBeNull();
});
it('keeps the difference of a finished lap for a moment, then measures against the new best', () => {
  const d = new Delta();
  d.finish(58, lap(60));
  expect(d.update(lap(58), 0.1, 0.001, 0.1)).toBeCloseTo(-2);
  expect(d.update(lap(58), 2.9, 0.05, 2.7)).toBeCloseTo(-2);
  expect(d.update(lap(58), 5.8, 0.1, 0.5)).toBeCloseTo(0);
});
