import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { decodeLap, encodeLap, isLap, MAX_SAMPLES } from '../shared/lap.ts';
import { LapRecorder, LapTrace } from '../src/game/lap-trace.ts';

const UP = new THREE.Vector3(0, 1, 0);
/** Round a circle of 100 m at `v(t)` m/s, for laps of 628 m, with odd step sizes. The first metres are before the line. */
function drive(v: (t: number) => number, laps = 1, step = 1 / 120) {
  const rec = new LapRecorder(), p = new THREE.Vector3(), q = new THREE.Quaternion(), round = 200 * Math.PI, out: LapTrace[] = [], truth: { t: number; x: number; z: number }[] = [];
  let s = -5, start: number | null = null, lap = 0;
  for (let t = 0; out.length < laps && t < 5000; t += step) {
    const was = s;
    s += v(t) * step;
    // The moment the line was crossed lies between two steps.
    if (s >= lap * round) { start = t - step + (step * (lap * round - was)) / (s - was); lap++; }
    const a = s / 100;
    p.set(Math.sin(a) * 100, 1, Math.cos(a) * 100); q.setFromAxisAngle(UP, a + Math.PI / 2);
    if (lap === 1 && start !== null) truth.push({ t: t - start, x: p.x, z: p.z });
    const done = rec.step(start, t, p, q, s / round - (lap - 1));
    if (done) out.push(done);
  }
  return { laps: out, truth };
}

describe('recorded laps', () => {
  it('put the car where it was at any moment, also after travelling as text', () => {
    const { laps: [lap], truth } = drive((t) => 40 + 15 * Math.sin(t)), back = LapTrace.parse(String(lap))!, p = new THREE.Vector3(), q = new THREE.Quaternion();
    expect(back.time).toBeCloseTo(lap!.time, 4);
    for (const { t, x, z } of truth.filter((_, i) => i % 7 === 0).slice(3, -20)) {
      expect(back.at(t, p, q)).toBe(true);
      expect(Math.hypot(p.x - x, p.z - z)).toBeLessThan(0.05);
      expect(q.angleTo(new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(x, z) + Math.PI / 2))).toBeLessThan(0.01);
    }
    back.at(0, p, q); expect(p.distanceTo(new THREE.Vector3(0, 1, 100))).toBeLessThan(0.1);
    back.at(back.time, p, q); expect(p.distanceTo(new THREE.Vector3(0, 1, 100))).toBeLessThan(0.6);
    expect(back.at(back.time + 1, p, q)).toBe(false);
  });
  it('know when any part of the lap was done', () => {
    const { laps: [a, b] } = drive(() => 50, 2), length = (200 * Math.PI) / 50;
    for (const lap of [a!, b!]) {
      expect(lap.time).toBeCloseTo(length, 3);
      for (const f of [0.01, 0.25, 0.5, 0.77, 0.999]) expect(lap.timeAt(f)).toBeCloseTo(length * f, 2);
      expect(lap.timeAt(1)).toBe(lap.time);
      expect(lap.timeAt(0)).toBeNull();
    }
  });
  it('do not run backwards after a reset, nor drag the car across the track', () => {
    const s = (x: number, part: number) => ({ x, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, part }), lap = new LapTrace([s(0, 0), s(5, 0.3), s(10, 0.5), s(200, 0.4), s(205, 0.6), s(210, 1)], 0.1, 0.5), p = new THREE.Vector3(), q = new THREE.Quaternion();
    expect(lap.timeAt(0.45)).toBeCloseTo(0.175);
    expect(lap.timeAt(0.55)).toBeCloseTo(0.35);
    lap.at(0.24, p, q); expect(p.x).toBe(10);
    lap.at(0.26, p, q); expect(p.x).toBe(200);
  });
  it('stay small however long the lap', () => {
    const { laps: [lap] } = drive(() => 0.8, 1, 1 / 30), bytes = Uint8Array.from(atob(String(lap)), (c) => c.charCodeAt(0));
    expect(decodeLap(bytes)!.samples.length).toBeLessThanOrEqual(MAX_SAMPLES);
    expect(isLap(bytes, lap!.time)).toBe(true);
    for (const f of [0.2, 0.9]) expect(lap!.timeAt(f)! / lap!.time).toBeCloseTo(f, 3);
  });
  it('are refused when they are something else', () => {
    const one = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, part: 0 }, good = encodeLap(Array(11).fill(one), 0.1, 1);
    expect(isLap(good, 1)).toBe(true);
    expect(isLap(good, 2)).toBe(false);
    for (const bad of [new Uint8Array(), good.slice(0, 40), good.slice(0, -1), encodeLap(Array(11).fill(one), 0.1, 50), encodeLap(Array(11).fill(one), NaN, 1), encodeLap(Array(11).fill({ ...one, x: Infinity }), 0.1, 1)]) expect(decodeLap(bad)).toBeNull();
    expect(LapTrace.parse('not base64!')).toBeNull();
  });
});
