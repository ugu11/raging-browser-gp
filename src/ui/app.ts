import { MODES, outlookOf, type CarChoice, type LobbyState, type Mode, type Outlook, type TrackChoice } from '../../shared/protocol.ts';
import { fromDrop, fromFileList, openArchive, type SourceFile } from '../ac/archive.ts';
import { loadCar, type CarModel } from '../ac/car.ts';
import { importMods } from '../ac/import.ts';
import { Skylight } from '../ac/skylight.ts';
import { breathe, loadTrack, type Track } from '../ac/track.ts';
import { dress } from '../ac/wet.ts';
import { BUILTIN_CAR, BUILTIN_TRACK } from '../builtin.ts';
import { nameOf, type Wheel } from '../game/devices.ts';
import { layRubber, layWater } from '../game/rubber.ts';
import { RaceSession, type Driver } from '../game/session.ts';
import { clock } from '../game/hud.ts';
import type { TouchMode } from '../game/touch.ts';
import { Stage, type Quality } from '../game/stage.ts';
import * as library from '../library.ts';
import { cleanSetup, type Setup } from '../../shared/setup.ts';
import { classOf } from '../ac/class.ts';
import type { CarSpecs } from '../ac/pack.ts';
import { canTune } from '../game/slide.ts';
import { Ghost, GHOST_NAMES, GHOSTS, type GhostKind } from '../game/ghost.ts';
import { LapTrace } from '../game/lap-trace.ts';
import * as account from '../net/account.ts';
import { bestLap, keepLap } from '../net/best-laps.ts';
import * as catalog from '../net/catalog.ts';
import { NetClient } from '../net/client.ts';
import { ContentSync } from '../net/content.ts';
import { bestRun, DRIFT_ALONE, saveRun } from './drift-runs.ts';
import { placeOf } from './scenes.ts';
import { Showroom } from './showroom.ts';

interface CarSetup { on: boolean; setup: Setup }
interface Saved extends Outlook { mode: Mode; name: string; car: CarChoice; track: TrackChoice; quality: Quality; volume: number; sensitivity: number; racingLine: boolean; ghost: GhostKind; grass: boolean; wheel: Wheel | null; wheelRange: number; touch: TouchMode; joystick: 'left' | 'right'; /** Per car. Kept while switched off. */ setups: Record<string, CarSetup> }
const DEFAULTS: Saved = {
  mode: 'laps', name: '', car: { key: BUILTIN_CAR, name: 'Starter GT', skin: 'Signal' }, track: { key: BUILTIN_TRACK, layout: '', name: 'Starter Raceway' },
  quality: matchMedia('(pointer: coarse)').matches ? 'low' : 'high', volume: 0.7, sensitivity: 1, racingLine: true, ghost: 'off', grass: true, wheel: null, wheelRange: 0.4, touch: 'auto', joystick: 'left', setups: {}, ...outlookOf(null),
};
const STORE = 'rbgp';
export const load = (): Saved => { try { const s = JSON.parse(localStorage.getItem(STORE) ?? '{}'); return { ...DEFAULTS, ...s, ...outlookOf(s), mode: MODES.includes(s.mode) ? s.mode : DEFAULTS.mode }; } catch { return DEFAULTS; } };

export type Dialog = 'cars' | 'tracks' | 'settings' | 'controllers' | 'menu' | 'account' | 'board' | 'setup' | null;

/** Application state and flow. Components read fields and call methods; `changed` re-renders. */
export class App {
  saved = load();
  cars: library.Entry[] = [];
  tracks: library.Entry[] = [];
  dialog: Dialog = null;
  busy: { text: string; f: number } | null = null;
  toast = '';
  lobby: LobbyState | null = null;
  reconnecting = false;
  connecting = false;
  inviteCode = /^#([A-Za-z0-9]{6})$/.exec(location.hash)?.[1]?.toUpperCase() ?? '';
  needsPassword = false;
  session: RaceSession | null = null;
  net: NetClient | null = null;
  sync: ContentSync | null = null;
  readonly stage: Stage;
  /** Track whose leaderboard is open. */
  boardTrack: TrackChoice = this.saved.track;
  private showroom: Showroom;
  private render: () => void;
  private models = new Map<string, Promise<CarModel>>();
  private track: { id: string; value: Track } | null = null;
  private toastTimer = 0;
  private lastFrame = 0;
  private carRequest = 0;
  private loadingRace = false;
  private reported = -1;
  /** One at a time: the race can be called while a slow computer is still loading for qualifying. */
  private starting = Promise.resolve();
  private heat = -1;

  constructor(canvas: HTMLCanvasElement, render: () => void) {
    this.render = render;
    this.stage = new Stage(canvas, this.saved.quality);
    this.showroom = new Showroom(this.stage, placeOf(this.mode));
    this.showroom.show(true);
    this.stage.renderer.setAnimationLoop((t) => this.frame(t));
    addEventListener('gamepadconnected', ({ gamepad: g }) => {
      if (this.dialog === 'controllers') return;
      const known = g.mapping === 'standard' || Object.values(this.saved.wheel ?? {}).some((s) => s.id === g.id);
      this.say(known ? `${nameOf(g)} connected` : `${nameOf(g)} connected. Set it up under Settings, Controllers`);
    });
    addEventListener('gamepaddisconnected', ({ gamepad: g }) => this.say(`${nameOf(g)} disconnected`));
    addEventListener('pagehide', (e) => { if (!e.persisted) this.net?.close(); });
    addEventListener('beforeunload', (e) => { if (this.session && this.lobby) e.preventDefault(); });
  }
  /** Also from the menu button of a controller, which closes the menu again. */
  private toggleMenu() { if (!this.dialog || this.dialog === 'menu') this.open(this.dialog ? null : 'menu'); }
  async start() {
    void account.check().then(() => this.changed());
    await library.dropOldBorrowed();
    await this.refresh();
    const known = () => this.cars.some((c) => c.key === this.saved.car.key) && this.tracks.some((c) => c.key === this.saved.track.key);
    const loaded = this.loadCatalog();
    if (!known()) await loaded;
    if (!this.cars.some((c) => c.key === this.saved.car.key)) this.saved.car = DEFAULTS.car;
    if (!this.tracks.some((c) => c.key === this.saved.track.key)) this.saved.track = DEFAULTS.track;
    this.changed();
    void this.showCar().then(() => this.fetchTrack());
  }
  /** Has the chosen track here before anyone presses Drive. In a lobby that is ContentSync's work. */
  private async fetchTrack() {
    const { key } = this.saved.track;
    if (this.lobby || !catalog.has(key) || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData || (await library.get(key))) return;
    await catalog.fetchPack(key, () => {}).catch(() => {}); // pressing Drive tries again and says what is wrong
  }
  changed() { if (!this.session && !this.loadingRace) this.showroom.setPlace(placeOf(this.mode)); this.render(); }
  private save() { try { localStorage.setItem(STORE, JSON.stringify(this.saved)); } catch { /* private window */ } }
  say(text: string) {
    this.toast = text;
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => { this.toast = ''; this.changed(); }, 6000);
    this.changed();
  }
  open(d: Dialog) { if (d === 'cars' || d === 'tracks') void this.loadCatalog(); this.dialog = d; this.session?.setPaused(d !== null); this.changed(); }
  private async refresh() {
    const all = async (kind: 'car' | 'track') => {
      const [first, ...own] = await library.list(kind), shared = catalog.entries(kind).sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
      return [first!, ...shared, ...own.filter((e) => !catalog.has(e.key))];
    };
    [this.cars, this.tracks] = await Promise.all([all('car'), all('track')]);
    // The admin may have renamed what was picked last time.
    const car = this.cars.find((c) => c.key === this.saved.car.key), track = this.tracks.find((t) => t.key === this.saved.track.key);
    if (car) this.saved.car = { ...this.saved.car, name: car.manifest.name };
    if (track) this.saved.track = { ...this.saved.track, name: track.manifest.layouts?.find((l) => l.id === this.saved.track.layout)?.name ?? track.manifest.name };
  }
  private async loadCatalog(timeout?: number) { await catalog.load(timeout); await this.refresh(); this.changed(); }
  /** From this computer, or from the server's catalogue the first time. */
  private async pack(key: string, name: string) {
    const local = await library.get(key);
    if (local) void library.used(key);
    if (local || !catalog.has(key)) return local;
    const text = `Downloading ${name}`, base = this.loadingRace ? this.busy?.f ?? 0 : 0;
    try {
      return await catalog.fetchPack(key, (f) => { this.busy = { text: `${text} ${Math.round(f * 100)}%`, f: Math.max(base, f) }; this.changed(); });
    } finally { if (!this.loadingRace && this.busy?.text.startsWith(text)) { this.busy = null; this.changed(); } }
  }

  private frame(t: number) {
    const dt = Math.min(0.25, (t - this.lastFrame) / 1000);
    this.lastFrame = t;
    if (this.loadingRace) return; // leave the CPU to the loader
    if (this.session) this.session.update(dt); else this.showroom.update(dt);
  }

  // Account -------------------------------------------------------------------------------------
  get accounts() { return account.enabled; }
  get driver() { return account.me?.name; }
  signedIn() { this.open(null); this.say(`Welcome, ${this.driver}`); }
  async signOut() { const done = account.signOut(); this.open(null); await done; }
  showBoard(t: TrackChoice) { this.boardTrack = t; this.open('board'); }
  private async saveLap(track: TrackChoice, car: CarChoice, lap: number, trace: LapTrace | null, sectors?: number[]) {
    if (!this.driver) return;
    const session = this.session;
    try {
      const r = await account.addTime({ track, car: car.name, carKey: car.key, time: Math.round(lap * 1000), lap: trace ? String(trace) : undefined, sectors });
      if (r.improved && session) void this.sectorRecord(track, session);
      if (r.rank === 1 && r.improved) this.say(`${clock(r.time / 1000)} saved. You are number 1 on ${track.name}, a new world record`);
      else if (r.improved) this.say(`${clock(r.time / 1000)} saved. You are number ${r.rank} on ${track.name}`);
      else if (r.car?.improved) this.say(`${clock(r.car.time / 1000)} saved. You are number ${r.car.rank} on ${track.name} with this car`);
      if ((this.saved.ghost === 'world' && r.improved && r.rank === 1) || (this.saved.ghost === 'car' && r.car?.improved && r.car.rank === 1)) void this.haunt?.(false);
      if (r.improved || r.car?.improved) await this.readRecords().catch(() => {});
    } catch (e) { this.say(`Lap not saved. ${(e as Error).message}`); }
  }

  /** Shows the best laps of anyone while driving against the clock. */
  private async followRecords(session: RaceSession, track: TrackChoice, car: CarChoice) {
    if (!session.hot) return;
    this.readRecords = async () => {
      if (!account.enabled) await account.check();
      if (!account.enabled) return false;
      const [all, own] = await Promise.all([account.board(track), account.board(track, car.name)]);
      if (this.session === session) session.hud.records(all.rows[0] ?? null, own.rows[0] ?? null);
      return true;
    };
    // The server may still be waking up. After that others seldom set a record, and every look costs database reads.
    while (this.session === session) {
      const known = !document.hidden && (await this.readRecords().catch(() => false));
      await new Promise((r) => setTimeout(r, known ? 300_000 : 30_000));
    }
  }
  private readRecords: () => Promise<boolean> = async () => false;
  /** Nobody waits for these: without them no sector is purple. */
  private async sectorRecord(track: TrackChoice, session: RaceSession) {
    if (account.enabled) await account.board(track).then((b) => session.setSectorRecord(b.sectors), () => {});
  }

  /** Puts the chosen ghost on the track. With `say` the driver hears what it is, or why there is none. */
  private async showGhost(session: RaceSession, track: TrackChoice, car: CarChoice, say: boolean) {
    const kind = this.saved.ghost, request = ++this.ghostRequest, current = () => this.session === session && this.ghostRequest === request, note = (t: string) => { if (say && current()) session.hud.note(t, 3); };
    if (kind === 'off') { session.setGhost(null); return note('Ghost off'); }
    note(`Ghost: ${GHOST_NAMES[kind]}`);
    try {
      let lap = session.personal, label = 'You', shape = car;
      if (kind !== 'mine') {
        if (!account.enabled) await account.check();
        const g = account.enabled ? await account.ghost(track, kind === 'car' ? car.name : undefined) : null;
        lap = g && LapTrace.parse(g.lap);
        // Another car is only shown as itself when it is on this computer already: a ghost is not worth a long download.
        if (g) { label = g.name; if (g.carKey !== car.key && (await library.get(g.carKey))) shape = { key: g.carKey, name: g.car, skin: '' }; }
      }
      if (!current()) return;
      if (!lap) { session.setGhost(null); return note(kind === 'mine' ? 'No best lap here yet with this car. Drive one to see its ghost' : account.enabled ? 'No ghost for this record yet' : 'Records are not available right now'); }
      const model = await this.model(shape).catch(() => this.model(car));
      if (current()) session.setGhost(new Ghost(lap, model, kind, `${label}  ${clock(lap.time)}`));
    } catch (e) { if (current()) session.setGhost(null); note(`No ghost. ${(e as Error).message}`); }
  }
  private haunt: ((say: boolean) => Promise<void>) | null = null;
  private ghostRequest = 0;

  // Preferences ---------------------------------------------------------------------------------
  setGhost(g: GhostKind, say = false) { this.saved.ghost = g; void this.haunt?.(say); this.save(); this.changed(); }
  setName(name: string) { this.saved.name = name.slice(0, 20); this.save(); this.changed(); }
  setVolume(v: number) { this.saved.volume = v; this.session?.setVolume(v); this.save(); this.changed(); }
  setSensitivity(v: number) { this.saved.sensitivity = v; this.session?.setSensitivity(v); this.save(); this.changed(); }
  setTouch(change: Partial<Pick<Saved, 'touch' | 'joystick'>>) { Object.assign(this.saved, change); this.session?.setTouch(this.saved.touch, this.saved.joystick); this.save(); this.changed(); }
  setWheel(w: Wheel | null) { this.saved.wheel = w; this.session?.setWheel(w, this.saved.wheelRange); this.save(); this.changed(); }
  setWheelRange(v: number) { this.saved.wheelRange = v; this.session?.setWheel(this.saved.wheel, v); this.save(); this.changed(); }
  setRacingLine(on: boolean) { this.saved.racingLine = on; this.session?.setRacingLine(on); this.save(); this.changed(); }
  setGrass(on: boolean) { this.saved.grass = on; this.session?.setGrass(on); this.save(); this.changed(); }
  setQuality(q: Quality) {
    this.saved.quality = q;
    this.stage.setQuality(q);
    this.session?.setGrass(this.saved.grass);
    this.save();
    this.changed();
    if (this.session) this.say('Texture detail changes from the next race');
    else { this.dropModels(new Set()); this.dropTrack(); void this.showCar(); }
  }
  /** The host's choice is everyone's. */
  /** The kind of race: the lobby's, or what was picked on the first page. */
  get mode(): Mode { return this.lobby?.settings.mode ?? this.saved.mode; }
  setMode(mode: Mode) { this.saved.mode = mode; this.save(); if (this.isHost) this.setLobby({ mode }); this.changed(); }
  setOutlook(change: Partial<Outlook>) { Object.assign(this.saved, change); this.save(); if (this.isHost) this.setLobby(change); this.changed(); }
  chooseCar(e: library.Entry, skin?: string) {
    const skins = e.manifest.skins ?? [];
    this.saved.car = { key: e.key, name: e.manifest.name, skin: skin ?? skins[Math.floor(Math.random() * skins.length)] };
    this.useSetup();
    void this.showCar();
  }
  /** The chosen car's figures, with its class. */
  get specs(): CarSpecs | undefined {
    const { key, name } = this.saved.car, m = this.cars.find((c) => c.key === key)?.manifest;
    return m?.specs && { ...m.specs, class: classOf(m.specs, { id: m.id, name }) };
  }
  get setup(): CarSetup { return this.saved.setups[this.saved.car.key] ?? { on: false, setup: {} }; }
  setSetup(change: Partial<CarSetup>) {
    this.saved.setups = { ...this.saved.setups, [this.saved.car.key]: { ...this.setup, ...change } };
    this.useSetup();
  }
  /** Puts the setup kept for the chosen car on it, and tells the lobby. */
  private useSetup() {
    const { on, setup } = this.setup, car = this.specs;
    this.saved.car = { ...this.saved.car, setup: on ? (car && canTune(car) ? cleanSetup(setup) ?? {} : {}) : undefined };
    this.save();
    this.net?.send({ t: 'car', car: this.saved.car });
    this.changed();
  }
  chooseTrack(e: library.Entry, layout: string) {
    const l = e.manifest.layouts?.find((x) => x.id === layout);
    this.saved.track = { key: e.key, layout, name: l?.name ?? e.manifest.name };
    this.save();
    if (this.isHost) this.setLobby({ track: this.saved.track });
    void this.fetchTrack();
    this.open(null);
  }

  // Mods ----------------------------------------------------------------------------------------
  /** Includes the figures, so a car the admin has just retuned is loaded again. */
  private modelId(car: CarChoice) { return `${car.key}|${car.skin ?? ''}|${JSON.stringify(catalog.specs(car.key) ?? '')}`; }
  private model(car: CarChoice): Promise<CarModel> {
    const id = this.modelId(car);
    let m = this.models.get(id);
    if (!m) {
      m = this.pack(car.key, car.name).then((p) => { if (!p) throw new Error(`${car.name} is not on this computer`); return loadCar(p, car.skin, this.stage.gpu, this.stage.limits, catalog.specs(car.key)); });
      this.models.set(id, m);
      m.catch(() => this.models.delete(id));
    }
    return m;
  }
  private dropModels(keep: Set<string>) {
    for (const [id, m] of this.models) if (!keep.has(id)) { this.models.delete(id); void m.then((x) => x.dispose(), () => {}); }
  }
  private dropTrack() { this.track?.value.dispose(); this.track = null; }
  private async showCar() {
    const request = ++this.carRequest, car = this.saved.car;
    try {
      const m = await this.model(car);
      if (request !== this.carRequest) return;
      this.showroom.setCar(m);
      this.dropModels(new Set([this.modelId(car)]));
    } catch (e) { if (request === this.carRequest) this.say(`Could not show that car: ${(e as Error).message}`); }
  }

  async importFiles(files: File[]) {
    const loose = fromFileList(files.filter((f) => f.webkitRelativePath));
    await this.importAll(files.filter((f) => !f.webkitRelativePath), loose);
  }
  async importDrop(dt: DataTransfer) {
    const { archives, folder } = await fromDrop(dt);
    await this.importAll(archives, folder);
  }
  private async importAll(archives: File[], folder: SourceFile[]) {
    if (this.busy) return;
    const added: library.Entry['manifest'][] = [], problems: string[] = [];
    let lastKey = '';
    const run = async (label: string, open: () => Promise<SourceFile[]>) => {
      this.busy = { text: `Opening ${label}`, f: 0 };
      this.changed();
      try {
        await breathe();
        const r = await importMods(await open(), label, (text) => { this.busy = { text, f: 0 }; this.changed(); });
        problems.push(...r.problems);
        for (const p of r.packs) {
          this.busy = { text: `Saving ${p.manifest.name}`, f: 0 };
          this.changed();
          lastKey = await library.add(p);
          added.push(p.manifest);
        }
      } catch (e) { problems.push((e as Error).message); }
    };
    for (const f of archives) await run(f.name, () => openArchive(f));
    if (folder.length) await run('folder', async () => folder);
    this.busy = null;
    await this.refresh();
    if (added.length === 1 && !this.session) {
      const m = added[0]!, e = (m.kind === 'car' ? this.cars : this.tracks).find((x) => x.key === lastKey);
      if (e && m.kind === 'car') this.chooseCar(e);
      else if (e && (!this.lobby || this.isHost)) this.chooseTrack(e, e.manifest.layouts?.[0]?.id ?? '');
    }
    const names = added.map((m) => m.name).join(', ');
    this.say([names && `Added ${names}.`, ...problems].filter(Boolean).join(' ') || 'Nothing to import there');
  }
  async removeMod(e: library.Entry) {
    if (this.lobby && [this.lobby.settings.track.key, this.saved.car.key].includes(e.key)) return this.say('That mod is in use in this lobby');
    await library.remove(e.key);
    await this.refresh();
    if (this.saved.car.key === e.key) this.chooseCar(this.cars[0]!);
    if (this.saved.track.key === e.key) { this.saved.track = DEFAULTS.track; this.save(); }
    this.changed();
  }

  // Driving -------------------------------------------------------------------------------------
  private async prepare(drivers: { slot: number; place: number; name: string; car: CarChoice; me: boolean }[], choice: TrackChoice): Promise<{ track: Track; drivers: Driver[] }> {
    const step = (text: string, f: number) => { this.busy = { text, f }; this.changed(); };
    step('Loading track', 0);
    const id = `${choice.key}|${choice.layout}`;
    if (this.track?.id !== id) {
      this.dropTrack();
      const pack = await this.pack(choice.key, choice.name);
      if (!pack) throw new Error('The track is not on this computer');
      this.track = { id, value: await loadTrack(pack, choice.layout, this.stage.gpu, this.stage.limits, (t, f) => step(t, f * 0.8)) };
      layRubber(this.track.value);
      layWater(this.track.value);
      // Whatever does not fit in this time follows while driving, nearest first.
      const shade = this.stage.limits.shading ? (this.track.value.shade = new Skylight(this.track.value)) : null, end = performance.now() + 1200;
      while (shade && performance.now() < end && shade.work(12)) { step('Shading', 0.8 + 0.05 * (shade.done / shade.cells.length)); await breathe(); }
    }
    this.track.value.shade?.use();
    step('Loading cars', 0.85);
    const ready: Driver[] = [];
    for (const d of drivers) {
      // One broken car mod should not stop everyone from racing.
      const model = await this.model(d.car).catch((e) => { console.warn(e); return this.model(DEFAULTS.car); });
      ready.push({ slot: d.slot, place: d.place, name: d.name, me: d.me, model, setup: d.car.setup });
      await breathe();
    }
    step('Warming up', 0.95);
    await breathe();
    return { track: this.track.value, drivers: ready };
  }
  private async enter(make: (p: { track: Track; drivers: Driver[] }) => RaceSession, drivers: { slot: number; place: number; name: string; car: CarChoice; me: boolean }[], choice: TrackChoice, outlook: Outlook): Promise<boolean> {
    if (this.loadingRace) return false;
    this.endSession();
    this.dialog = null;
    this.loadingRace = true;
    this.toast = '';
    try {
      const ready = await this.prepare(drivers, choice);
      this.showroom.show(false);
      this.stage.setOutlook(outlook);
      dress(ready.track.group);
      this.session = make(ready);
      this.session.setSensitivity(this.saved.sensitivity);
      this.session.setWheel(this.saved.wheel, this.saved.wheelRange);
      this.session.setTouch(this.saved.touch, this.saved.joystick);
      this.session.setRacingLine(this.saved.racingLine);
      this.session.setGrass(this.saved.grass);
      this.session.onLine = (on) => { this.saved.racingLine = on; this.save(); this.changed(); };
      const mine = drivers.find((d) => d.me)!;
      // Times would not compare while cars can drive in two ways.
      if (!mine.car.setup) this.session.onBest = (lap, trace, sectors) => void this.saveLap(choice, mine.car, lap, trace, sectors);
      const session = this.session;
      if (!mine.car.setup && !session.drift) void this.sectorRecord(choice, session);
      void this.followRecords(session, choice, mine.car);
      session.onPersonal = (lap) => { void keepLap(choice, mine.car, lap); if (this.saved.ghost === 'mine') void this.haunt?.(false); };
      void bestLap(choice, mine.car).then((lap) => { if (lap && lap.time < (session.personal?.time ?? Infinity)) { session.personal = lap; if (this.saved.ghost === 'mine') void this.haunt?.(false); } });
      session.onGhost = () => this.setGhost(GHOSTS[(GHOSTS.indexOf(this.saved.ghost) + 1) % GHOSTS.length]!, true);
      this.haunt = session.hot ? (say) => this.showGhost(session, choice, mine.car, say) : null;
      void this.haunt?.(false);
      this.stage.compile();
      return true;
    } catch (e) {
      this.showroom.show(true);
      this.say(`Could not start: ${(e as Error).message}`);
      return false;
    } finally { this.loadingRace = false; this.busy = null; this.changed(); }
  }
  /** Practice is drifting. Kept for the restart button. */
  private drifting = false;
  async practice(drift = this.drifting) {
    this.drifting = drift;
    await this.loadCatalog(2000);
    const { car, track, volume } = this.saved;
    return this.enter(({ track: t, drivers }) => {
      const session = new RaceSession(this.stage, t, drivers, drift ? DRIFT_ALONE : null, null, volume, () => this.toggleMenu());
      if (session.drift) { session.drift.record = bestRun(track); session.onRun = (points) => saveRun(track, points); }
      return session;
    }, [{ slot: 0, place: 0, name: 'You', car, me: true }], track, outlookOf(this.saved));
  }
  private endSession() {
    this.session?.dispose();
    this.session = this.haunt = null;
    this.showroom.show(true);
  }
  leaveSession() {
    this.dialog = null;
    if (this.lobby) this.leaveLobby();
    this.endSession();
    this.changed();
    void this.showCar();
  }

  // Lobby ---------------------------------------------------------------------------------------
  get isHost() { return !!this.lobby && this.lobby.hostId === this.net?.id; }
  get self() { return this.lobby?.players.find((p) => p.id === this.net?.id); }
  createLobby(password: string) { this.connect((name) => ({ t: 'create', name, car: this.saved.car, password: password || undefined })); }
  joinLobby(code: string, password: string) { this.inviteCode = code; this.connect((name) => ({ t: 'join', code, name, car: this.saved.car, password: password || undefined })); }

  private connect(first: (name: string) => Parameters<NetClient['open']>[0]) {
    this.net?.close();
    this.connecting = true;
    this.needsPassword = false;
    this.reported = -1;
    const net: NetClient = new NetClient({
      state: (s) => this.lobbyState(net, s),
      joined: () => {
        this.connecting = false;
        history.replaceState(null, '', `#${net.code}`);
        if (this.lobby?.hostId === net.id && this.lobby.phase === 'lobby' && this.lobby.players.length === 1) this.setLobby({ mode: this.saved.mode, track: this.saved.track, ...outlookOf(this.saved) });
      },
      race: () => { this.starting = this.starting.then(() => this.startOnline(net)); },
      car: (slot, s) => this.session?.receive(slot, s),
      reconnecting: (on) => { this.reconnecting = on; this.changed(); },
      error: (code, message) => {
        this.connecting = false;
        if (code === 'password') this.needsPassword = true;
        if (this.lobby && (code === 'kicked' || code === 'expired')) { this.dropLobby(); this.endSession(); }
        this.say(message);
      },
    });
    this.net = net;
    this.sync = new ContentSync(() => net, () => this.reportLoading(), (key, message) => {
      this.say(message);
      if (key === this.saved.car.key) this.chooseCar(this.cars[0]!);
      if (this.isHost && key === this.lobby?.settings.track.key) this.setLobby({ track: DEFAULTS.track });
    });
    net.open(first(this.driver ?? (this.saved.name.trim() || 'Driver')));
    this.changed();
  }
  private lobbyState(net: NetClient, s: LobbyState) {
    if (net !== this.net) return;
    const before = this.lobby;
    this.lobby = s;
    this.sync!.update(s, net.id);
    if (before) for (const p of before.players) if (!s.players.some((x) => x.id === p.id)) this.session?.dropDriver(p.slot);
    if (this.session && s.phase !== 'race' && !this.loadingRace) { this.dialog = null; this.endSession(); }
    this.changed();
  }
  private reportLoading() {
    const p = this.sync!.progress;
    if (Math.abs(p - this.reported) > 0.02 || (p === 1 && this.reported !== 1) || this.self?.loading !== p && p === 1) { this.reported = p; this.net?.send({ t: 'loading', value: p }); }
    this.changed();
  }
  setLobby(change: Partial<LobbyState['settings']>) { if (this.lobby) this.net?.send({ t: 'settings', settings: { ...this.lobby.settings, ...change } }); }

  private async startOnline(net: NetClient) {
    // Everyone should race with the figures the server has now.
    await this.loadCatalog(4000);
    const s = this.lobby, id = net.id;
    if (net !== this.net || s?.phase !== 'race' || (this.session && this.heat === s.heat)) return;
    this.heat = s.heat;
    const racers = s.players.filter((p) => p.racing).map((p) => ({ slot: p.slot, place: s.grid?.indexOf(p.id) ?? p.slot, name: p.name, car: p.car, me: p.id === id }));
    if (!racers.some((r) => r.me)) return;
    const ok = await this.enter(({ track, drivers }) => new RaceSession(this.stage, track, drivers, s.settings, {
      now: () => net.now(),
      sendState: (b) => net.sendState(b),
      lap: (laps, best, total, finished, penalty, runs) => net.send({ t: 'lap', laps, best, total, finished, penalty, runs }),
      startAt: () => this.lobby?.startAt ?? null,
      collisions: s.settings.collisions,
      limits: s.settings.limits !== false,
      offline: (slot) => this.lobby?.players.find((p) => p.slot === slot)?.connected === false,
      qualifying: s.qualifying === true,
      best: (slot) => this.lobby?.players.find((p) => p.slot === slot)?.best ?? null,
      status: () => `${Math.round(net.rtt)} ms`,
    }, this.saved.volume, () => this.toggleMenu()), racers, s.settings.track, outlookOf(s.settings));
    if (!ok) { this.leaveLobby(); return; }
    // The race may have been called off while we were loading, or this was qualifying and the race is next.
    if (this.lobby?.phase !== 'race' || this.lobby.heat !== s.heat) this.endSession();
    else net.send({ t: 'gridded' });
    this.changed();
  }
  private dropLobby() {
    this.sync?.stop();
    this.net?.close();
    this.net = this.sync = this.lobby = null;
    this.reconnecting = false;
    this.inviteCode = '';
    history.replaceState(null, '', location.pathname);
  }
  leaveLobby() { this.dropLobby(); this.changed(); }
}
