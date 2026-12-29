import * as THREE from 'three';
import type { Setup } from '../../shared/setup.ts';
import { encodeState, RALLY_GAP, SEND_HZ, type CarState, type Format } from '../../shared/protocol.ts';
import type { CarModel } from '../ac/car.ts';
import type { Surface } from '../ac/collider.ts';
import type { Spawn, Track } from '../ac/track.ts';
import { airAround, type Air } from './air.ts';
import { CAMERAS, CameraRig } from './camera.ts';
import { gapText, gapTo, Pace, stageGapText } from './gaps.ts';
import { Drift } from './drift-view.ts';
import { Dust, Trail } from './dust.ts';
import { clock, Hud, pointsText, type Standing } from './hud.ts';
import type { Wheel } from './devices.ts';
import { Grass, GRASS, lawnOf } from './grass.ts';
import { Input } from './input.ts';
import { Delta } from './delta.ts';
import type { Ghost } from './ghost.ts';
import { LapRecorder, type LapTrace } from './lap-trace.ts';
import { helpFor } from './help.ts';
import { CarPhysics, collideCars, STEP, type Controls } from './physics.ts';
import { RacingLine } from './racing-line.ts';
import { Rain } from './rain.ts';
import { RemoteCar, RESET_GRACE } from './remote.ts';
import { sectorLines, SectorBar, Sectors } from './sectors.ts';
import { SkidMarks } from './skid.ts';
import { placeSound, Sound } from './audio.ts';
import type { Stage } from './stage.ts';
import { TouchControls, type TouchMode } from './touch.ts';
import { TrackLimits } from './limits.ts';
import { LapTracker } from './tracker.ts';
import { CarView } from './view.ts';

/** `place` is the position on the grid, counting from 0. */
export interface Driver { slot: number; place: number; name: string; model: CarModel; me: boolean; setup?: Setup }
export interface OnlineLink {
  now(): number;
  sendState(b: ArrayBuffer): void;
  lap(laps: number, best: number | undefined, total: number, finished: boolean, penalty: number, runs?: number[]): void;
  startAt(): number | null;
  collisions: boolean;
  limits: boolean;
  offline(slot: number): boolean;
  qualifying: boolean;
  /** Another driver's fastest valid lap so far. */
  best(slot: number): number | null;
  status(): string;
}
const COAST: Controls = { throttle: 0, brake: 0.35, steer: 0, handbrake: false };
const across = new THREE.Vector3(), contact = new THREE.Vector3(), noseOf = new THREE.Vector3(), ONE = new THREE.Vector3(1, 1, 1);

/** Ground that rubber squeals and leaves marks on. */
const hard = (s: Surface | null) => s?.kind === 'road' || s?.kind === 'kerb';

/** Best lap first, then those without one in road order. */
const quick = (best: number | null | undefined, progress: number) => (best == null ? progress - 1e6 : -best);
/** Where a car starts its qualifying: far enough before the line to cross it at speed, or else where everyone has the same way to go. */
export function runUp({ spline, startS, spawns }: Track, i: number): Spawn {
  if (!spline?.closed) return spawns[0]!;
  const p = spline.sample(startS - Math.min(500, spline.length / 4) - i * Math.min(10, spline.length / 60));
  return { position: new THREE.Vector3(p.x, p.y, p.z), heading: p.heading };
}

/** One stint on track, alone or online. */
export class RaceSession {
  readonly hud: Hud;
  readonly car: CarPhysics;
  readonly tracker: LapTracker;
  readonly limits: TrackLimits;
  /** Only in a drift event. */
  readonly drift: Drift | null = null;
  private stage: Stage;
  private track: Track;
  private me: Driver;
  private link: OnlineLink | null;
  private input: Input;
  private touch: TouchControls;
  private view: CarView;
  private rig = new CameraRig();
  private remotes = new Map<number, RemoteCar & { name: string; pace: Pace; delay: number; trail: Trail }>();
  private skids = new SkidMarks();
  private dust = new Dust();
  private rain = new Rain();
  /** What the car keeps the rain out of: half its width, its height, tail and nose. */
  private cabin: THREE.Vector4;
  private sound: Sound;
  private pace = new Pace();
  private air: Air = { tow: 0, dirty: 0, push: 0 };
  private guide: RacingLine | null = null;
  private grass: Grass | null = null;
  /** The driver switched the racing line on or off with a key. */
  onLine: ((on: boolean) => void) | null = null;
  /** The fastest valid lap so far, in seconds. Not called where track limits are off, because any lap would count. */
  onBest: ((lap: number, trace: LapTrace | null, sectors?: number[]) => void) | null = null;
  /** This driver's best lap here with this car, also from earlier days. Null until there is one. */
  personal: LapTrace | null = null;
  /** `personal` was just beaten. */
  onPersonal: ((lap: LapTrace) => void) | null = null;
  /** Alone against the clock, in practice or qualifying: the only place for records and ghosts. */
  readonly hot: boolean;
  private recorder = new LapRecorder();
  private delta = new Delta();
  /** Not in a drift event, nor where nothing marks how far round a car is. */
  private sectors: Sectors | null = null;
  private sectorBar: SectorBar | null = null;
  private remembered: LapTrace | null = null;
  private ghost: Ghost | null = null;
  /** The driver asked for the next kind of ghost with a key. */
  onGhost: (() => void) | null = null;
  /** Points of a drift run that was just finished. */
  onRun: ((points: number) => void) | null = null;
  private accumulator = 0;
  private time = 0;
  private sendTimer = 0;
  private lodTimer = 0;
  private started = false;
  private rally: boolean;
  private qualifying: boolean;
  /** Against the clock: cars pass through each other and leave no slipstream. */
  private alone: boolean;
  /** Seconds after the first car that this one sets off. Only on rally stages. */
  private delay = 0;
  /** When the race began, on the clock all browsers share, in ms. */
  private startedAt: number | null = null;
  private onLineUp = false;
  private timeUp = false;
  private airborne = 0;
  private pos = new THREE.Vector3();
  private rot = new THREE.Quaternion();
  private box = new THREE.Matrix4();

  constructor(stage: Stage, track: Track, drivers: Driver[], format: Format | null, link: OnlineLink | null, volume: number, onMenu: () => void) {
    this.stage = stage; this.track = track; this.link = link;
    this.me = drivers.find((d) => d.me)!;
    const grid = [...drivers].sort((a, b) => a.place - b.place); // without gaps
    this.qualifying = !!link?.qualifying;
    this.rally = !this.qualifying && format?.mode === 'rally';
    const drift = !this.qualifying && format?.mode === 'drift';
    this.alone = this.qualifying || this.rally || drift;
    this.hot = !drift && (!link || this.qualifying);
    const spawnOf = (d: Driver) => { const i = grid.indexOf(d); return this.qualifying ? runUp(track, i) : track.spawns[i % track.spawns.length]!; };
    const delayOf = (d: Driver) => (this.rally ? grid.indexOf(d) * RALLY_GAP : 0);
    this.delay = delayOf(this.me);
    const spawn = spawnOf(this.me);
    this.car = new CarPhysics(this.me.model.shape, this.me.model.specs, track.collider, this.me.setup, helpFor(this.me.model.shape, this.me.model.specs, this.me.setup));
    this.car.place(spawn.position, spawn.heading);
    this.view = new CarView(this.me.model);
    if (this.qualifying) this.tracker = new LapTracker(track, spawn, format!.qualifying, 0, true);
    else this.tracker = new LapTracker(track, this.rally ? track.spawns[0]! : spawn, !format || format.mode === 'endurance' ? 0 : this.rally ? 1 : format.laps, format?.mode === 'endurance' ? format.minutes * 60 : 0, false, drift);
    this.limits = new TrackLimits(track, this.tracker, link?.limits === false || drift ? 'off' : link && !this.qualifying ? 'race' : 'lap');
    stage.scene.add(track.group, this.view.root, this.skids.mesh, this.dust.mesh, this.rain.mesh);
    stage.rain = stage.conditions.rain ? this.rain : null;
    const { shape } = this.me.model;
    this.cabin = new THREE.Vector4(shape.halfWidth + 0.1, shape.height + 0.1, shape.rear - 0.1, shape.front + 0.1);
    this.dust.wetness = (at) => stage.conditions.wet * (track.shade?.rained(at.x, at.y + 1, at.z) ?? 1);
    for (const d of drivers) {
      if (d.me) continue;
      const r = Object.assign(new RemoteCar(d.model, d.name, spawnOf(d)), { name: d.name, pace: new Pace(), delay: delayOf(d), trail: new Trail() });
      this.remotes.set(d.slot, r);
      stage.scene.add(r.view.root);
    }
    this.hud = new Hud(track.spline, track.startS);
    if (drift) {
      this.drift = new Drift(track, this.tracker, this.limits, this.hud);
      if (this.drift.zones) stage.scene.add(this.drift.zones);
    }
    const lines = drift ? null : sectorLines(track);
    if (lines) { this.sectors = new Sectors(track, lines); this.sectorBar = new SectorBar(this.hud, lines.length + 1); }
    this.sound = new Sound(volume);
    this.input = new Input((a) => {
      if (a === 'menu') onMenu();
      else if (a === 'camera') { this.rig.mode = (this.rig.mode + 1) % CAMERAS.length; this.rig.snap(); this.hud.note(CAMERAS[this.rig.mode]!, 1.2); }
      else if (a === 'line') this.toggleLine();
      else if (a === 'ghost') { if (this.hot) this.onGhost?.(); else this.hud.note('Ghosts are for practice and qualifying', 2); }
      else if (this.started && !this.tracker.finished) this.reset();
    });
    this.input.enabled = true;
    this.touch = this.input.touch = new TouchControls(this.hud.el, (a) => this.input.act(a));
    if (!link) { this.started = true; this.hud.note(!this.touch.visible ? 'Drive with the arrow keys, WASD or a controller' : innerHeight > innerWidth ? 'Turn your phone sideways for more room' : 'Steer with the joystick', 5); }
    else this.hud.note('Waiting for the other drivers');
  }
  setPaused(on: boolean) { this.input.enabled = !on; if (on) this.touch.release(); }
  setTouch(mode: TouchMode, joystick: 'left' | 'right') { this.touch.configure(mode, joystick); }
  setWheel(wheel: Wheel | null, range: number) { this.input.wheel = wheel; this.input.range = range; }
  setSensitivity(v: number) { this.car.steerSpeed = v; }
  setRacingLine(on: boolean) {
    const { spline, collider } = this.track;
    if (on && !this.guide && spline) this.stage.scene.add((this.guide = new RacingLine(spline, collider, this.car.ability)).mesh);
    if (this.guide) this.guide.mesh.visible = on;
  }
  /** Blades of grass, as many as the graphics setting allows. */
  setGrass(on: boolean) {
    this.grass?.dispose();
    this.grass = null;
    const { stage, track } = this, limits = on ? GRASS[stage.quality] : null, lawn = limits && lawnOf(track);
    if (limits && lawn && !lawn.empty) {
      Grass.ready(lawn, stage.renderer);
      stage.scene.add((this.grass = new Grass(lawn, track, limits)).group);
    }
    stage.grass = this.grass;
  }
  setGhost(g: Ghost | null) {
    this.ghost?.dispose();
    this.ghost = g;
    if (g) this.stage.scene.add(g.root);
  }
  private toggleLine() {
    if (!this.track.spline) return this.hud.note('This track has no racing line', 2);
    const on = !this.guide?.mesh.visible;
    this.setRacingLine(on);
    this.hud.note(`Racing line ${on ? 'on' : 'off'}`, 1.2);
    this.onLine?.(on);
  }
  /** The best sectors on the leaderboard. Laps that could not go on it are not compared with it. */
  setSectorRecord(sectors: number[] | undefined) { if (!this.me.setup && this.link?.limits !== false) this.sectors?.setRecord(sectors); }
  setVolume(v: number) { this.sound.setVolume(v); }
  receive(slot: number, s: CarState) {
    const r = this.remotes.get(slot);
    r?.push(s);
    if (r && this.startedAt !== null) { const t = (s.time - this.startedAt) / 1000 - r.delay; if (t >= 0) r.pace.add(s.progress, t, s.done); }
  }
  dropDriver(slot: number) { const r = this.remotes.get(slot); if (r) { r.view.dispose(); this.remotes.delete(slot); } }

  private reset() {
    this.drift?.score.lose('Reset');
    this.limits.reset();
    this.place(this.tracker.respawn());
  }
  private place(s: Spawn) {
    contact.copy(s.position).y += 0.15;
    this.car.place(contact, s.heading);
    this.car.untouchable = RESET_GRACE;
    this.airborne = 0;
    this.dust.clear();
    this.rig.snap();
  }

  private countdown() {
    if (this.started || !this.link) return;
    this.startedAt ??= this.link.startAt();
    if (this.startedAt === null) return;
    const left = (this.startedAt - this.link.now()) / 1000 + this.delay;
    if (this.rally) {
      if (left > 5) { this.hud.note(`You start in ${Math.ceil(left)} s`); return; }
      // Everyone sets off from the same place, so that the times compare.
      if (!this.onLineUp) { this.onLineUp = true; this.place(this.track.spawns[0]!); this.hud.note(''); }
    }
    if (left <= 0) {
      this.started = true;
      // Lap one is timed from the moment the lights go out, wherever this client's frame lands.
      this.time = -left;
      this.tracker.start(0);
      this.hud.lights('go');
      this.hud.note(this.tracker.timed ? '' : 'The clock starts at the line', 5);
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
    this.input.poll();
    const now = link ? link.now() : 0;
    for (const r of this.remotes.values()) r.update(now, dt);

    const controls = !this.started ? null : tracker.finished ? COAST : this.input.read();
    if (controls === COAST && Math.abs(car.forwardSpeed) < 1) car.velocity.set(0, 0, 0);
    car.air = airAround(car, this.alone ? [] : [...this.remotes.values()].map((r) => r.ahead), this.air);
    this.accumulator = Math.min(this.accumulator + dt, 0.15);
    if (this.started && this.startedAt !== null && !tracker.finished) {
      // The race goes on while a browser is stuck or its tab is hidden, and so does its clock.
      const missed = (now - this.startedAt) / 1000 - this.delay - this.accumulator - this.time;
      if (missed > 0.25) this.time += missed;
      if (tracker.timeLimit && !this.timeUp && this.time >= tracker.timeLimit) { this.timeUp = true; this.hud.note('Time is up. Finish this lap', 5); }
    }
    while (this.accumulator >= STEP) {
      this.accumulator -= STEP;
      if (!controls) { car.step({ throttle: 0, brake: 0, steer: 0, handbrake: true }); continue; }
      const hit = car.impact;
      car.step(controls === COAST && car.forwardSpeed < 2 ? { ...COAST, brake: 0, handbrake: true } : controls);
      if (link?.collisions && !this.alone) {
        contact.copy(car.velocity);
        for (const r of this.remotes.values()) collideCars(car, r.ahead, -this.accumulator); // this step is that long before `now`
        if (!contact.equals(car.velocity)) limits.touched();
      }
      this.time += STEP;
      const lap = limits.step(car, this.time, STEP);
      if (limits.note) { this.hud.note(limits.note, 2.5); limits.note = ''; }
      if (this.drift && (!tracker.finished || lap !== null)) this.drift.step(car, car.impact > hit ? car.impact : 0, STEP);
      const trace = this.drift ? null : this.recorder.step(tracker.timed ? tracker.lapStart : null, this.time, car.position, car.rotation, tracker.finished ? 1 : tracker.progress - tracker.laps);
      this.sectors?.step(tracker, this.time, lap);
      if (lap !== null) this.lapDone(lap, trace);
      this.airborne = car.grounded ? 0 : this.airborne + STEP;
      if (this.airborne > 3.5) this.reset(); // fell off the world
    }
    if (this.personal !== this.remembered) { this.remembered = this.personal; if (this.personal) this.sectors?.remember(this.personal); }
    if (this.sectors) this.sectorBar!.show(this.sectors.shown(tracker, this.time));
    const f = this.accumulator / STEP;
    this.pos.lerpVectors(car.previousPosition, car.position, f);
    this.rot.slerpQuaternions(car.previousRotation, car.rotation, f);
    const speed = car.forwardSpeed;
    this.view.update(this.pos, this.rot, car.steerAngle, speed, car.accel, car.gaps, dt);
    this.rig.update(this.stage.camera, { position: this.pos, rotation: this.rot, velocity: car.velocity }, car.shape, this.view.instance.eye, track.collider, this.input.lookBack, dt);
    this.ghost?.update(this.started && tracker.timed && !tracker.finished ? this.time - STEP + this.accumulator - tracker.lapStart : null, this.stage.camera.position, this.pos, dt);
    this.grass?.update(this.stage.camera.position, this.pos, this.rot, dt, this.stage.calm.matches);
    track.shade?.update(dt);
    this.effects(speed, dt);
    this.drift?.frame(dt);

    this.sendTimer += dt;
    if (link && this.sendTimer >= 1 / SEND_HZ) {
      this.sendTimer %= 1 / SEND_HZ;
      const p = car.position, q = car.rotation, v = car.velocity;
      link.sendState(encodeState({ time: now - this.accumulator * 1000, x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w, vx: v.x, vy: v.y, vz: v.z, steer: car.steerAngle, rpm: car.rpm, gear: car.gear, braking: car.braking, sliding: car.sliding > 0.4 && car.under.some(hard), throttle: car.throttle > 0, done: tracker.finished, progress: tracker.progress, points: this.drift?.score.live }));
    }
    if ((this.lodTimer += dt) > 0.25) { this.lodTimer = 0; track.updateLods(this.stage.camera.position); }

    if (this.started && this.startedAt !== null) this.pace.add(tracker.progress, (now - this.startedAt) / 1000 - this.delay - this.accumulator, tracker.finished);
    // Timing gates, on tracks without a line, are too coarse for hundredths.
    if (!this.drift) this.hud.delta(this.delta.update(this.personal, this.started && tracker.timed && !tracker.finished ? this.time - tracker.lapStart : null, tracker.progress - tracker.laps, dt), this.track.spline ? 2 : 1);
    this.guide?.update(tracker.s, Math.max(0, speed));
    this.hud.frame(speed, car.rpm, car.specs.maxRpm, car.gear, this.air.tow);
    const standings: Standing[] = [{ name: this.me.name, me: true, rank: this.drift ? this.drift.score.live : this.qualifying ? quick(tracker.best, tracker.progress) : !this.rally ? tracker.progress : this.started ? 0 : -1e6 - 1, x: this.pos.x, z: this.pos.z, done: tracker.finished, offline: false, gap: this.drift ? pointsText(this.drift.score.live) : '' }];
    for (const [slot, r] of this.remotes) {
      const progress = r.state?.progress ?? -1, best = this.qualifying ? link!.best(slot) : null, behind = this.rally ? gapTo(this.pace, r.pace, 1) : null;
      standings.push({
        name: r.name, me: false, x: r.position.x, z: r.position.z, done: !!r.state?.done, offline: !!link?.offline(slot),
        rank: this.drift ? r.state?.points ?? 0 : this.qualifying ? quick(best, progress) : !this.rally ? progress : behind === null ? progress - 1e6 : -behind, // last until there is a time to compare
        gap: this.drift ? pointsText(r.state?.points ?? 0) : this.qualifying ? (best === null ? '' : clock(best)) : this.rally ? stageGapText(behind) : this.started ? gapText(this.pace, r.pace, tracker.totalLaps) : '',
      });
    }
    this.hud.slow(performance.now(), {
      lap: tracker.finished ? tracker.laps : tracker.laps + 1, total: tracker.totalLaps, left: tracker.timeLimit ? tracker.timeLimit - this.time : null, qualifying: this.qualifying, stage: this.rally ? tracker.progress : null, drift: this.drift && { now: this.drift.score.banked, last: this.drift.score.runs.at(-1), best: this.drift.best }, current: this.started && tracker.timed && !tracker.finished ? this.time - tracker.lapStart : null,
      last: tracker.lapTimes.at(-1), best: tracker.best, valid: tracker.lapValid, lastValid: tracker.lapsValid.at(-1) !== false, warnings: limits.warnings, penalty: limits.penalty, standings, online: !!link, net: `${this.stage.fps} fps${link ? `  ${link.status()}` : ''}`,
    });
    if (this.started && !tracker.finished) {
      const warn = tracker.lost ? 'Off the course. Press R to return' : tracker.cut ? 'Shortcut. Press R to go back' : tracker.wrongWay ? 'Wrong way' : '';
      if (warn !== this.warning) { this.warning = warn; this.hud.note(warn); }
    }
    this.stage.render(dt, this.pos);
  }
  private warning = '';

  private runDone(score: Drift) {
    const { tracker, link } = this, before = score.best, points = score.score.endRun();
    if (tracker.finished) this.hud.note('Finished. Waiting for the others');
    else this.hud.note(`Run ${tracker.laps}: ${pointsText(points)} points${before !== null && points > before ? ', your best' : ''}`, 3);
    this.onRun?.(points);
    link?.lap(tracker.laps, undefined, tracker.lapTimes.reduce((a, b) => a + b, 0), tracker.finished, 0, score.score.runs);
    if (tracker.finished || this.track.spline?.closed !== false) return;
    // Another go at a stage begins where the first one did.
    this.limits.reset();
    tracker.restart(this.track.spawns[0]!);
    this.place(this.track.spawns[0]!);
  }
  private lapDone(lap: number, trace: LapTrace | null) {
    if (this.drift) return this.runDone(this.drift);
    const { tracker, link } = this, best = tracker.best;
    this.delta.finish(lap, this.personal);
    if (tracker.finished) this.hud.note(this.qualifying ? 'Qualifying done. Waiting for the others' : link ? 'Finished. Waiting for the others' : 'Finished');
    else if (lap === best && tracker.lapsValid.filter(Boolean).length > 1) this.hud.note('Best lap', 2.5);
    if (lap === best && tracker.lapsValid.at(-1) && link?.limits !== false) this.onBest?.(lap, trace, this.sectors?.lap);
    if (trace && tracker.lapsValid.at(-1) && link?.limits !== false && lap < (this.personal?.time ?? Infinity)) { this.personal = trace; this.onPersonal?.(trace); }
    link?.lap(tracker.laps, best, tracker.lapTimes.reduce((a, b) => a + b, 0), tracker.finished, this.limits.penalty);
  }

  private effects(speed: number, dt: number) {
    const { car, sound, dust } = this;
    sound.engine('me', this.me.model, { rpm: car.rpm, throttle: car.throttle, gear: car.gear, speed, level: 0.8, far: 0, pan: 0, doppler: 1, sliding: false });
    sound.tyres(car, car.velocity.length());
    sound.scrape(car.scrape);
    if (car.impact > 1.5) { sound.hit(car.impact); this.rig.bump(car.impact); }
    car.impact = 0;
    across.set(1, 0, 0).applyQuaternion(this.rot);
    for (const i of [0, 1, 2, 3]) {
      contact.copy(car.shape.contacts[i]!).applyQuaternion(this.rot).add(this.pos);
      // Rubber only stays on hard ground, whatever the other wheels are on, and not where it is wet.
      this.skids.mark(i, car.slips[i]! > 0.4 && hard(car.under[i]!) && car.gaps[i]! < 0.08 && Math.abs(speed) > 1 && !this.stage.conditions.wet, contact, across);
    }
    const { camera: cam, conditions, quality, calm } = this.stage;
    dust.begin(quality, dt, calm.matches, this.rain.share);
    dust.own(car, this.pos, this.rot);
    this.rain.update(cam, car.velocity, conditions, quality, calm.matches, this.box.compose(this.pos, this.rot, ONE), this.cabin, dt);
    sound.rain(conditions.rain * (this.track.shade?.rained(cam.position.x, cam.position.y, cam.position.z) ?? 1));
    cam.getWorldDirection(noseOf);
    for (const [slot, r] of this.remotes) {
      const at = placeSound(cam.position, noseOf, car.velocity, r.position, r.velocity), st = r.state;
      r.view.fadeTag(at.far);
      dust.rival(r, this.track.collider, cam.position);
      sound.engine(`r${slot}`, r.view.model, { ...at, rpm: st?.rpm ?? 1000, throttle: st?.throttle ? 1 : 0, gear: st?.gear ?? 1, speed: r.velocity.length(), sliding: st?.sliding ?? false });
    }
    dust.end();
  }

  dispose() {
    this.input.dispose();
    this.touch.dispose();
    this.sound.dispose();
    this.view.dispose();
    this.skids.dispose();
    this.dust.dispose();
    this.rain.dispose();
    this.stage.rain = null;
    this.setGhost(null);
    this.guide?.dispose();
    this.drift?.dispose();
    this.setGrass(false);
    for (const r of this.remotes.values()) r.view.dispose();
    this.track.group.removeFromParent();
    this.hud.el.remove();
  }
}
