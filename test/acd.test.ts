import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { acdKey, readAcd } from '../src/ac/acd.ts';
import { openArchive } from '../src/ac/archive.ts';
import { importMods } from '../src/ac/import.ts';
import { buildBuiltinCar } from '../src/builtin.ts';

const enc = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>, dec = (b?: Uint8Array) => new TextDecoder().decode(b);
/** Packs files the way the game does, for a folder of this name. */
function pack(folder: string, files: Record<string, string>, header = true) {
  const key = acdKey(folder), out: number[] = [], int = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); out.push(...b); };
  if (header) { int(-1111); int(0); }
  for (const [name, text] of Object.entries(files)) {
    int(name.length); out.push(...enc(name));
    const data = enc(text);
    int(data.length);
    data.forEach((b, i) => out.push((b + key.charCodeAt(i % key.length)) & 255, 0, 0, 0));
  }
  return new Uint8Array(out);
}
const DATA = {
  'aero.ini': '[WING_0]', 'car.ini': '[HEADER]\r\nVERSION=1\r\n[BASIC]\r\nTOTALMASS=1234\r\n[CONTROLS]\r\nSTEER_LOCK=750\r\nSTEER_RATIO=15',
  'drivetrain.ini': '[TRACTION]\nTYPE=RWD\n[DIFFERENTIAL]\nPOWER=0.9', 'suspensions.ini': '[FRONT]\nSTATIC_CAMBER=-4',
};

describe('packed data files', () => {
  it.each([
    ['test', '192-45-0-55-66-241-55-117'], ['t', '116-0-0-131-66-101-171-171'], ['klmno', '33-150-122-205-66-141-64-112'], ['zz1x', '157-46-0-96-66-235-49-121'],
    ['bmw_m3_e30', '108-96-216-121-166-192-73-49'], ['abarth500', '7-248-6-221-246-250-21-49'], ['ks_audi_sport_quattro', '230-190-101-8-154-33-64-112'],
    ['KS_Porsche_911_GT3_R_2016', '145-191-144-93-26-0-15-55'], ['acm_tutorial_basic', '101-99-107-127-42-28-74-100'], ['testing', '254-7-113-249-206-21-55-104'], ['pqrstu', '175-71-117-68-22-131-59-118'], ['vwxyz', '88-191-111-161-66-119-53-123'],
    ['a1b2c3d4e5', '238-123-22-246-174-219-74-54'], ['shelby_cobra_427sc', '191-230-129-55-250-90-6-100'],
  ])('makes the key AC makes for %s', (folder, key) => { expect(acdKey(folder)).toBe(key); });

  it.each([true, false])('reads the files asked for, with a header or without (%s)', (header) => {
    const got = readAcd(pack('some_car', DATA, header), ['renamed', 'Some_Car'], (n) => n !== 'aero.ini')!;
    expect([...got.keys()]).toEqual(['car.ini', 'drivetrain.ini', 'suspensions.ini']);
    expect(dec(got.get('car.ini'))).toBe(DATA['car.ini']);
  });
  it('stays out of files it has no key for, and survives broken ones', () => {
    const file = pack('some_car', DATA), all = () => true;
    expect(readAcd(file, ['other_car'], all)).toBeNull();
    for (const n of [0, 3, 7, 8, 12, 30, 200, file.length - 1]) expect(readAcd(file.slice(0, n), ['some_car'], all), `${n} bytes`).toBeNull();
    expect(readAcd(new Uint8Array(400).fill(255), ['some_car'], all)).toBeNull();
    expect(readAcd(new Uint8Array(400), ['some_car'], all)).toBeNull();
  });

  const load = async (folder: string, files: Record<string, Uint8Array>) => {
    const model = new Uint8Array(await buildBuiltinCar().file('starter.kn5')!.arrayBuffer());
    const f = new File([zipSync({ [`${folder}/some_car.kn5`]: model, [`${folder}/ui/ui_car.json`]: enc('{"name":"Some car","specs":{"bhp":"300bhp"}}'), ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`${folder}/${k}`, v])) }, { level: 1 }) as Uint8Array<ArrayBuffer>], 'mod.zip');
    const { packs, problems } = await importMods(await openArchive(f), f.name, () => {});
    return { pack: packs[0]!, specs: packs[0]!.manifest.specs!, problems };
  };
  it('gives an imported car its own figures, also from a renamed folder, and keeps nothing else', async () => {
    for (const folder of ['some_car', 'my_favourite']) {
      const { pack: p, specs, problems } = await load(folder, { 'data.acd': pack('some_car', DATA) });
      expect(specs).toMatchObject({ mass: 1234, drive: 'RWD', diff: 0.9, lock: 50, camber: -4 });
      expect(problems).toEqual([]);
      expect(JSON.stringify(p.manifest)).not.toMatch(/acd|\.ini/);
    }
  });
  it('prefers an open data folder, and says so when a file is locked', async () => {
    const both = await load('some_car', { 'data.acd': pack('some_car', DATA), 'data/car.ini': enc('[BASIC]\nTOTALMASS=999') });
    expect(both.specs.mass).toBe(999);
    expect(both.specs.diff).toBeUndefined();
    const locked = await load('some_car', { 'data.acd': pack('who_knows', DATA) });
    expect(locked.specs.mass).toBe(1300);
    expect(locked.problems[0]).toMatch(/locked/);
  });
});
