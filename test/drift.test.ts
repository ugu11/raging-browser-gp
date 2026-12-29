import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { cleanRuns } from '../server/drift.ts';
import { compareRuns, MAX_RATE } from '../shared/drift.ts';
import { decodeState, encodeState } from '../shared/protocol.ts';
import { loadCar } from '../src/ac/car.ts';
import { Spline } from '../src/ac/spline.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { bandOf, DriftScore, driftZones, LINK } from '../src/game/drift.ts';
import { TrackLimits } from '../src/game/limits.ts';
import { CarPhysics, STEP } from '../src/game/physics.ts';
import { LapTracker } from '../src/game/tracker.ts';
import { autopilot, gpu, limits as gpuLimits, type Model } from './helpers.ts';

const RAD = Math.PI / 180, UP = new THREE.Vector3(0, 1, 0);
let track: Track, model: Model;
beforeAll(async () => {
  track = await loadTrack(buildBuiltinTrack(), '', gpu, gpuLimits, () => {});
  model = await loadCar(buildBuiltinCar(), 'Cobalt', gpu, gpuLimits);
});

/** A car carried over open ground without a line, pointing where the test says. */
function carried(dt = STEP) {
  const wheels = { wheelsOn: 4 }, tracker = { progress: 0, s: 0, cut: false, lost: false };
  const score = new DriftScore({ spline: null } as Track, tracker as LapTracker, wheels);
  const car = { position: new THREE.Vector3(), rotation: new THREE.Quaternion(), velocity: new THREE.Vector3(), grounded: 4, shape: { wheelbase: 2.6 } as CarPhysics['shape'] };
  /** `angle` is how far the nose points left of where the car goes. `turn` bends its path, radians per second. */
  const go = (seconds: number, angle: number, { speed = 20, turn = 0, hit = 0 } = {}) => {
    let way = Math.atan2(car.velocity.x, car.velocity.z);
    for (let i = 0; i < Math.round(seconds / dt); i++) {
      way += turn * dt;
      car.velocity.set(Math.sin(way), 0, Math.cos(way)).multiplyScalar(speed);
      car.position.addScaledVector(car.velocity, dt);
      car.rotation.setFromAxisAngle(UP, way + angle * RAD);
      score.step(car, i ? 0 : hit, dt);
    }
  };
  return { score, go, wheels, car, tracker };
}
const worth = (angle: number, speed = 20, seconds = 1) => { const c = carried(); c.go(seconds, angle, { speed }); return c.score.base; };

describe('points for a slide', () => {
  it('grow with angle, speed and time, each up to a point', () => {
    expect(worth(25)).toBeGreaterThan(worth(15) * 1.3);
    expect(worth(40)).toBeGreaterThan(worth(25) * 1.3);
    expect(worth(65)).toBeCloseTo(worth(40));
    expect(worth(25, 20)).toBeGreaterThan(worth(25, 12) * 1.5);
    expect(worth(25, 60)).toBeCloseTo(worth(25, 30));
    expect(worth(25, 20, 2)).toBeCloseTo(worth(25, 20, 1) * 2, 0);
    expect(worth(-25)).toBeCloseTo(worth(25));
  });
  it('need a real slide, forwards and at speed', () => {
    for (const [angle, speed] of [[0, 30], [10, 30], [30, 8], [180, 20], [150, 5]] as const) expect(worth(angle, speed), `${angle} ${speed}`).toBe(0);
  });
  it('need the road under the car', () => {
    const grass = carried(); grass.wheels.wheelsOn = 1; grass.go(1, 30);
    const air = carried(); air.car.grounded = 0; air.go(1, 30);
    const short = carried(); short.tracker.cut = true; short.go(1, 30);
    expect([grass, air, short].map((c) => c.score.base)).toEqual([0, 0, 0]);
  });
  it('do not depend on how often they are counted', () => {
    const [a, b, c] = [1 / 60, 1 / 120, 1 / 480].map((dt) => { const c = carried(dt); c.go(1, 30); c.go(0.2, 0); c.go(1, -30); c.go(2, 0); return c.score.banked; });
    expect(Math.abs(a! - b!) / b!).toBeLessThan(0.03);
    expect(Math.abs(c! - b!) / b!).toBeLessThan(0.03);
  });
});

describe('a chain of slides', () => {
  it('is banked once the car has been straight for a moment', () => {
    const { score, go } = carried();
    go(1, 30);
    const { pending } = score;
    expect(pending).toBeGreaterThan(50);
    expect(pending % 10).toBe(0);
    go(LINK - 0.1, 0);
    expect(score.banked).toBe(0);
    go(0.2, 0);
    expect(score.banked).toBe(pending);
    expect(score.pending).toBe(0);
    expect(score.outcome).toEqual({ kind: 'banked', points: pending });
  });
  it('multiplies for every slide linked the other way, up to five times', () => {
    const { score, go } = carried(), seen: number[] = [];
    for (let i = 0; i < 7; i++) { go(0.6, i % 2 ? -30 : 30); go(0.2, 0); seen.push(score.multiplier); }
    expect(seen).toEqual([1, 2, 3, 4, 5, 5, 5]);
  });
  it('does not multiply for the same way again, a flick, or after a long pause', () => {
    const same = carried(); same.go(0.6, 30); same.go(0.3, 0); same.go(0.6, 30);
    expect(same.score.multiplier).toBe(1);
    const flick = carried(); for (let i = 0; i < 10; i++) flick.go(0.2, i % 2 ? -30 : 30);
    expect(flick.score.multiplier).toBe(1);
    const late = carried(); late.go(0.6, 30); late.go(LINK + 0.1, 0); late.go(0.6, -30);
    expect(late.score.multiplier).toBe(1);
  });
  it.each<[string, (c: ReturnType<typeof carried>) => void]>([
    ['Spun round', (c) => c.go(0.1, 120)],
    ['Hit something', (c) => c.go(0.1, 30, { hit: 6 })],
    ['Left the road', (c) => { c.wheels.wheelsOn = 0; c.go(0.5, 30); }],
    ['Came to a stop', (c) => c.go(0.1, 30, { speed: 2 })],
    ['Reset', (c) => c.score.lose('Reset')],
  ])('is lost, but nothing banked before it: %s', (why, end) => {
    const c = carried();
    c.go(1, 30); c.go(2, 0);
    const { banked } = c.score;
    c.go(1, 30); c.go(0.6, -30);
    const { pending } = c.score;
    end(c);
    expect(c.score.outcome).toMatchObject({ kind: 'lost', why });
    expect((c.score.outcome as { points: number }).points).toBeGreaterThanOrEqual(pending);
    c.wheels.wheelsOn = 4;
    c.go(2, 0);
    expect(c.score.banked).toBe(banked);
    expect(c.score.multiplier).toBe(1);
  });
  it('survives brushing a wall, two wheels off and a dip in the road', () => {
    const c = carried();
    c.go(1, 30); c.go(0.2, 30, { hit: 2 }); c.wheels.wheelsOn = 2; c.go(0.5, 30); c.wheels.wheelsOn = 0; c.car.grounded = 0; c.go(0.5, 5); c.wheels.wheelsOn = c.car.grounded = 4; c.go(2, 0);
    expect(c.score.banked).toBeGreaterThan(0);
  });
  it('counts over the line for the run it was started in', () => {
    const c = carried();
    c.go(1, 30);
    const { pending } = c.score;
    expect(c.score.endRun()).toBe(pending);
    c.go(1, 30); c.go(0.5, -30);
    c.score.endRun();
    expect(c.score.runs).toHaveLength(2);
    expect(c.score.best).toBe(Math.max(...c.score.runs));
    expect(c.score.banked).toBe(0);
  });
});

describe('farming', () => {
  it('pays for one time round a circle, not for more', () => {
    const c = carried(), circle = 7;
    c.go(circle, 30, { speed: 12, turn: (2 * Math.PI) / circle });
    const once = c.score.base;
    c.go(circle * 5, 30, { speed: 12, turn: (2 * Math.PI) / circle });
    expect(c.score.base).toBeLessThan(once * 1.05);
  });
  it('pays for each piece of the line once, however often it is driven', () => {
    const line = track.spline!, wheels = { wheelsOn: 4 }, tracker = { progress: 0.1, s: 0.1 * line.length, cut: false, lost: false };
    const score = new DriftScore(track, tracker as LapTracker, wheels), car = { position: new THREE.Vector3(), rotation: new THREE.Quaternion().setFromAxisAngle(UP, 0.5), velocity: new THREE.Vector3(0, 0, 20), grounded: 4, shape: model.shape };
    const over = () => { for (let i = 0; i < 120; i++) { tracker.progress = 0.1 + (i * 20 * STEP) / line.length; score.step(car, 0, STEP); } return score.base; };
    const once = over();
    expect(once).toBeGreaterThan(0);
    const twice = over(); // a quarter of a second of grace, once
    expect(twice).toBeLessThan(once * 1.26);
    for (let i = 0; i < 5; i++) over();
    expect(score.base).toBe(twice);
  });
  it('never beats what the server allows', () => {
    const c = carried();
    for (let i = 0; i < 20; i++) c.go(0.5, i % 2 ? -60 : 60, { speed: 60 });
    expect(c.score.pending).toBeLessThan(MAX_RATE * 10);
  });
});

describe('zones', () => {
  it('lie on the outside of the corners of a circuit, on the road', () => {
    const line = track.spline!, zones = driftZones(line);
    expect(zones.length).toBeGreaterThan(4);
    expect(new Set(zones.map((z) => z.outer)).size).toBe(2);
    for (const z of zones) {
      const middle = z.from + ((z.to - z.from + line.length) % line.length) / 2, p = line.sample(middle), [lo, hi] = bandOf(z, p);
      const turn = Math.sin(line.sample(middle + 8).heading - line.sample(middle - 8).heading);
      expect(Math.sign(turn)).toBe(-z.outer);
      expect(hi).toBeLessThanOrEqual(p.left + 1); expect(lo).toBeGreaterThanOrEqual(-p.right - 1);
      expect(z.outer > 0 ? lo : -hi).toBeGreaterThan(0);
    }
  });
  it('are left out where the line does not know the edges, or there is no line', () => {
    expect(driftZones(null)).toEqual([]);
    expect(driftZones(new Spline({ ...track.spline!.line, edges: false }))).toEqual([]);
  });
});

/** Drives laps with keys, with a pull on the handbrake in the corners when asked to. */
function drive(slides: boolean, frame: number) {
  const car = new CarPhysics(model.shape, model.specs, track.collider), at = track.spawns[0]!, line = track.spline!;
  car.place(at.position, at.heading);
  const tracker = new LapTracker(track, at, 1), limits = new TrackLimits(track, tracker, 'off'), score = new DriftScore(track, tracker, limits);
  tracker.start(0);
  let time = 0, hand = 0, rest = 0, left = 0, chains = 0;
  while (!tracker.finished && time < 200) {
    for (left += frame; left >= STEP; left -= STEP) {
      const keys = autopilot(track, car.position, car.heading, car.forwardSpeed);
      let bend = 0;
      for (const d of [6, 14, 22]) { const a = line.sample(tracker.s + d).heading, b = line.sample(tracker.s + d + 12).heading; bend += Math.atan2(Math.sin(b - a), Math.cos(b - a)) / 36; }
      hand -= STEP; rest -= STEP;
      if (slides && Math.abs(bend) > 1 / 90) {
        if (rest <= 0 && !score.sliding && car.forwardSpeed > 13) { hand = 0.45; rest = 1.85; }
        if (hand > 0) Object.assign(keys, { handbrake: true, steer: Math.sign(bend), throttle: 0, brake: 0 });
      }
      const hit = car.impact;
      car.step(keys);
      time += STEP;
      const lap = limits.step(car, time, STEP);
      if (tracker.finished && lap === null) break;
      score.step(car, car.impact > hit ? car.impact : 0, STEP);
      if (score.outcome?.kind === 'banked') chains++;
      score.outcome = null;
      if (lap !== null) score.endRun();
    }
    car.impact = 0;
  }
  return { runs: score.runs, chains };
}
describe('with a real car on a real track', () => {
  it('pays nothing for a clean fast lap and well for sliding round, the same at any frame rate', () => {
    expect(drive(false, 1 / 60).runs).toEqual([0]);
    const slides = drive(true, 1 / 60);
    expect(slides.runs[0]).toBeGreaterThan(1000);
    expect(slides.chains).toBeGreaterThan(4);
    expect(drive(true, 1 / 24)).toEqual(slides);
    expect(drive(true, 1 / 144)).toEqual(slides);
  });
});

describe('a stage driven more than once', () => {
  it('starts every run from the start and pays for the road again', () => {
    const n = 200, z = Float32Array.from({ length: n }, (_, i) => i * 4), flat = () => new Float32Array(n), wide = () => new Float32Array(n).fill(5);
    const spline = new Spline({ x: flat(), y: flat(), z, left: wide(), right: wide(), edges: true }), start = { position: new THREE.Vector3(0, 0, 2), heading: 0 };
    const stage = { spline, startS: 0, gates: [], spawns: [start] } as unknown as Track, tracker = new LapTracker(stage, start, 2, 0, false, true);
    const score = new DriftScore(stage, tracker, { wheelsOn: 4 }), car = { position: new THREE.Vector3(), rotation: new THREE.Quaternion().setFromAxisAngle(UP, 0.5), velocity: new THREE.Vector3(0, 0, 30), grounded: 4, shape: model.shape };
    expect(new LapTracker(stage, start, 2).totalLaps).toBe(1); // everywhere else a stage is driven once
    tracker.start(0);
    let time = 0;
    for (const run of [1, 2]) {
      car.position.copy(start.position);
      for (let lap: number | null = null; lap === null && time < 100;) { car.position.z += 30 * STEP; lap = tracker.update(car.position, 0, 30, true, (time += STEP)); score.step(car, 0, STEP); }
      expect(tracker.laps).toBe(run);
      expect(score.endRun()).toBeGreaterThan(500);
      if (run === 1) { expect(tracker.finished).toBe(false); tracker.restart(start); expect(tracker.progress).toBeLessThan(0.01); }
    }
    expect(tracker.finished).toBe(true);
    expect(Math.abs(score.runs[0]! - score.runs[1]!)).toBeLessThan(30);
    expect(tracker.lapTimes[1]).toBeCloseTo(tracker.lapTimes[0]!, 0);
  });
});

describe('what the server accepts', () => {
  it('takes whole points that fit the time and the runs before', () => {
    expect(cleanRuns([100, 2000], [100], 2, 60)).toEqual([100, 2000]);
    expect(cleanRuns(undefined, [100], 3, 60)).toEqual([100, 0, 0]);
    for (const bad of [[100], [90, 2000], [100, -10], [100, 1.5], [100, NaN], [100, '9'], 'x', null, {}, [100, 1e12], [100, MAX_RATE * 70]]) expect(cleanRuns(bad, [100], 2, 60), JSON.stringify(bad)).toBeNull();
  });
  it('ranks by the best run, then the next best', () => {
    const order = [[], [500, 900, 100], [900, 800], [0], [1000], [900, 500, 200]].sort(compareRuns);
    expect(order).toEqual([[1000], [900, 800], [900, 500, 200], [500, 900, 100], [0], []]);
    expect(compareRuns([5, 9], [9, 5])).toBe(0);
  });
  it('relays points in what used to be padding', () => {
    const s = { time: 1, x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, vx: 0, vy: 0, vz: 0, steer: 0, rpm: 0, gear: 1, braking: false, sliding: false, throttle: false, progress: 0 };
    const points = (v?: number) => decodeState(new DataView(encodeState({ ...s, points: v })), 0)!.points;
    expect([points(), points(12_340), points(9e9)]).toEqual([0, 12_340, 655_350]);
  });
});
