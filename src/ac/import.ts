import { readAcd } from './acd.ts';
import { readChassis, readPower } from './chassis.ts';
import type { SourceFile } from './archive.ts';
import { readBank, wavOf } from './bank.ts';
import { classOf } from './class.ts';
import { readEngine } from './engine.ts';
import { parseKn5, walk } from './kn5.ts';
import { Pack, type CarSpecs, type Layout } from './pack.ts';
import { decodeText, num, parseIni, parseLooseJson, vec, type Ini } from './text.ts';

interface Root { dir: string; kind: 'car' | 'track' }

const MARKERS: [RegExp, Root['kind']][] = [
  [/^(.*?)(?:^|\/)ui\/ui_car\.json$/i, 'car'],
  [/^(.*?)(?:^|\/)data\/car\.ini$/i, 'car'],
  [/^(.*?)(?:^|\/)(?:data\.acd|collider\.kn5)$/i, 'car'],
  [/^(.*?)(?:^|\/)ui\/(?:[^/]+\/)?ui_track\.json$/i, 'track'],
  [/^(.*?)(?:^|\/)data\/surfaces\.ini$/i, 'track'],
  [/^(.*?)(?:^|\/)models(?:_[^/]+)?\.ini$/i, 'track'],
  [/^(.*?)(?:^|\/)ai\/fast_lane\.ai$/i, 'track'],
];
const within = (path: string, dir: string) => !dir || path.startsWith(`${dir}/`);

/** Finds every car and track folder in a pile of files, whatever the archive wraps them in. */
export function findRoots(paths: string[]): Root[] {
  const found = new Map<string, Root>();
  const kn5s = paths.filter((p) => /\.kn5$/i.test(p));
  for (const [re, kind] of MARKERS) for (const p of paths) {
    const m = re.exec(p);
    if (!m) continue;
    const dir = m[1]!;
    const direct = kn5s.some((k) => within(k, dir) && !k.slice(dir ? dir.length + 1 : 0).includes('/'));
    if (direct && !found.has(dir)) found.set(dir, { dir, kind });
  }
  return [...found.values()];
}

async function bytes(f: SourceFile): Promise<Uint8Array<ArrayBuffer>> {
  const d = await f.read();
  return d instanceof Blob ? new Uint8Array(await d.arrayBuffer()) : d;
}
async function whole(f: SourceFile): Promise<ArrayBuffer> {
  const b = await bytes(f);
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer;
}

export interface ImportResult { packs: Pack[]; problems: string[] }

export async function importMods(files: SourceFile[], label: string, progress: (msg: string) => void): Promise<ImportResult> {
  const roots = findRoots(files.map((f) => f.path));
  const problems: string[] = [];
  // Bare models without any mod folder around them: look inside to tell cars from tracks.
  for (const f of files) {
    if (!/\.kn5$/i.test(f.path)) continue;
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    if (roots.some((r) => within(f.path, r.dir))) continue;
    try {
      let car = false;
      walk(parseKn5(await whole(f)).root, (n) => { if (/^WHEEL_[LR][FR]$/i.test(n.name)) car = true; });
      roots.push({ dir, kind: car ? 'car' : 'track' });
    } catch (e) { problems.push(`${f.path}: ${(e as Error).message}`); }
  }
  const packs: Pack[] = [];
  for (const root of roots) {
    const id = root.dir.split('/').pop() || label.replace(/\.[^.]+$/, '');
    progress(`Reading ${id}`);
    const own = files.filter((f) => within(f.path, root.dir)).map((f) => ({ ...f, path: root.dir ? f.path.slice(root.dir.length + 1) : f.path }));
    try { packs.push(await (root.kind === 'car' ? buildCar(id, own, (m) => problems.push(`${id}: ${m}`)) : buildTrack(id, own))); }
    catch (e) { problems.push(`${id}: ${(e as Error).message}`); }
  }
  if (!packs.length && !problems.length) problems.push(`${label}: no car or track model (.kn5) found`);
  return { packs, problems };
}

const collect = async (files: SourceFile[]) => Promise.all(files.map(async (f) => ({ path: f.path, data: await f.read() })));

class Files {
  private map: Map<string, SourceFile>;
  readonly list: SourceFile[];
  constructor(list: SourceFile[]) {
    this.list = list;
    this.map = new Map(list.map((f) => [f.path.toLowerCase(), f]));
  }
  add(path: string, data: Uint8Array<ArrayBuffer>) { this.map.set(path, { path, size: data.length, read: async () => data }); }
  get(p: string) { return this.map.get(p.toLowerCase()); }
  async json(p: string) { const f = this.get(p); return f ? parseLooseJson(decodeText(await bytes(f))) : {}; }
  async ini(p: string): Promise<Ini> { const f = this.get(p); return f ? parseIni(decodeText(await bytes(f))) : {}; }
}

const SKIN_BUDGET = 160 * 1024 * 1024, SOUND_BUDGET = 6 * 1024 * 1024;
/** Plain engine recordings, optionally with the rpm they were made at. */
export const RECORDING = /^sfx\/engine(?:_(\d{3,5}))?\.(?:wav|ogg|mp3)$/i;
/** What is kept of a mod's sound bank: how its layers play, and its recordings. */
export const BANK = 'sfx/bank.json', bankClip = (i: number) => `sfx/bank_${i}.wav`;

/** AC names the main model after the folder; otherwise the biggest one that is not a LOD or helper wins. */
export function mainCarModel<T extends { path: string; size: number }>(files: T[], id: string): T | undefined {
  const top = files.filter((f) => /^[^/]+\.kn5$/i.test(f.path) && !/^(collider|driver)/i.test(f.path));
  const full = top.filter((f) => !/(_lod_?[b-z]|_[b-d])\.kn5$/i.test(f.path));
  return full.find((f) => f.path.toLowerCase() === `${id.toLowerCase()}.kn5`) ?? [...(full.length ? full : top)].sort((a, b) => b.size - a.size)[0];
}

/** The engine recordings out of the mod's sound bank, as plain files. The bank itself is far too big to send around. */
async function engineSounds(id: string, files: Files): Promise<{ path: string; data: Uint8Array<ArrayBuffer> }[]> {
  const banks = files.list.filter((f) => /^sfx\/[^/]+\.bank$/i.test(f.path)), bank = files.get(`sfx/${id}.bank`) ?? banks.sort((a, b) => b.size - a.size)[0];
  if (!bank) return [];
  const names = files.get('sfx/guids.txt'), { layers, clips } = readBank(await bytes(bank), names ? decodeText(await bytes(names)) : '', id);
  return [{ path: BANK, data: new TextEncoder().encode(JSON.stringify(layers)) }, ...clips.map((c, i) => ({ path: bankClip(i), data: wavOf(c.data, c.rate) }))];
}

async function buildCar(id: string, list: SourceFile[], warn: (msg: string) => void): Promise<Pack> {
  const files = new Files(list);
  const main = mainCarModel(list, id);
  if (!main) throw new Error('no car model found');
  parseKn5(await whole(main)); // fail now rather than on the grid
  const ui = await files.json('ui/ui_car.json');
  await unpackData(id, files, main.path, warn);

  const skins: string[] = [], keep = [main];
  let budget = SKIN_BUDGET;
  const bySkin = Map.groupBy(list.filter((f) => /^skins\/[^/]+\/[^/]+\.(dds|png|jpe?g)$/i.test(f.path)), (f) => f.path.split('/')[1]!);
  for (const [skin, sf] of [...bySkin].sort(([a], [b]) => a.localeCompare(b))) {
    const size = sf.reduce((s, f) => s + f.size, 0);
    if (size > budget) continue;
    budget -= size;
    skins.push(skin);
    keep.push(...sf);
  }
  let quota = SOUND_BUDGET;
  for (const f of list.filter((f) => RECORDING.test(f.path)).sort((a, b) => a.path.localeCompare(b.path)).slice(0, 8)) if ((quota -= f.size) >= 0) keep.push(f);
  const sounds = quota < SOUND_BUDGET ? [] : await engineSounds(id, files).catch((e: Error) => { warn(`its own engine sound could not be used (${e.message}), so the game makes one`); return []; });
  return Pack.build({ kind: 'car', id, name: String(ui.name || id), author: ui.author ? String(ui.author) : undefined, skins, specs: await carSpecs(id, files, ui) }, [...await collect(keep), ...sounds]);
}

/** The data files a car's figures come from. */
const FIGURES = ['car', 'engine', 'drivetrain', 'tyres', 'suspensions', 'brakes', 'aero'];
/** Lets the figures be read out of a packed data file. Nothing of it is kept or sent on. */
async function unpackData(id: string, files: Files, main: string, warn: (msg: string) => void) {
  const packed = files.get('data.acd');
  if (!packed || files.get('data/car.ini')) return;
  const banks = files.list.map((f) => /^sfx\/([^/]+)\.bank$/i.exec(f.path)?.[1]).filter((n) => n !== undefined);
  const data = readAcd(await bytes(packed), [id, main.replace(/\.kn5$/i, ''), ...banks], (n) => n.endsWith('.lut') || FIGURES.some((f) => n === `${f}.ini`));
  if (data) for (const [name, d] of data) files.add(`data/${name}`, d);
  else warn('its physics data is locked, or its folder was renamed, so it drives like a typical car of its type');
}

async function carSpecs(id: string, files: Files, ui: Record<string, any>): Promise<CarSpecs> {
  const [car, engine, drivetrain, tyres, suspension, brakes, aero] = await Promise.all(FIGURES.map((n) => files.ini(`data/${n}.ini`))) as [Ini, Ini, Ini, Ini, Ini, Ini, Ini];
  const s = ui.specs ?? {};
  const clamp = (v: number | undefined, lo: number, hi: number, d: number) => (v && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const weight = num(car.BASIC?.TOTALMASS) ?? num(s.weight), mass = clamp(weight, 300, 8000, 1300);
  // ui power is in bhp; when the text says kW, convert.
  const listed = num(s.bhp);
  const watts = listed && listed * (/kw/i.test(String(s.bhp)) ? 1000 : 745.7);
  const power = clamp(watts, 20e3, 2000e3, mass * 220);
  const kmh = num(s.topspeed);
  const top = clamp(kmh && kmh * (/mph|mi\/h/i.test(String(s.topspeed)) ? 1.609 : 1) / 3.6, 20, 140, Math.min(110, Math.cbrt(power / 0.45)));
  const layout = drivetrain.TRACTION?.TYPE?.toUpperCase();
  const tags = Array.isArray(ui.tags) ? ui.tags.join(' ').toLowerCase() : '';
  const drive = layout === 'FWD' || layout === 'RWD' ? layout : layout?.startsWith('AWD') ? 'AWD' : /\bawd|4wd\b/.test(tags) ? 'AWD' : /\bfwd\b/.test(tags) ? 'FWD' : 'RWD';
  const curve: unknown[] = Array.isArray(ui.powerCurve) ? ui.powerCurve : [];
  const curveMax = Math.max(0, ...curve.map((p) => (Array.isArray(p) ? num(p[0]) ?? 0 : 0)));
  const specs: CarSpecs = {
    mass, power, topSpeed: top, drive,
    gears: Math.round(clamp(num(drivetrain.GEARS?.COUNT), 1, 10, 6)),
    maxRpm: clamp(num(engine.ENGINE_DATA?.LIMITER) ?? curveMax, 3000, 20000, 7500),
  };
  const points = curve.map((p) => (Array.isArray(p) ? [num(p[0]) ?? NaN, num(p[1]) ?? NaN] : [NaN, NaN]) as [number, number])
    .filter(([r, w]) => r >= 0 && w >= 0).sort((a, b) => a[0] - b[0]);
  const peak = Math.max(0, ...points.map((p) => p[1]));
  if (points.length >= 4 && peak > 0) specs.powerCurve = points.map(([r, w]) => [r, w / peak]);
  const final = num(drivetrain.GEARS?.FINAL), ratios = Array.from({ length: specs.gears }, (_, i) => (num(drivetrain.GEARS?.[`GEAR_${i + 1}`]) ?? 0) * (final ?? 0));
  if (ratios.every((r, i) => r > 0.5 && r < 60 && (!i || r < ratios[i - 1]!))) specs.ratios = ratios;
  // A mod can list several compounds: FRONT and REAR are the first, FRONT_1 and REAR_1 the second, and it says which one it starts on.
  const index = Math.round(num(tyres.COMPOUND_DEFAULT?.INDEX) ?? 0), compound = index > 0 && tyres[`FRONT_${index}`] && tyres[`REAR_${index}`] ? `_${index}` : '';
  const frontTyre = tyres[`FRONT${compound}`], rearTyre = tyres[`REAR${compound}`], muOf = (t: Ini[string] | undefined) => num(t?.DY_REF) ?? num(t?.DY0);
  const mu = muOf(frontTyre), rearMu = muOf(rearTyre), slip = num(frontTyre?.FRICTION_LIMIT_ANGLE);
  if (mu) specs.grip = Math.min(1.8, Math.max(0.9, mu));
  if (mu && rearMu && rearMu / mu > 0.7 && rearMu / mu < 1.4) specs.rearGrip = rearMu / mu;
  if (slip && slip >= 4 && slip <= 14) specs.peakSlip = slip;
  // The size of a box that turns as easily as the car: width, height, length.
  const [w = 0, , l = 0] = vec(car.BASIC?.INERTIA), turning = (w * w + l * l) / 12;
  if (turning > 0.6 && turning < 4) specs.yawInertia = turning;
  const fw = num(suspension.BASIC?.CG_LOCATION);
  if (fw) specs.frontWeight = Math.min(0.68, Math.max(0.32, fw));
  // Figures outside what a car could have are typing errors, or mean something else.
  const sane = (v: number | undefined, lo: number, hi: number) => (v !== undefined && v >= lo && v <= hi ? v : undefined);
  /** Shares are written as 0.6 or as 60. */
  const share = (v: number | undefined) => sane(v !== undefined && v > 1 ? v / 100 : v, 0.1, 0.9);
  const rolling = Math.PI * 2 / 60 * specs.maxRpm, more = {
    brakeFront: share(num(brakes.DATA?.FRONT_SHARE)), driveFront: drive === 'AWD' ? share(num(drivetrain.AWD?.FRONT_SHARE)) : undefined,
    // Newton metres at the crankshaft, at the revs the mod names.
    coast: sane(((num(engine.COAST_REF?.TORQUE) ?? 0) * rolling) / mass / top, 0.1, 6), shift: sane((num(drivetrain.GEARBOX?.CHANGE_UP_TIME) ?? 0) / 1000, 0.01, 1),
    // With all-wheel drive the rear one is listed elsewhere, and [DIFFERENTIAL] means nothing.
    diff: sane(num(drive === 'AWD' ? drivetrain.AWD?.REAR_DIFF_POWER : drivetrain.DIFFERENTIAL?.POWER), 0, 1),
    // Turns of the steering wheel over the ratio of the rack.
    lock: sane((num(car.CONTROLS?.STEER_LOCK) ?? 0) / Math.abs(num(car.CONTROLS?.STEER_RATIO) || 1), 10, 75),
    camber: sane(num(suspension.FRONT?.STATIC_CAMBER), -12, 3),
    // Written as metres the tie rod is moved out; its arm is some 15 cm long.
    toe: sane(((num(suspension.REAR?.TOE_OUT) ?? NaN) / -0.15) * (180 / Math.PI), -2, 2),
    turbo: sane(Object.entries(engine).reduce((sum, [k, t]) => sum + (/^TURBO_\d+$/.test(k) ? Math.min(num(t.MAX_BOOST) ?? 0, num(t.WASTEGATE) || 9) : 0), 0), 0.1, 5),
  };
  for (const [k, v] of Object.entries(more)) if (v !== undefined) specs[k as keyof typeof more] = v;
  const rf = num(tyres.FRONT?.RADIUS), rr = num(tyres.REAR?.RADIUS);
  if (rf && rr) specs.wheelRadius = [rf, rr];
  // BASEY is the wheel centre's height relative to the centre of gravity.
  const baseY = num(suspension.FRONT?.BASEY);
  if (rf && baseY !== undefined && baseY < 0.2 && baseY > -0.6) specs.cgHeight = Math.min(0.8, Math.max(0.2, rf - baseY));
  specs.class = classOf(specs, { id, name: String(ui.name ?? ''), tags: Array.isArray(ui.tags) ? ui.tags.join(' | ') : '', class: String(ui.class ?? ''), year: num(ui.year), unweighed: !weight });
  const data = { suspension, tyre: frontTyre, brakes, aero, engine, table: async (n: string) => { const f = files.get(`data/${n}`); return f && decodeText(await bytes(f)); } };
  Object.assign(specs, await readChassis(data, specs));
  if (!specs.powerCurve) { const own = await readPower(data); if (own) specs.powerCurve = own; }
  const sound = readEngine(id, ui, engine);
  if (sound) specs.engine = sound;
  const eye = vec(car.GRAPHICS?.DRIVEREYES);
  const offset = vec(car.BASIC?.GRAPHICS_OFFSET);
  // DRIVEREYES is relative to the centre of gravity; subtracting the offset puts it in model space.
  if (eye.length === 3 && eye[1]) specs.eye = [eye[0]! - (offset[0] ?? 0), eye[1]! - (offset[1] ?? 0), eye[2]! - (offset[2] ?? 0)];
  return specs;
}

async function buildTrack(id: string, list: SourceFile[]): Promise<Pack> {
  const files = new Files(list);
  const layouts: Layout[] = [];
  const describe = async (layout: string) => {
    let ui = await files.json(layout ? `ui/${layout}/ui_track.json` : 'ui/ui_track.json');
    if (!layout && !ui.name) {
      const only = list.filter((f) => /^ui\/[^/]+\/ui_track\.json$/i.test(f.path));
      if (only.length === 1) ui = await files.json(only[0]!.path);
    }
    layouts.push({ id: layout, name: String(ui.name || layout || id), length: ui.length ? String(ui.length) : undefined });
    return ui;
  };
  const variants = list.map((f) => /^models_([^/]+)\.ini$/i.exec(f.path)?.[1]).filter((v) => v !== undefined);
  let author: string | undefined;
  for (const v of files.get('models.ini') || !variants.length ? ['', ...variants] : variants) {
    const ui = await describe(v);
    author ??= ui.author ? String(ui.author) : undefined;
  }
  const keep = list.filter((f) =>
    (/^[^/]+\.kn5$/i.test(f.path)) || /^models(_[^/]+)?\.ini$/i.test(f.path) ||
    /(^|\/)ai\/fast_lane\.ai$/i.test(f.path) || /(^|\/)data\/surfaces\.ini$/i.test(f.path) || /^ui\/([^/]+\/)?(preview|outline)\.png$/i.test(f.path));
  const models = keep.filter((f) => /\.kn5$/i.test(f.path));
  if (!models.length) throw new Error('no track model found');
  for (const f of models) {
    const d = await f.read();
    const head = new Uint8Array(d instanceof Blob ? await d.slice(0, 6).arrayBuffer() : d.slice(0, 6));
    if (new TextDecoder().decode(head) !== 'sc6969') throw new Error(`${f.path} is encrypted or not a KN5 model`);
  }
  const base = layouts.length === 1 ? layouts[0]!.name : String((await files.json('ui/ui_track.json')).name || prettify(id));
  return Pack.build({ kind: 'track', id, name: base, author, layouts }, await collect(keep));
}

const prettify = (id: string) => id.replace(/^(ks|rt|acu|fn)_/i, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Models and data for one layout, resolved the way AC does it. */
export async function resolveLayout(pack: Pack, layout: string) {
  const text = async (p: string) => { const b = await pack.read(p); return b && decodeText(new Uint8Array(b)); };
  const ini = await text(layout ? `models_${layout}.ini` : 'models.ini');
  const models: { path: string; position: number[]; rotation: number[] }[] = [];
  if (ini) {
    for (const [section, v] of Object.entries(parseIni(ini))) {
      if (/^MODEL_\d+$/.test(section) && v.FILE && pack.has(v.FILE)) models.push({ path: v.FILE, position: vec(v.POSITION), rotation: vec(v.ROTATION) });
    }
  }
  if (!models.length) {
    const all = pack.paths.filter((p) => /\.kn5$/i.test(p));
    const own = all.filter((p) => p.toLowerCase() === `${pack.manifest.id.toLowerCase()}.kn5`);
    for (const path of own.length ? own : all) models.push({ path, position: [0, 0, 0], rotation: [0, 0, 0] });
  }
  const pick = async (rel: string) => (layout && (await pack.read(`${layout}/${rel}`))) || (await pack.read(rel));
  const surfaces = await pick('data/surfaces.ini');
  return { models, ai: await pick('ai/fast_lane.ai'), surfaces: surfaces ? parseIni(decodeText(new Uint8Array(surfaces))) : {} };
}
