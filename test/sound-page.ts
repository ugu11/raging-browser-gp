// Runs inside the browser for sound.mjs: plays scenes through the real sound code into memory.
import * as THREE from 'three';
import { engineOf, ENGINES } from '../src/ac/engine.ts';
import { readBank, wavOf } from '../src/ac/bank.ts';
import type { CarSpecs } from '../src/ac/pack.ts';
import { loadTrack } from '../src/ac/track.ts';
import { buildBuiltinTrack } from '../src/builtin.ts';
import { placeSound, Sound } from '../src/game/audio.ts';
import { CarPhysics, STEP } from '../src/game/physics.ts';
import type { Heard, SoundCar } from '../src/game/sound/voice.ts';
import { flat, shape } from './bench.ts';
import { CLIPS, GUIDS, makeBank } from './make-bank.ts';
import { autopilot, gpu, limits } from './helpers.ts';

const RATE = 48000, FPS = 60;
const GARAGE: Record<string, CarSpecs> = {
  v8: { mass: 1600, power: 340e3, topSpeed: 75, drive: 'RWD', gears: 6, maxRpm: 6800, engine: { ...ENGINES.V8!, aspiration: 'na' } },
  v10: { mass: 640, power: 650e3, topSpeed: 95, drive: 'RWD', gears: 7, maxRpm: 17500, race: true, engine: { ...ENGINES.V10!, aspiration: 'na' } },
  'flat-six': { mass: 1400, power: 370e3, topSpeed: 88, drive: 'RWD', gears: 6, maxRpm: 9000, engine: { ...ENGINES.F6!, aspiration: 'na' } },
  'turbo-four': { mass: 1350, power: 230e3, topSpeed: 70, drive: 'AWD', gears: 6, maxRpm: 7000, engine: { ...ENGINES.I4!, aspiration: 'turbo' } },
  electric: { mass: 2100, power: 400e3, topSpeed: 72, drive: 'AWD', gears: 1, maxRpm: 16000, engine: { ...ENGINES.EV!, aspiration: 'na' } },
};
const carOf = (id: string, specs: CarSpecs): SoundCar => ({ specs, engine: engineOf(id, id, specs), recordings: [] });
const still: Heard = { rpm: 1000, throttle: 0, speed: 0, gear: 1, level: 0.8, far: 0, pan: 0, doppler: 1, sliding: false };

async function render(seconds: number, setup: (s: Sound, ctx: OfflineAudioContext) => (t: number) => void, wait = false) {
  const ctx = new OfflineAudioContext(2, Math.round(seconds * RATE), RATE), sound = new Sound(1, ctx), frame = setup(sound, ctx);
  const waits: Promise<void>[] = [];
  // Real frames arrive a little unevenly; so do these.
  for (let i = 0; i < seconds * FPS - 1; i++) { const t = (i + 0.3 * ((i * 7) % 5) / 5) / FPS; waits.push(ctx.suspend(t).then(() => { frame(t); void ctx.resume(); })); }
  // Rendering runs faster than real time, decoding does not: let recordings arrive first.
  for (let i = 0; wait && i < 500 && !sound.playing; i++) { frame(0); await new Promise((ok) => setTimeout(ok, 10)); }
  const began = performance.now(), b = await ctx.startRendering();
  await Promise.all(waits);
  const all = new Int16Array(b.length * 2), l = b.getChannelData(0), r = b.getChannelData(1);
  let peak = 0;
  for (let i = 0; i < b.length; i++) { peak = Math.max(peak, Math.abs(l[i]!), Math.abs(r[i]!)); all[i * 2] = Math.round(l[i]! * 32767); all[i * 2 + 1] = Math.round(r[i]! * 32767); }
  const bytes = new Uint8Array(all.buffer);
  let text = '';
  for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return { peak, ms: performance.now() - began, seconds, rate: RATE, pcm: btoa(text) };
}

/** Holds one engine at fixed revs. */
const steady = (specs: CarSpecs, rpm: number, throttle: number, seconds = 2, more: Partial<Heard> = {}) => render(seconds, (s) => { const c = carOf('test', specs); return () => s.engine('me', c, { ...still, rpm, throttle, speed: (specs.topSpeed * rpm) / specs.maxRpm, gear: 3, ...more }); });

/** Idle, flat out through the gears, lift, brake through the gears again. */
async function sweep(name: string) {
  const specs = GARAGE[name]!, c = new CarPhysics(shape(), specs, flat()), shifts: number[] = [], rpm: number[] = [], car = carOf(name, specs);
  c.place(new THREE.Vector3(), 0);
  let at = 0, gear = 1;
  const r = await render(24, (s) => (t) => {
    for (; at < t; at += STEP) {
      c.step({ throttle: t > 1.5 && t < 17 ? 1 : 0, brake: t > 18.5 ? 0.6 : 0, steer: 0, handbrake: t < 1.5 });
      if (c.gear !== gear) { gear = c.gear; shifts.push(at); }
    }
    rpm.push(Math.round(c.rpm));
    s.engine('me', car, { ...still, rpm: c.rpm, throttle: c.throttle, gear: c.gear, speed: c.forwardSpeed });
    s.tyres(c, c.velocity.length());
  });
  return { ...r, shifts, rpm };
}

/** Part of a lap of the starter track on on/off keys, tyres and all; `mute` leaves the engine out. */
async function lap(name: string, seconds: number, mute = false) {
  const specs = GARAGE[name]!, track = await loadTrack(buildBuiltinTrack(), '', gpu, limits, () => {}), c = new CarPhysics(shape(), specs, track.collider), car = carOf(name, specs), spawn = track.spawns[0]!;
  c.place(spawn.position, spawn.heading);
  let at = 0;
  const log: { angle: number; g: number; slip: number }[] = [];
  const r = await render(seconds, (s) => (t) => {
    for (; at < t; at += STEP) c.step(autopilot(track, c.position, c.heading, c.forwardSpeed));
    log.push({ angle: Math.max(...c.angles), g: (Math.abs(c.yawRate) * c.forwardSpeed) / 9.81, slip: Math.max(...c.slips) });
    if (!mute) s.engine('me', car, { ...still, rpm: c.rpm, throttle: c.throttle, gear: c.gear, speed: c.forwardSpeed });
    s.tyres(c, c.velocity.length());
  });
  return { ...r, log };
}

/** Tyres alone at a set slip angle, everything else like a car in a steady corner. */
const corner = (angle: number, speed: number, kind: 'road' | 'kerb' | 'grass' | 'sand' | 'air' = 'road') => render(1.6, (s) => {
  const slip = Math.min(1, Math.max(0, (angle - 0.11) / 0.16)), lean = Math.min(1.6, angle * 18), on = kind === 'air' ? null : { kind, grip: 1, drag: 0 };
  return () => s.tyres({ angles: [angle, angle, angle * 0.8, angle * 0.8], loads: [2.45 - lean, 2.45 + lean, 2.45 - lean, 2.45 + lean], slips: [slip, slip, slip, slip], under: [on, on, on, on], wheelspin: 0, accel: { long: 0 } }, speed);
});

/** Twelve cars flat out within a few metres, all sliding, while the own car scrapes along a wall. */
const crowd = (seconds: number, cars = 12, near = true) => render(seconds, (s) => {
  const list = Array.from({ length: cars }, (_, i) => carOf(`car${i}`, Object.values(GARAGE)[i % 5]!));
  let hit = 0;
  return (t) => {
    list.forEach((c, i) => s.engine(`r${i}`, c, { ...still, rpm: c.specs.maxRpm * (0.6 + 0.39 * Math.abs(Math.sin(t * 0.7 + i))), throttle: 1, speed: 50, gear: 2 + (Math.floor(t + i / 3) % 4), level: i ? (near ? 0.55 : 0.55 / (1 + i)) : 0.8, far: i * (near ? 1 : 10), pan: i ? Math.sin(i * 2) * 0.8 : 0, sliding: i % 2 > 0 }));
    s.tyres({ angles: [0.25, 0.25, 0.25, 0.25], loads: [1, 4, 1, 4], slips: [1, 1, 1, 1], under: [0, 1, 2, 3].map((i) => ({ kind: i % 2 ? 'kerb' : 'road', grip: 1, drag: 0 }) as const), wheelspin: 1, accel: { long: 0 } }, 50);
    s.scrape(1);
    if (t > hit) { s.hit(12); s.beep(true); hit += 1; }
  };
});

/** A car passing a standing listener, to hear distance, pan and Doppler; returns how many voices still play at the end. */
async function flyby() {
  let voices = -1;
  const car = carOf('v10', GARAGE.v10!), zero = { x: 0, y: 0, z: 0 };
  const r = await render(12, (s) => (t) => {
    const p = placeSound(zero, { x: 0, y: 0, z: 1 }, zero, { x: 60 * (t - 5), y: 0, z: 5 }, { x: 60, y: 0, z: 0 });
    s.engine('r1', car, { ...still, ...p, rpm: 12000, throttle: 1, speed: 60, gear: 4 });
    voices = s.playing;
  });
  return { ...r, voices };
}

/** Plays generated recordings the way a mod would supply them: a pure tone at one tenth of the rpm. */
const recorded = (rpm: number) => {
  const wav = (at: number) => {
    const n = 22050, v = new DataView(new ArrayBuffer(44 + n * 2)), put = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    put(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); put(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 22050, true); v.setUint32(28, 44100, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); put(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin((2 * Math.PI * (at / 10) * i) / 22050) * 9000, true);
    return v.buffer;
  };
  const car: SoundCar = { ...carOf('rec', GARAGE.v8!), recordings: [{ rpm: 6000, data: wav(6000) }, { rpm: 3000, data: wav(3000) }] };
  return render(2, (s) => () => s.engine('me', car, { ...still, rpm, throttle: 1, speed: 30, gear: 3 }));
};

/** A sound bank through the real reader and mixer. A real one can be passed in, base64, for a check by hand. */
const banked = (rpm: number, throttle: number, raw?: string, guids = GUIDS, seconds = 2, to = rpm) => {
  const { layers, clips } = readBank(raw ? Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)) : makeBank(CLIPS), guids, 'mod');
  const car: SoundCar = { ...carOf('bank', GARAGE.v8!), bank: { layers, clips: clips.map((c) => wavOf(c.data, c.rate).buffer) } };
  return render(seconds, (s) => (t) => s.engine('me', car, { ...still, rpm: rpm + (to - rpm) * Math.min(1, t / seconds), throttle, speed: 30, gear: 3 }), true);
};

Object.assign(window, { scenes: { steady, sweep, lap, corner, crowd, flyby, recorded, banked, garage: GARAGE, engines: ENGINES, silent: () => render(2, () => () => {}) } });
