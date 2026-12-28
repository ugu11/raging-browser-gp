import * as THREE from 'three';
import { encodeState, SEND_HZ, type CarState } from '../../shared/protocol.ts';
import type { CarModel } from '../ac/car.ts';
import type { Track } from '../ac/track.ts';
import { airAround, type Air } from './air.ts';
import { CAMERAS, CameraRig } from './camera.ts';
import { gapText, Pace } from './gaps.ts';
import { Hud, type Standing } from './hud.ts';
import { Input } from './input.ts';
import { CarPhysics, collideCars, STEP, type Controls } from './physics.ts';
import { RacingLine } from './racing-line.ts';
import { RemoteCar, RESET_GRACE } from './remote.ts';
import { SkidMarks } from './skid.ts';
import { placeSound, Sound } from './audio.ts';
import type { Stage } from './stage.ts';
import { TrackLimits } from './limits.ts';
import { LapTracker } from './tracker.ts';
import { CarView } from './view.ts';

export interface Driver { slot: number; name: string; model: CarModel; me: boolean }
export interface OnlineLink {
  now(): number;
  sendState(b: ArrayBuffer): void;
  lap(laps: number, best: number | undefined, total: number, finished: boolean, penalty: number): void;
  startAt(): number | null;
  collisions: boolean;
  limits: boolean;
  offline(slot: number): boolean;
  status(): string;
}
const COAST: Controls = { throttle: 0, brake: 0.35, steer: 0, handbrake: false };
const across = new THREE.Vector3(), contact = new THREE.Vector3(), noseOf = new THREE.Vector3();

/** One stint on track, alone or online. */
export class RaceSession {
  readonly hud: Hud;
  readonly car: CarPhysics;
  readonly tracker: LapTracker;
  readonly limits: TrackLimits;
  private stage: Stage;
  private track: Track;
  private me: Driver;
  private link: OnlineLink | null;
  private input: Input;
  private view: CarView;
  private rig = new CameraRig();
  private remotes = new Map<number, RemoteCar & { name: string; pace: Pace }>();
  private skids = new SkidMarks();
  private sound: Sound;
  private pace = new Pace();
  private air: Air = { tow: 0, dirty: 0, push: 0 };
  private guide: RacingLine | null = null;
  /** The driver switched the racing line on or off with a key. */
  onLine: ((on: boolean) => void) | null = null;
  /** The fastest valid lap so far, in seconds. Not called where track limits are off, because any lap would count. */
  onBest: ((lap: number) => void) | null = null;
  private accumulator = 0;
  private time = 0;
  private sendTimer = 0;
  private lodTimer = 0;
  private started = false;
  private airborne = 0;
  private pos = new THREE.Vector3();
  private rot = new THREE.Quaternion();

  constructor(stage: Stage, track: Track, drivers: Driver[], laps: number, link: OnlineLink | null, volume: number, onMenu: () => void) {
    this.stage = stage; this.track = track; this.link = link;
    this.me = drivers.find((d) => d.me)!;
    // Grid order follows lobby slots, without gaps.
    const grid = [...drivers].sort((a, b) => a.slot - b.slot);
    const spawnOf = (d: Driver) => track.spawns[grid.indexOf(d) % track.spawns.length]!;
    const spawn = spawnOf(this.me);
    this.car = new CarPhysics(this.me.model.shape, this.me.model.specs, track.collider);
    this.car.place(spawn.position, spawn.heading);
    this.view = new CarView(this.me.model);
    this.tracker = new LapTracker(track, spawn, laps);
    this.limits = new TrackLimits(track, this.tracker, !link ? 'lap' : link.limits ? 'race' : 'off');
    stage.scene.add(track.group, this.view.root, this.skids.mesh);
    for (const d of drivers) {
      if (d.me) continue;
      const r = Object.assign(new RemoteCar(d.model, d.name, spawnOf(d)), { name: d.name, pace: new Pace() });
      this.remotes.set(d.slot, r);
      stage.scene.add(r.view.root);
    }
    this.hud = new Hud(track.spline, track.startS);
    this.sound = new Sound(volume);
    this.input = new Input((a) => {
      if (a === 'menu') onMenu();
      else if (a === 'camera') { this.rig.mode = (this.rig.mode + 1) % CAMERAS.length; this.rig.snap(); this.hud.note(CAMERAS[this.rig.mode]!, 1.2); }
      else if (a === 'line') this.toggleLine();
      else if (this.started && !this.tracker.finished) this.reset();
    });
    this.input.enabled = true;
    if (!link) { this.started = true; this.hud.note('Arrow keys or WASD to drive', 5); }
    else this.hud.note('Waiting for the other drivers');
  }
  setPaused(on: boolean) { this.input.enabled = !on; }
  setSensitivity(v: number) { this.car.steerSpeed = v; }
  setRacingLine(on: boolean) {
    const { spline, collider } = this.track;
    if (on && !this.guide && spline) this.stage.scene.add((this.guide = new RacingLine(spline, collider, this.car.ability)).mesh);
    if (this.guide) this.guide.mesh.visible = on;
  }
  private toggleLine() {
    if (!this.track.spline) return this.hud.note('This track has no racing line', 2);
    const on = !this.guide?.mesh.visible;
    this.setRacingLine(on);
    this.hud.note(`Racing line ${on ? 'on' : 'off'}`, 1.2);
    this.onLine?.(on);
  }
  setVolume(v: number) { this.sound.setVolume(v); }
  receive(slot: number, s: CarState) {
    const r = this.remotes.get(slot);
    r?.push(s);
    if (this.started) r?.pace.add(s.progress, s.time / 1000);
  }
  dropDriver(slot: number) { const r = this.remotes.get(slot); if (r) { r.view.dispose(); this.remotes.delete(slot); } }

  private reset() {
    const s = this.tracker.respawn();
    this.limits.reset();
    contact.copy(s.position).y += 0.15;
    this.car.place(contact, s.heading);
    this.car.untouchable = RESET_GRACE;
    this.airborne = 0;
    this.rig.snap();
  }

  private countdown() {
    if (this.started || !this.link) return;
    const at = this.link.startAt();
    if (at === null) return;
    const left = (at - this.link.now()) / 1000;
    if (left <= 0) {
      this.started = true;
      // Lap one is timed from the moment the lights go out, wherever this client's frame lands.
      this.time = Math.min(-left, 2);
      this.tracker.start(0);
      this.hud.lights('go');
      this.hud.note('');
      this.sound.beep(true);
      setTimeout(() => this.hud.lights(null), 900);
    } else {
      const n = Math.max(0, Math.min(5, 5 - Math.floor(left)));
      if (this.hud.lights(n) && n) { this.sound.beep(false); this.hud.note(''); }
    }
  }

  update(dt: number) {
    const { car, tracker, limits, link, track } = this;
    this.countdown();
    const now = link ? link.now() : 0;
    for (const r of this.remotes.values()) r.update(now, dt);

    const controls = !this.started ? null : tracker.finished ? COAST : this.input.read();
    if (controls === COAST && Math.abs(car.forwardSpeed) < 1) car.velocity.set(0, 0, 0);
    car.air = airAround(car, [...this.remotes.values()].map((r) => r.ahead), this.air);
    this.accumulator = Math.min(this.accumulator + dt, 0.15);
    while (this.accumulator >= STEP) {
      this.accumulator -= STEP;
      if (!controls) { car.step({ throttle: 0, brake: 0, steer: 0, handbrake: true }); continue; }
      car.step(controls === COAST && car.forwardSpeed < 2 ? { ...COAST, brake: 0, handbrake: true } : controls);
      if (link?.collisions) {
        contact.copy(car.velocity);
        for (const r of this.remotes.values()) collideCars(car, r.ahead, -this.accumulator); // this step is that long before `now`
        if (!contact.equals(car.velocity)) limits.touched();
      }
      this.time += STEP;
      const lap = limits.step(car, this.time, STEP);
      if (limits.note) { this.hud.note(limits.note, 2.5); limits.note = ''; }
      if (lap !== null) this.lapDone(lap);
      this.airborne = car.grounded ? 0 : this.airborne + STEP;
      if (this.airborne > 3.5) this.reset(); // fell off the world
    }
    const f = this.accumulator / STEP;
    this.pos.lerpVectors(car.previousPosition, car.position, f);
    this.rot.slerpQuaternions(car.previousRotation, car.rotation, f);
    const speed = car.forwardSpeed;
    this.view.update(this.pos, this.rot, car.steerAngle, speed, car.accel, car.gaps, dt);
    this.rig.update(this.stage.camera, { position: this.pos, rotation: this.rot, velocity: car.velocity }, car.shape, this.view.instance.eye, track.collider, this.input.lookBack, dt);
    this.effects(speed);

    this.sendTimer += dt;
    if (link && this.sendTimer >= 1 / SEND_HZ) {
      this.sendTimer %= 1 / SEND_HZ;
      const p = car.position, q = car.rotation, v = car.velocity;
      link.sendState(encodeState({ time: now - this.accumulator * 1000, x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w, vx: v.x, vy: v.y, vz: v.z, steer: car.steerAngle, rpm: car.rpm, gear: car.gear, braking: car.braking, sliding: car.sliding > 0.4, throttle: car.throttle > 0, progress: tracker.progress }));
    }
    if ((this.lodTimer += dt) > 0.25) { this.lodTimer = 0; track.updateLods(this.stage.camera.position); }

    if (link && this.started) this.pace.add(tracker.progress, (now - this.accumulator * 1000) / 1000);
    this.guide?.update(tracker.s, Math.max(0, speed));
    this.hud.frame(speed, car.rpm, car.specs.maxRpm, car.gear, this.air.tow);
    const standings: Standing[] = [{ name: this.me.name, me: true, progress: tracker.progress, x: this.pos.x, z: this.pos.z, done: tracker.finished, offline: false, gap: '' }];
    for (const [slot, r] of this.remotes) standings.push({ name: r.name, me: false, progress: r.state?.progress ?? -1, x: r.position.x, z: r.position.z, done: !!tracker.totalLaps && (r.state?.progress ?? 0) >= tracker.totalLaps, offline: !!link?.offline(slot), gap: this.started ? gapText(this.pace, r.pace, tracker.totalLaps) : '' });
    this.hud.slow(performance.now(), {
      lap: tracker.laps + 1, total: tracker.totalLaps, current: this.started && !tracker.finished ? this.time - tracker.lapStart : null,
      last: tracker.lapTimes.at(-1), best: tracker.best, valid: tracker.lapValid, lastValid: tracker.lapsValid.at(-1) !== false, warnings: limits.warnings, penalty: limits.penalty, standings, online: !!link, net: `${this.stage.fps} fps${link ? `  ${link.status()}` : ''}`,
    });
    if (this.started && !tracker.finished) {
      const warn = tracker.lost ? 'Off the course. Press R to return' : tracker.cut ? 'Shortcut. Press R to go back' : tracker.wrongWay ? 'Wrong way' : '';
      if (warn !== this.warning) { this.warning = warn; this.hud.note(warn); }
    }
    this.stage.render(dt, this.pos);
  }
  private warning = '';

  private lapDone(lap: number) {
    const { tracker, link } = this, best = tracker.best;
    if (tracker.finished) this.hud.note(link ? 'Finished. Waiting for the others' : 'Finished');
    else if (lap === best && tracker.lapsValid.filter(Boolean).length > 1) this.hud.note('Best lap', 2.5);
    if (lap === best && tracker.lapsValid.at(-1) && link?.limits !== false) this.onBest?.(lap);
    link?.lap(tracker.laps, best, tracker.lapTimes.reduce((a, b) => a + b, 0), tracker.finished, this.limits.penalty);
  }

  private effects(speed: number) {
    const { car, sound } = this, loose = car.surface.kind === 'grass' || car.surface.kind === 'sand';
    sound.engine('me', this.me.model, { rpm: car.rpm, throttle: car.throttle, gear: car.gear, speed, level: 0.8, far: 0, pan: 0, doppler: 1, sliding: false });
    sound.tyres(car, car.velocity.length());
    sound.scrape(car.scrape);
    if (car.impact > 1.5) { sound.hit(car.impact); this.rig.bump(car.impact); }
    car.impact = 0;
    across.set(1, 0, 0).applyQuaternion(this.rot);
    for (const i of [0, 1, 2, 3]) {
      contact.copy(car.shape.contacts[i]!).applyQuaternion(this.rot).add(this.pos);
      this.skids.mark(i, car.slips[i]! > 0.4 && !loose && car.gaps[i]! < 0.08 && Math.abs(speed) > 1, contact, across);
    }
    const cam = this.stage.camera;
    cam.getWorldDirection(noseOf);
    for (const [slot, r] of this.remotes) {
      const at = placeSound(cam.position, noseOf, car.velocity, r.position, r.velocity), st = r.state;
      r.view.fadeTag(at.far);
      sound.engine(`r${slot}`, r.view.model, { ...at, rpm: st?.rpm ?? 1000, throttle: st?.throttle ? 1 : 0, gear: st?.gear ?? 1, speed: r.velocity.length(), sliding: st?.sliding ?? false });
    }
  }

  dispose() {
    this.input.dispose();
    this.sound.dispose();
    this.view.dispose();
    this.skids.dispose();
    this.guide?.dispose();
    for (const r of this.remotes.values()) r.view.dispose();
    this.track.group.removeFromParent();
    this.hud.el.remove();
  }
}
