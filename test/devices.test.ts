import { describe, expect, it } from 'vitest';
import { nameOf, readAll, readPad, STEPS, WheelSetup, type Pad } from '../src/game/devices.ts';

const device = (id: string, axes: number[], buttons = 12, mapping = '') => ({ id, connected: true, mapping, axes, buttons: Array.from({ length: buttons }, () => ({ value: 0 })) }) satisfies Pad;
const xbox = () => device('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b12)', [0, 0, 0, 0], 17, 'standard');

/** Goes through setup the way a driver would. */
function teach(pads: ReturnType<typeof device>[], moves: (() => () => void)[]) {
  const s = new WheelSetup(pads);
  let now = 1;
  for (const move of moves) {
    const before = s.step, undo = move();
    for (let i = 0; i < 10; i++) s.update(pads, (now += 100));
    undo();
    s.update(pads, (now += 100));
    expect(s.step).toBe(before + 1);
  }
  return s;
}
const axis = (d: Pad, i: number, to: number) => () => { const a = d.axes as number[], was = a[i]!; a[i] = to; return () => { a[i] = was; }; };
const press = (d: Pad, i: number) => () => { const b = d.buttons[i] as { value: number }; b.value = 1; return () => { b.value = 0; }; };

describe('gamepads', () => {
  it('passes on how far the triggers are pressed', () => {
    const p = xbox(), at = (v: number) => { p.buttons[7]!.value = p.buttons[6]!.value = v; const { throttle, brake } = readPad(p); expect(brake).toBe(throttle); return throttle; };
    expect([at(0), at(0.02), at(1)]).toEqual([0, 0, 1]);
    for (const v of [0.25, 0.5, 0.75]) expect(at(v)).toBeCloseTo(v, 1);
  });
  it('steers left for a stick to the left, finely near the middle', () => {
    const p = xbox(), at = (x: number) => { p.axes[0] = x; return readPad(p).steer; };
    expect([at(0), at(0.08), at(-1), at(1)]).toEqual([0, 0, 1, -1]);
    expect(at(-0.5)).toBeGreaterThan(0.2);
    expect(at(-0.5)).toBeLessThan(0.4);
  });
  it('names controllers without the technical part', () => {
    expect(nameOf(xbox())).toBe('Xbox Wireless Controller');
    expect(nameOf({ id: '054c-0ce6-DualSense Wireless Controller' })).toBe('DualSense Wireless Controller');
  });
});

describe('wheels', () => {
  it('learns a wheel with separate pedals that rest at either end of their axis', () => {
    const base = device('MOZA R9', [0, 0], 40), pedals = device('Pedals', [1, -1, -1], 0), pads = [base, pedals];
    const s = teach(pads, [axis(base, 0, -0.2), axis(pedals, 0, -1), axis(pedals, 1, 0.6), press(base, 30)]);
    while (!s.done) s.skip();
    expect(s.wheel).toMatchObject({ steer: { id: 'MOZA R9', i: 0 }, throttle: { id: 'Pedals', i: 0 }, brake: { i: 1 }, handbrake: { kind: 'button', i: 30 } });
    const read = () => readAll(pads, s.wheel, 0.4)[0]!;
    expect(read()).toMatchObject({ steer: expect.closeTo(0), throttle: 0, brake: 0, handbrake: false, device: 'wheel' });
    base.axes[0] = -0.2; pedals.axes[0] = 0; pedals.axes[1] = 0.6;
    expect(read()).toMatchObject({ steer: expect.closeTo(0.5), throttle: expect.closeTo(0.5), brake: 1 });
    base.axes[0] = 0.8;
    expect(read().steer).toBe(-1);
  });
  it('passes on how far a handbrake lever is pulled, also one that clicks a button on the way', () => {
    const w = device('Wheel', [0, -1, -1]), lever = device('USB handbrake', [-1], 1), pads = [w, lever];
    const pull = () => { const a = axis(lever, 0, 1)(), b = press(lever, 0)(); return () => { a(); b(); }; };
    const s = teach(pads, [axis(w, 0, -0.5), axis(w, 1, 1), axis(w, 2, 1), pull]);
    expect(s.wheel!.handbrake).toMatchObject({ id: 'USB handbrake', kind: 'axis', i: 0 });
    const at = (v: number) => { lever.axes[0] = v; return readAll(pads, s.wheel, 1)[0]!.handbrake; };
    expect([at(-1), at(1)]).toEqual([0, 1]);
    expect(at(0)).toBeCloseTo(0.5);
  });
  it('learns pedals that share one axis', () => {
    const w = device('Old wheel', [0, 0]), s = teach([w], [axis(w, 0, -0.5), axis(w, 1, -1), axis(w, 1, 1)]);
    w.axes[1] = -0.5;
    expect(readAll([w], s.wheel, 1)[0]).toMatchObject({ throttle: expect.closeTo(0.5), brake: 0 });
    w.axes[1] = 1;
    expect(readAll([w], s.wheel, 1)[0]).toMatchObject({ throttle: 0, brake: 1 });
  });
  it('prefers the axis when a pedal presses a button too, and ignores a pedal pressed twice', () => {
    const w = device('Wheel', [0, -1, -1]), s = new WheelSetup([w]);
    const both = () => { const a = axis(w, 1, 1)(), b = press(w, 3)(); return () => { a(); b(); }; };
    let now = 1;
    const act = (m: () => () => void) => { const undo = m(); for (let i = 0; i < 6; i++) s.update([w], (now += 100)); undo(); s.update([w], (now += 100)); };
    act(axis(w, 0, -0.3)); act(both);
    expect(s.step).toBe(2);
    act(axis(w, 1, 1));
    expect(s.step).toBe(2);
    act(axis(w, 2, 1));
    expect(s.wheel).toMatchObject({ throttle: { kind: 'axis', i: 1 }, brake: { kind: 'axis', i: 2 } });
  });
  it('leaves pedals alone that have not reported yet, and survives unplugging', () => {
    const w = device('Quiet wheel', [0, 1]), s = teach([w], [axis(w, 0, -0.5), axis(w, 1, -1), press(w, 0)]);
    const fresh = device('Quiet wheel', [0, 0]); // after a reload everything reads 0
    expect(readAll([fresh], s.wheel, 1)[0]!.throttle).toBe(0);
    fresh.axes[1] = 0.1; readAll([fresh], s.wheel, 1);
    fresh.axes[1] = 0;
    expect(readAll([fresh], s.wheel, 1)[0]!.throttle).toBeCloseTo(0.5);
    expect(readAll([], s.wheel, 1)).toEqual([]);
  });
  it('does not read the wheel as a gamepad as well', () => {
    const w = { ...xbox(), id: 'Wheel in Xbox mode' }, pad = xbox(), s = teach([w, pad], [axis(w, 0, -0.5), press(w, 7), press(w, 6)]);
    expect(readAll([w, pad], s.wheel, 1).map((r) => r.device)).toEqual(['wheel', 'stick']);
    expect(STEPS.filter((x) => !x.optional)).toHaveLength(3);
  });
});
