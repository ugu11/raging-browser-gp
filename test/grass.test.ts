import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { writeKn5, type MeshInput } from '../src/ac/kn5-writer.ts';
import { Pack } from '../src/ac/pack.ts';
import { loadTrack, type Track } from '../src/ac/track.ts';
import { buildBuiltinTrack } from '../src/builtin.ts';
import { CELL, emptyGround, goneAt, Grass, GRASS, kept, Lawn, type Spot } from '../src/game/grass.ts';
import { dds, gpu, limits } from './helpers.ts';

const spot = (): Spot => ({ point: new THREE.Vector3(), normal: new THREE.Vector3(), colour: new THREE.Color() });
const still = new THREE.Quaternion();
/** A flat piece from x0, z0 to x1, z1, with its far edge raised by `rise`. */
const flat = (name: string, material: number, [x0, z0, x1, z1]: number[], y: number, rise = 0): MeshInput => ({
  name, material, positions: [x1!, y, z0!, x0!, y, z0!, x0!, y + rise, z1!, x1!, y + rise, z1!], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3],
});
const build = (children: MeshInput[], shading: 0 | 1 | 2 = 1) => {
  const names = ['grass', 'asphalt', 'kerb', 'mat_7'], kn5 = writeKn5([{ name: 'g.dds', data: dds(16, () => [92, 118, 58, 255]) }],
    names.map((name) => ({ name, shader: 'ksPerPixel', blend: 0, alphaTested: false, props: { ksAmbient: 0.4, ksDiffuse: 0.4 }, samplers: { txDiffuse: 'g.dds' } })), { name: 'r', children });
  return loadTrack(Pack.build({ kind: 'track', id: 't', name: 't' }, [{ path: 't.kn5', data: kn5 }]), '', gpu, { ...limits, shading }, () => {});
};
const grows = (t: Track, x: number, z: number, out = spot()) => { const l = new Lawn(t), g = emptyGround(); l.gather(Math.floor(x / CELL) * CELL, Math.floor(z / CELL) * CELL, CELL, t.collider, g); return l.sow(x, z, g, out) ? out : null; };

describe('where blades grow', () => {
  it('is on grass, not on or under roads and kerbs, nor in walls or below roofs a car could not pass', async () => {
    const t = await build([flat('1GRASS', 0, [-50, -50, 50, 50], 0), flat('1ROAD', 1, [-5, -50, 5, 50], 0.02), flat('1KERB', 2, [5, -50, 6, 50], 0.03), flat('1WALL', 1, [20, -50, 21, 50], 1), flat('1ROOF', 1, [30, -50, 40, 50], 6)]);
    for (const [x, on] of [[0, false], [5.5, false], [6.1, false], [6.4, true], [12, true], [20.5, false], [35, true], [60, false]] as const) expect(!!grows(t, x, 3), `x ${x}`).toBe(on);
    const s = grows(t, 12.5, 3.5)!;
    expect(s.point.toArray()).toEqual([12.5, 0, 3.5]);
    expect(s.normal.y).toBeCloseTo(1);
    expect(s.colour.g).toBeGreaterThan(s.colour.r);
  });
  it('is on what can be seen: grass without collision, and beside a collision mesh that is a little off', async () => {
    expect(grows(await build([flat('verge', 0, [-20, -20, 20, 20], 0.3), flat('1ROAD', 1, [30, 0, 40, 9], 0)]), 3, 3)!.point.y).toBeCloseTo(0.3);
    expect(grows(await build([flat('verge', 0, [-20, -20, 20, 20], 0), flat('1GRASS', 3, [-20, -20, 20, 20], 0.1)]), 3, 3)).not.toBeNull();
    // An oddly named material counts because driving on it does.
    expect(grows(await build([flat('1GRASS_a', 3, [-20, -20, 20, 20], 0)]), 3, 3)).not.toBeNull();
    expect(grows(await build([flat('1ROAD_a', 3, [-20, -20, 20, 20], 0)]), 3, 3)).toBeNull();
  });
  it('is not on steep ground, and leans with a slope', async () => {
    const hill = await build([flat('1GRASS', 0, [-50, -50, 50, 50], 0, 40)]), s = grows(hill, 3, 3)!;
    expect(s.normal.z).toBeCloseTo(-0.371, 2);
    expect(s.point.y).toBeCloseTo(21.2, 1);
    expect(grows(await build([flat('1GRASS', 0, [-50, -50, 50, 50], 0, 120)]), 3, 3)).toBeNull();
  });
  it('is nowhere on Low', async () => {
    expect(GRASS.low).toBeNull();
    expect(new Lawn(await build([flat('1GRASS', 0, [-50, -50, 50, 50], 0)], 0)).empty).toBe(true);
  });
});

describe('blades around the camera', () => {
  let track: Track, lawn: Lawn;
  const small = { ...GRASS.medium!, dense: 6 }, eye = new THREE.Vector3(), start = () => track.spawns[0]!.position;
  beforeAll(async () => { track = await loadTrack(buildBuiltinTrack(), '', gpu, { ...limits, shading: 1 }, () => {}); lawn = new Lawn(track); });
  const settle = (g: Grass, at: THREE.Vector3) => { for (let i = 0; i < 400 && !(g.settled && i > 200); i++) g.update(eye.copy(at).setY(at.y + 1.5), at, still, 1 / 60, false); };
  const tufts = (g: Grass) => g.cells.flatMap((c) => Array.from({ length: c.placed }, (_, i) => [c.cx * CELL + c.at.getX(i), c.mesh.position.y + c.at.getY(i), c.cz * CELL + c.at.getZ(i), c.at.getW(i)]));

  it('never stand on the road', () => {
    const g = new Grass(lawn, track, small);
    settle(g, start());
    const all = tufts(g);
    expect(all.length).toBeGreaterThan(1000);
    for (const [x, y, z] of all) { const at = track.spline!.locate(x!, y!, z!); expect(at.distance).toBeGreaterThan(6.4); }
  });
  it('thin out with distance and end where they are said to', () => {
    expect([kept(0, 50), kept(50, 50), kept(80, 50)]).toEqual([1, 0, 0]);
    for (const d of [5, 20, 45]) expect(goneAt(kept(d, 50), 50, 1)).toBeCloseTo(d); // the two agree, so nothing drawn is cut off
    expect(goneAt(0.6, 50, 0.5)).toBe(0);
    const g = new Grass(lawn, track, small);
    settle(g, start());
    for (const c of g.cells) if (c.distance >= small.reach) expect(c.mesh.visible).toBe(false);
    expect(g.count).toBeLessThan(small.dense * Math.PI * small.reach ** 2 * 0.25);
  });
  it('come back the same after driving away', () => {
    const g = new Grass(lawn, track, small), rounded = () => tufts(g).filter((t) => t[3]! < 0.01).map((t) => t.map((v) => v.toFixed(2)).join()).sort();
    settle(g, start());
    const first = rounded();
    settle(g, track.spawns[0]!.position.clone().add(new THREE.Vector3(200, 0, 200)));
    expect(rounded()).not.toEqual(first);
    settle(g, start());
    expect(rounded()).toEqual(first);
  });
  it('keep to their budget and their buffers at 300 km/h, thinner rather than late', () => {
    const g = new Grass(lawn, track, small), buffers = g.cells.map((c) => c.at.array), line = track.spline!, p = new THREE.Vector3();
    settle(g, start());
    let most = 0;
    for (let s = 0; s < 900; s += 83 / 60) {
      const q = line.sample(track.startS + s), before = g.cells.map((c) => `${c.cx},${c.cz},${c.tried}`);
      g.update(eye.set(q.x, q.y + 1.5, q.z), p.set(q.x, q.y, q.z), still, 1 / 60, false);
      const tried = g.cells.reduce((n, c, i) => { const [x, z, t] = before[i]!.split(',').map(Number); return n + (c.ground.grass.length ? c.tried - (c.cx === x && c.cz === z ? t! : 0) : 0); }, 0);
      most = Math.max(most, tried);
    }
    expect(most).toBeLessThanOrEqual(Math.ceil(small.pace / 60) + 1);
    expect(g.cells.every((c, i) => c.at.array === buffers[i])).toBe(true);
    expect(g.count).toBeGreaterThan(300);
  });
  it('thin and vanish when the frame rate asks for it, and leave nothing in the scene', () => {
    const g = new Grass(lawn, track, small), scene = new THREE.Scene().add(g.group);
    settle(g, start());
    const full = g.count;
    g.share = 0.5; settle(g, start());
    expect(g.count).toBeLessThan(full * 0.65);
    expect(g.count).toBeGreaterThan(full * 0.35);
    g.share = 0; settle(g, start());
    expect(g.count).toBe(0);
    g.dispose();
    expect(scene.children).toHaveLength(0);
  });
});
