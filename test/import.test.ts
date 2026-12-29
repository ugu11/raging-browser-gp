import { zipSync } from 'fflate';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { parseAiLine, writeAiLine } from '../src/ac/ailine.ts';
import { openArchive } from '../src/ac/archive.ts';
import { decodeBlocks, parseDds } from '../src/ac/dds.ts';
import { findRoots, importMods, resolveLayout } from '../src/ac/import.ts';
import { parseKn5 } from '../src/ac/kn5.ts';
import { writeKn5 } from '../src/ac/kn5-writer.ts';
import { Pack } from '../src/ac/pack.ts';
import { num, parseIni, parseLooseJson } from '../src/ac/text.ts';
import { loadTrack, surfaceTable } from '../src/ac/track.ts';
import { buildBuiltinCar, buildBuiltinTrack } from '../src/builtin.ts';
import { gpu, limits } from './helpers.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const kn5Of = async (p: Pack, path: string) => new Uint8Array((await p.read(path))!);
const zipFile = (files: Record<string, Uint8Array>, name = 'mod.zip') => new File([zipSync(files, { level: 1 }) as Uint8Array<ArrayBuffer>], name);

describe('formats', () => {
  it('round-trips KN5 nodes, materials and meshes', () => {
    const mat = { name: 'm', shader: 'ksPerPixel', blend: 1, alphaTested: true, props: { ksDiffuse: 0.5 }, samplers: { txDiffuse: 'a.dds' } };
    const m = parseKn5(writeKn5([{ name: 'A.dds', data: new Uint8Array([1, 2, 3]) }], [mat], {
      name: 'root', children: [{ name: 'child', matrix: new THREE.Matrix4().makeTranslation(1, 2, 3).elements, children: [
        { name: '1ROAD', positions: [0, 0, 0, 0, 0, 1, 1, 0, 0], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0], uvs: [0, 0, 0, 1, 1, 0], indices: [0, 1, 2], material: 0 }] }],
    }).buffer);
    expect(m.textures.get('a.dds')!.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(m.materials[0]).toEqual(mat);
    const child = m.root.children[0]!;
    expect([...child.matrix!.slice(12, 15)]).toEqual([1, 2, 3]);
    expect([...child.children[0]!.mesh!.positions]).toEqual([0, 0, 0, 0, 0, 1, 1, 0, 0]);
  });
  it('rejects truncated and foreign files instead of reading garbage', async () => {
    const good = await kn5Of(buildBuiltinCar(), 'starter.kn5');
    expect(() => parseKn5(good.slice(0, good.length - 500).buffer)).toThrow();
    expect(() => parseKn5(enc('hello world, not a model').buffer as ArrayBuffer)).toThrow(/KN5/);
  });
  it('reads AI lines with track widths', () => {
    const line = parseAiLine(writeAiLine([0, 1, 2, 3, 4].map((i) => ({ x: i, y: 0, z: i * 2 })), 7).buffer);
    expect(line.z[3]).toBe(6);
    expect(line.left[2]).toBe(7);
  });
  it('decodes DXT1 blocks', () => {
    const d = new Uint8Array(136), v = new DataView(d.buffer);
    d.set(enc('DDS ')); d.set(enc('DXT1'), 84);
    v.setUint32(12, 4, true); v.setUint32(16, 4, true); v.setUint32(80, 4, true);
    v.setUint16(128, 0xf800, true); v.setUint16(130, 0x001f, true); d[132] = 0b01; // first pixel blue, rest red
    const dds = parseDds(d);
    const px = decodeBlocks(dds.mips[0]!, 'bc1');
    expect([...px.slice(0, 8)]).toEqual([0, 0, 255, 255, 255, 0, 0, 255]);
  });
  it('tolerates the broken text files mods ship with', () => {
    expect(parseLooseJson('{"name": "A\nB", "tags": ["x",],}')).toEqual({ name: 'A\nB', tags: ['x'] });
    expect(parseIni('[BASIC]\nTOTALMASS=1200 ; kg\n// note\n[X]\nA=1').BASIC!.TOTALMASS).toBe('1200');
    expect(num('1,250kg')).toBe(1250);
    expect(num('4,2')).toBe(4.2);
    expect(num('--')).toBeUndefined();
  });
  it('maps mesh names to surfaces', () => {
    const t = surfaceTable(parseIni('[SURFACE_0]\nKEY=ROAD-WET\nFRICTION=0.8\n[SURFACE_1]\nKEY=TRAP\nFRICTION=0.7\nDAMPING=0.1\nIS_VALID_TRACK=0'));
    const of = (n: string) => t.surfaces[t.find(n)]!;
    expect(of('1ROAD-WET_01').grip).toBe(0.8);
    expect(of('01GRASS_a').kind).toBe('grass');
    expect(of('12TRAP').kind).toBe('sand');
    expect(of('1WHATEVER').kind).toBe('road');
  });
  it('tells a loose stage road from a trap', () => {
    const of = (ini: string, mesh: string) => { const t = surfaceTable(parseIni(`[SURFACE_0]\n${ini}`)); return t.surfaces[t.find(mesh)]!; };
    expect(of('KEY=GRAVEL\nDAMPING=0.02\nIS_VALID_TRACK=1', '1GRAVEL').drag).toBeCloseTo(0.16);
    expect(of('KEY=SAND\nDAMPING=0.1\nIS_VALID_TRACK=0', '1SAND').drag).toBeCloseTo(0.8);
    expect(of('KEY=GRAVEL\nFRICTION=0.8\nDAMPING=0\nIS_VALID_TRACK=1', '1GRAVEL')).toEqual({ kind: 'sand', grip: 0.8, drag: 0, valid: true });
    const road = of('KEY=GRAVEL\nIS_VALID_TRACK=1', '1GRAVEL');
    expect(road.drag).toBeGreaterThan(0);
    expect(road.drag).toBeLessThan(0.05);
    for (const [ini, mesh, drag] of [['KEY=GRASS\nDAMPING=0\nIS_VALID_TRACK=0', '1GRASS', 0.25], ['KEY=GRAVEL', '1GRAVEL', 0.9], ['KEY=ROAD', '1SAND', 0.9]] as const) {
      expect(of(ini, mesh).drag).toBe(drag);
      expect(of(ini, mesh).grip).toBeLessThan(0.7); // also when the mod forgets the friction
    }
  });
  it('knows dirt and mud by name, with or without surfaces.ini', () => {
    const of = (ini: string, mesh: string) => { const t = surfaceTable(parseIni(ini)); return t.surfaces[t.find(mesh)]!; };
    for (const mesh of ['1DIRT_01', '12dirtroad', '1MUD', '3TERRAIN_DIRT']) {
      expect(of('', mesh).kind, mesh).toBe('sand');
      expect(of('', mesh).grip, mesh).toBeLessThan(0.8);
      expect(of('', mesh).drag, mesh).toBeLessThan(0.05); // to be driven on
    }
    for (const key of ['DIRT', 'DIRTROAD', 'ROAD_DIRT']) expect(of(`[SURFACE_0]\nKEY=${key}\nFRICTION=0.95\nDAMPING=0\nIS_VALID_TRACK=1`, `1${key}`)).toEqual({ kind: 'sand', grip: 0.95, drag: 0, valid: true });
    expect(of('', '1ROAD_main').kind).toBe('road');
    expect(of('', '1GRASS_DIRT').kind).toBe('grass');
  });
});

describe('mod import', () => {
  it('finds cars and tracks however they are nested', () => {
    expect(findRoots(['content/cars/a/a.kn5', 'content/cars/a/ui/ui_car.json', 'x/t/t.kn5', 'x/t/ui/gp/ui_track.json', 'x/t/gp/data/surfaces.ini', 'readme.ini']).sort((a, b) => a.dir.localeCompare(b.dir)))
      .toEqual([{ dir: 'content/cars/a', kind: 'car' }, { dir: 'x/t', kind: 'track' }]);
    expect(findRoots(['t.kn5', 'ui/ui_track.json'])).toEqual([{ dir: '', kind: 'track' }]);
  });
  it('imports a zipped car with its specs and skins, leaving junk out', async () => {
    const kn5 = await kn5Of(buildBuiltinCar(), 'starter.kn5');
    const f = zipFile({
      'content/cars/my_car/my_car.kn5': kn5, 'content/cars/my_car/collider.kn5': kn5, 'content/cars/my_car/my_car_lod_b.kn5': kn5, 'content/cars/my_car/sfx/my_car.bank': new Uint8Array(1000),
      'content/cars/my_car/skins/red/paint.dds': new Uint8Array(200),
      'content/cars/my_car/data/car.ini': enc('[BASIC]\nTOTALMASS=990\nGRAPHICS_OFFSET=0,-0.4,0\n[GRAPHICS]\nDRIVEREYES=0.3,0.6,-0.1'),
      'content/cars/my_car/data/drivetrain.ini': enc('[TRACTION]\nTYPE=FWD\n[GEARS]\nCOUNT=5\nGEAR_1=3.5\nGEAR_2=2.1\nGEAR_3=1.5\nGEAR_4=1.1\nGEAR_5=0.9\nFINAL=4'),
      'content/cars/my_car/data/tyres.ini': enc('[FRONT]\nRADIUS=0.3\nDY_REF=1.3\n[REAR]\nRADIUS=0.31'),
      'content/cars/my_car/data/suspensions.ini': enc('[BASIC]\nCG_LOCATION=0.6\n[FRONT]\nBASEY=-0.2'),
      'content/cars/my_car/ui/ui_car.json': enc('{"name":"My Car","specs":{"bhp":"200bhp","weight":"1100kg","topspeed":"230km/h"},"tags":["race"],"powerCurve":[["0","0"],["3000","100"],["6000","200"],["7200","180"]]}'),
    });
    const r = await importMods(await openArchive(f), f.name, () => {});
    expect(r.problems).toEqual([expect.stringContaining('engine sound could not be used')]);
    const m = r.packs[0]!.manifest;
    expect(m).toMatchObject({ kind: 'car', id: 'my_car', name: 'My Car', skins: ['red'], specs: { mass: 990, drive: 'FWD', gears: 5, maxRpm: 7200, ratios: [14, 8.4, 6, 4.4, 3.6], grip: 1.3, frontWeight: 0.6, cgHeight: 0.5, class: 'gt', powerCurve: [[0, 0], [3000, 0.5], [6000, 1], [7200, 0.9]] } });
    expect(m.specs!.power).toBeCloseTo(149140);
    expect(m.specs!.topSpeed).toBeCloseTo(63.9, 1);
    expect(m.specs!.eye![1]).toBeCloseTo(1);
    expect(r.packs[0]!.paths.sort()).toEqual(['my_car.kn5', 'skins/red/paint.dds']);
  });
  it('reads the tyres a car starts on, front and rear, and how it turns', async () => {
    const kn5 = await kn5Of(buildBuiltinCar(), 'starter.kn5');
    const specs = async (tyres: string, car = '') => {
      const f = zipFile({ 'c/c.kn5': kn5, 'c/data/tyres.ini': enc(tyres), 'c/data/car.ini': enc(car), 'c/ui/ui_car.json': enc('{"name":"c","class":"race","tags":["#GT3"]}') });
      return (await importMods(await openArchive(f), f.name, () => {})).packs[0]!.manifest.specs!;
    };
    const two = '[FRONT]\nDY_REF=1.3\n[REAR]\nDY_REF=1.3\n[FRONT_1]\nDY_REF=1.6\nFRICTION_LIMIT_ANGLE=7.5\n[REAR_1]\nDY_REF=1.68';
    const slicks = await specs(`[COMPOUND_DEFAULT]\nINDEX=1\n${two}`, '[BASIC]\nTOTALMASS=1300\nINERTIA=1.9,1.2,4.4');
    expect(slicks).toMatchObject({ class: 'gt', grip: 1.6, peakSlip: 7.5 });
    expect(slicks.rearGrip).toBeCloseTo(1.05);
    expect(slicks.yawInertia).toBeCloseTo(1.914);
    expect(await specs(two)).toMatchObject({ grip: 1.3, rearGrip: 1 });
    expect(await specs(`[COMPOUND_DEFAULT]\nINDEX=5\n${two}`)).toMatchObject({ grip: 1.3 });
    const odd = await specs('[FRONT]\nDY_REF=1.5\nFRICTION_LIMIT_ANGLE=90\n[REAR]\nDY_REF=0.1', '[BASIC]\nTOTALMASS=1300\nINERTIA=0,0,0');
    expect([odd.peakSlip, odd.rearGrip, odd.yawInertia]).toEqual([undefined, undefined, undefined]);
  });
  it('reads brakes, drive, gearbox and boost, and leaves out what cannot be true', async () => {
    const kn5 = await kn5Of(buildBuiltinCar(), 'starter.kn5');
    const specs = async (o: Record<string, string>) => {
      const f = zipFile({ 'c/c.kn5': kn5, 'c/data/car.ini': enc('[BASIC]\nTOTALMASS=1200'), 'c/ui/ui_car.json': enc('{"name":"c","specs":{"bhp":"300bhp","topspeed":"216km/h"}}'), ...Object.fromEntries(Object.entries(o).map(([k, v]) => [`c/data/${k}.ini`, enc(v)])) });
      return (await importMods(await openArchive(f), f.name, () => {})).packs[0]!.manifest.specs!;
    };
    const good = await specs({
      brakes: '[DATA]\nMAX_TORQUE=2400\nFRONT_SHARE=0.64', drivetrain: '[TRACTION]\nTYPE=AWD\n[DIFFERENTIAL]\nPOWER=0\n[AWD]\nFRONT_SHARE=35\nREAR_DIFF_POWER=0.8\n[GEARBOX]\nCHANGE_UP_TIME=120',
      engine: '[ENGINE_DATA]\nLIMITER=7000\n[COAST_REF]\nRPM=7000\nTORQUE=70\n[TURBO_0]\nMAX_BOOST=1.4\nWASTEGATE=1.1',
    });
    expect(good).toMatchObject({ brakeFront: 0.64, driveFront: 0.35, shift: 0.12, turbo: 1.1, diff: 0.8 });
    expect(good.coast).toBeCloseTo((70 * 7000 * Math.PI) / 30 / 1200 / 60);
    const drifter = await specs({
      car: '[BASIC]\nTOTALMASS=1200\n[CONTROLS]\nSTEER_LOCK=810\nSTEER_RATIO=-15', drivetrain: '[TRACTION]\nTYPE=RWD\n[DIFFERENTIAL]\nPOWER=0.95\nCOAST=0.9',
      suspensions: '[FRONT]\nSTATIC_CAMBER=-5.5\n[REAR]\nSTATIC_CAMBER=-1\nTOE_OUT=-0.0008',
    });
    expect(drifter).toMatchObject({ diff: 0.95, lock: 54, camber: -5.5 });
    expect(drifter.toe).toBeCloseTo(0.31);
    for (const k of ['lock', 'camber', 'toe'] as const) expect(k in good, k).toBe(false);
    const odd = await specs({ brakes: '[DATA]\nFRONT_SHARE=640', drivetrain: '[TRACTION]\nTYPE=RWD\n[AWD]\nFRONT_SHARE=35\n[GEARBOX]\nCHANGE_UP_TIME=0', engine: '[COAST_REF]\nTORQUE=-900\n[TURBO_0]\nMAX_BOOST=x' });
    for (const k of ['brakeFront', 'driveFront', 'shift', 'coast', 'turbo'] as const) expect(k in odd, k).toBe(false);
  });
  it('imports a multi-layout track and loads each layout', async () => {
    const src = buildBuiltinTrack(), kn5 = await kn5Of(src, 'raceway.kn5'), ai = new Uint8Array((await src.read('ai/fast_lane.ai'))!);
    const f = zipFile({
      'tk/a.kn5': kn5, 'tk/models_gp.ini': enc('[MODEL_0]\nFILE=a.kn5\nPOSITION=100,0,0\nROTATION=0,0,0'), 'tk/models_club.ini': enc('[MODEL_0]\nFILE=a.kn5'),
      'tk/gp/ai/fast_lane.ai': ai, 'tk/ui/gp/ui_track.json': enc('{"name":"Grand Prix"}'), 'tk/ui/club/ui_track.json': enc('{"name":"Club"}'),
    });
    const { packs: [pack], problems } = await importMods(await openArchive(f), f.name, () => {});
    expect(problems).toEqual([]);
    expect(pack!.manifest.layouts!.map((l) => l.name).sort()).toEqual(['Club', 'Grand Prix']);
    expect((await resolveLayout(pack!, 'gp')).models[0]!.position[0]).toBe(100);
    expect((await loadTrack(pack!, 'gp', gpu, limits, () => {})).spline).not.toBeNull();
    const club = await loadTrack(pack!, 'club', gpu, limits, () => {});
    expect(club.spline).toBeNull();
    expect(club.gates).toHaveLength(1);
    expect(club.spawns).toHaveLength(16);
  });
  it('classifies a bare kn5 and reopens a saved pack', async () => {
    const f = new File([await kn5Of(buildBuiltinCar(), 'starter.kn5')], 'thing.kn5');
    const { packs } = await importMods(await openArchive(f), f.name, () => {});
    expect(packs[0]!.manifest).toMatchObject({ kind: 'car', id: 'thing' });
    expect((await Pack.open(packs[0]!.blob)).manifest).toEqual(packs[0]!.manifest);
    await expect(Pack.open(packs[0]!.blob.slice(0, -5))).rejects.toThrow(/truncated/);
  });
});
