import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { areSectors, bestSectors } from '../shared/accounts.ts';
import { Spline } from '../src/ac/spline.ts';
import type { Gate, Spawn, Track } from '../src/ac/track.ts';
import { LapRecorder, type LapTrace } from '../src/game/lap-trace.ts';
import { sectorLines, Sectors } from '../src/game/sectors.ts';
import { LapTracker } from '../src/game/tracker.ts';

const N = 720, R = 100, ring = (f: (a: number) => number) => Float32Array.from({ length: N }, (_, i) => f((i / N) * 2 * Math.PI)), wide = new Float32Array(N).fill(6);
const spline = new Spline({ x: ring((a) => R * Math.sin(a)), y: new Float32Array(N), z: ring((a) => R * Math.cos(a)), left: wide, right: wide } as never), L = spline.length;
const at = (s: number, out = 0) => { const a = (s / L) * 2 * Math.PI; return new THREE.Vector3((R + out) * Math.sin(a), 0, (R + out) * Math.cos(a)); };
const gate = (part: number, out = 0): Gate => ({ left: at(part * L, out + 6), right: at(part * L, out - 6) });
const track = (gates: Gate[], startS = 0, line: Spline | null = spline) => ({ spline: line, startS, gates }) as unknown as Track;
const Q = new THREE.Quaternion(), sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

/** Drives round the ring from 10 m before the line. Speeds are for each third of the lap. */
function driver(on = track([gate(0)]), flying = true, laps = 0) {
  const from: Spawn = { position: at(-10), heading: 0 }, tracker = new LapTracker(on, from, laps, 0, flying), sectors = new Sectors(on, sectorLines(on)!), rec = new LapRecorder();
  let t = 0, s = -10;
  const d = {
    tracker, sectors, traces: [] as LapTrace[],
    step(v: number, onTrack = true) {
      t += 1 / 120; s += v / 120;
      const p = at(s), lap = tracker.update(p, Math.atan2(Math.cos((s / L) * 2 * Math.PI), -Math.sin((s / L) * 2 * Math.PI)), v, onTrack, t);
      const trace = rec.step(tracker.timed ? tracker.lapStart : null, t, p, Q, tracker.finished ? 1 : tracker.progress - tracker.laps);
      if (trace) d.traces.push(trace);
      sectors.step(tracker, t, lap);
      return lap;
    },
    /** To a share of the lap, counted from the first line. */
    to(end: number, v: number) { while (s < end * L) d.step(v); },
    lap(n: number, ...v: number[]) { d.to(n + 1 / 3 + 0.001, v[0]!); d.to(n + 2 / 3 + 0.001, v[1]!); d.to(n + 1.001, v[2]!); },
    reset() { const p = tracker.respawn(); s = Math.round(s / L - spline.locate(p.position.x, 0, p.position.z).s / L) * L + spline.locate(p.position.x, 0, p.position.z).s; },
    tones: () => sectors.shown(tracker, t).map((c) => c.tone), times: () => sectors.shown(tracker, t).map((c) => c.time),
  };
  return d;
}

describe('sector lines', () => {
  it('are where the track has its timing objects', () => {
    const lines = sectorLines(track([gate(0.1), gate(0.35), gate(0.9)], 0.1 * L))!;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBeCloseTo(0.25, 3); expect(lines[1]).toBeCloseTo(0.8, 3);
    expect(sectorLines(track([gate(0), gate(0.5)]))).toHaveLength(1);
  });
  it('are at thirds where those are missing or make no sense', () => {
    for (const gates of [[], [gate(0)], [gate(0), gate(0.6), gate(0.3)], [gate(0), gate(0.01), gate(0.5)], [gate(0), gate(0.4), gate(0.99)], [gate(0), gate(0.5, 60)], Array.from({ length: 9 }, (_, i) => gate(i / 9))]) expect(sectorLines(track(gates))).toEqual([1 / 3, 2 / 3]);
  });
  it('are the gates themselves without a racing line, and need more than one', () => {
    expect(sectorLines(track([gate(0), gate(0.2), gate(0.9)], 0, null))).toEqual([1 / 3, 2 / 3]);
    expect(sectorLines(track([gate(0)], 0, null))).toBeNull();
  });
});

describe('sectors', () => {
  it('add up to the lap time and are timed between steps', () => {
    const d = driver();
    // 34 cm a step, or 8 ms.
    d.to(1 / 3 + 0.001, 41);
    expect(d.times()).toHaveLength(1);
    d.to(1.001, 41);
    expect(d.sectors.lap).toHaveLength(3);
    expect(sum(d.sectors.lap)).toBe(Math.round(d.tracker.lapTimes[0]! * 1000));
    for (const t of d.sectors.lap) expect(Math.abs(t - (L / 3 / 41) * 1000)).toBeLessThan(1.5);
  });
  it('are green for a best, yellow for a slower one and purple only for beating the record', () => {
    const d = driver();
    d.lap(0, 40, 40, 40);
    expect(d.tones()).toEqual(['green', 'green', 'green']);
    d.sectors.setRecord([1, 2]); // split in another way
    d.sectors.setRecord([0, 1, 2].map((i) => Math.round((L / 3 / [45, 45, 60][i]!) * 1000)));
    d.lap(1, 50, 38, 42);
    expect(d.tones()).toEqual(['purple', 'yellow', 'green']);
    // Bests are kept for each sector, whichever lap they come from.
    d.lap(2, 48, 39, 41);
    expect(d.tones()).toEqual(['yellow', 'yellow', 'yellow']);
  });
  it('stay up for a moment into the next lap, and for good after the last', () => {
    const d = driver(undefined, true, 2);
    d.lap(0, 40, 40, 40);
    expect(d.times()).toHaveLength(3);
    d.to(1.3, 25);
    expect(d.times()).toEqual([]);
    d.lap(1, 40, 40, 40);
    for (let i = 0; i < 1200; i++) d.step(5);
    expect(d.times()).toHaveLength(3);
  });
  it('of an invalid lap have no colour and are no best', () => {
    const d = driver();
    d.lap(0, 40, 40, 40);
    d.to(1.34, 60);
    expect(d.tones()).toEqual(['green']);
    d.tracker.invalidate();
    expect(d.tones()).toEqual([null]);
    d.lap(1, 60, 60, 60);
    expect(d.tones()).toEqual([null, null, null]);
    expect(d.times()).toEqual(d.sectors.lap);
    d.lap(2, 50, 30, 30);
    expect(d.tones()).toEqual(['green', 'yellow', 'yellow']);
  });
  it('count the last crossing when a reset puts the car back before the line', () => {
    const d = driver();
    d.to(0.33, 40);
    while (d.times().length < 1) d.step(40, false); // runs wide over the line
    d.reset();
    d.step(0);
    expect(d.times()).toEqual([]);
    for (let i = 0; i < 240; i++) d.step(0);
    d.lap(0, 40, 40, 40);
    expect(d.sectors.lap[0]!).toBeGreaterThan((L / 3 / 40) * 1000 + 1900);
    expect(sum(d.sectors.lap)).toBe(Math.round(d.tracker.lapTimes[0]! * 1000));
    d.to(1.5, 40); d.reset(); d.to(1.6, 40);
    expect(d.times()).toHaveLength(1);
  });
  it('are compared with a lap from another day', () => {
    const before = driver(), d = driver();
    before.lap(0, 40, 50, 40);
    d.sectors.remember(before.traces[0]!);
    d.lap(0, 45, 45, 45);
    expect(d.tones()).toEqual(['green', 'yellow', 'green']);
  });
  it('work from gates alone, to the moment the lap is counted from', () => {
    const d = driver(track([gate(0), gate(0.25), gate(0.7)], 0, null));
    d.to(1.001, 40);
    const [a, b, c] = d.sectors.lap;
    expect(sum([a!, b!, c!])).toBe(Math.round(d.tracker.lapTimes[0]! * 1000));
    for (const [t, part] of [[a, 0.25], [b, 0.45], [c, 0.3]] as const) expect(Math.abs(t! - ((part * L) / 40) * 1000)).toBeLessThan(9);
    d.to(2.001, 45); d.to(3.001, 45);
    expect(sum(d.sectors.lap)).toBe(Math.round(d.tracker.lapTimes[2]! * 1000));
  });
});

describe('sectors on a leaderboard', () => {
  it('have to make up the lap', () => {
    expect(areSectors([20_000, 21_000, 19_002], 60_000)).toBe(true);
    for (const bad of [null, '1,2', [60_000], [20_000, 21_000, 20_000], [61_000, -1000], [30_000.5, 29_999.5], ['30000', 30_000], Array(7).fill(10_000)]) expect(areSectors(bad, Array.isArray(bad) && bad.length === 7 ? 70_000 : 60_000)).toBe(false);
  });
  it('count each at its best, among laps split the usual way', () => {
    expect(bestSectors([{ sectors: [1, 1] }, { sectors: [5, 9, 7] }, {}, { sectors: [6, 8, 7] }])).toEqual([5, 8, 7]);
    expect(bestSectors([{}, {}])).toBeUndefined();
  });
});
