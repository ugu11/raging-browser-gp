import * as THREE from 'three';
import { parseAiLine } from './ailine.ts';
import { Collider, type Surface } from './collider.ts';
import { puff } from './foliage.ts';
import { resolveLayout } from './import.ts';
import { parseKn5, type Kn5, type Kn5Mesh, type Kn5Node } from './kn5.ts';
import { buildMaterial, isHiddenMaterial, TextureBank, type GpuSupport, type TextureLimits } from './materials.ts';
import { MeshBatch } from './merge.ts';
import type { Pack } from './pack.ts';
import type { Skylight } from './skylight.ts';
import { Spline } from './spline.ts';
import { num, type Ini } from './text.ts';

export interface Spawn { position: THREE.Vector3; heading: number }
export interface Gate { left: THREE.Vector3; right: THREE.Vector3 }
export interface Track {
  group: THREE.Group;
  collider: Collider;
  spline: Spline | null;
  /** Distance along the spline of the start/finish line. */
  startS: number;
  /** Timing gates, start line first. They count laps when there is no spline, and mark the sectors. */
  gates: Gate[];
  spawns: Spawn[];
  /** How much of the sky reaches the ground. Worked out once the rest is loaded. */
  shade: Skylight | null;
  /** Hides cells outside their LOD range. */
  updateLods(camera: THREE.Vector3): void;
  dispose(): void;
}

/** Layer of what is worth a shadow even far away: trees, buildings and walls, not the ground. */
export const FAR_CASTER = 1;

const CELL = 220;
const PHYSICAL = /^\d+/;

export const breathe = () => new Promise<void>((r) => setTimeout(r));

/** Drag of loose ground that is part of the track: a stage road, not a trap. */
const LOOSE_ROAD = 0.03;

const DEFAULTS: [string, Surface][] = [
  ['KERB', { kind: 'kerb', grip: 0.95, drag: 0 }], ['GRASS', { kind: 'grass', grip: 0.6, drag: 0.25 }],
  ['SAND', { kind: 'sand', grip: 0.55, drag: 0.9 }], ['GRAVEL', { kind: 'sand', grip: 0.55, drag: 0.9 }],
  // Nobody builds traps of these: they are roads, or the earth beside one. Before ROAD, for keys such as DIRTROAD.
  ['DIRT', { kind: 'sand', grip: 0.75, drag: LOOSE_ROAD }], ['MUD', { kind: 'sand', grip: 0.6, drag: LOOSE_ROAD }],
  ['ROAD', { kind: 'road', grip: 1, drag: 0 }], ['PIT', { kind: 'road', grip: 1, drag: 0 }],
];

/** Maps a mesh name such as "01GRASS_east" to a surface, preferring the track's own surfaces.ini. */
export function surfaceTable(ini: Ini) {
  const custom: [string, Surface][] = Object.entries(ini).filter(([s, v]) => /^SURFACE_/.test(s) && v.KEY).map(([, v]) => {
    const key = v.KEY!.toUpperCase(), known = DEFAULTS.find(([k]) => key.includes(k))?.[1];
    const grip = Math.min(1.05, Math.max(0.35, num(v.FRICTION) ?? known?.grip ?? 1)), damping = num(v.DAMPING) ?? 0;
    const kind = known?.kind ?? (damping > 0.03 ? 'sand' : v.IS_VALID_TRACK === '0' && grip < 0.9 ? 'grass' : 'road');
    // The pit lane is no place to be penalised, whatever the mod says.
    const valid = v.IS_PITLANE === '1' ? true : v.IS_VALID_TRACK ? v.IS_VALID_TRACK !== '0' : undefined;
    let drag = Math.min(1, damping * 8);
    if (kind === 'kerb') drag = 0;
    // Many mods leave damping at 0 everywhere. That is right for a stage road, but grass and traps beside a track have to slow cars.
    else if (known && kind !== 'road' && damping <= 0) drag = !valid ? known.drag : v.DAMPING ? 0 : LOOSE_ROAD;
    return [key, { kind, grip, drag, valid }];
  });
  custom.sort((a, b) => b[0].length - a[0].length);
  const surfaces: Surface[] = [{ kind: 'road', grip: 1, drag: 0 }, ...custom.map((c) => c[1]), ...DEFAULTS.map((d) => d[1])];
  const keys = [...custom, ...DEFAULTS].map(([k]) => k);
  return {
    surfaces,
    find(mesh: string) {
      const name = mesh.replace(PHYSICAL, '').toUpperCase();
      let i = keys.findIndex((k) => name.startsWith(k));
      if (i < 0) i = keys.findIndex((k) => name.includes(k));
      return i + 1;
    },
  };
}

interface Batch { batch: MeshBatch; kn5: number; material: number; lodIn: number; lodOut: number; cast: boolean; transparent: boolean }

export async function loadTrack(pack: Pack, layout: string, gpu: GpuSupport, limits: TextureLimits, progress: (msg: string, f: number) => void): Promise<Track> {
  const def = await resolveLayout(pack, layout);
  const table = surfaceTable(def.surfaces);
  const batches = new Map<string, Batch>();
  const solid: { mesh: Kn5Mesh; matrix: THREE.Matrix4; surface: number }[] = [];
  const visibleSolid: typeof solid = [];
  const markers = new Map<string, THREE.Matrix4>();
  /** Materials of what counts as grass when driven on. */
  const driven = new Set<string>();
  const files: Kn5[] = [];

  for (const [fi, model] of def.models.entries()) {
    progress(`Reading ${model.path}`, (fi / def.models.length) * 0.35);
    await breathe();
    const kn5 = parseKn5((await pack.read(model.path))!);
    files.push(kn5);
    const [h = 0, p = 0, r = 0] = model.rotation.map(THREE.MathUtils.degToRad);
    const root = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(p, h, r, 'YXZ')).setPosition(model.position[0] ?? 0, model.position[1] ?? 0, model.position[2] ?? 0);
    const centre = new THREE.Vector3();
    const visit = (node: Kn5Node, parent: THREE.Matrix4, active: boolean) => {
      active &&= node.active;
      const world = node.matrix ? new THREE.Matrix4().fromArray(node.matrix).premultiply(parent) : parent;
      if (/^AC_/i.test(node.name) && !node.mesh) markers.set(node.name.toUpperCase(), world);
      const mesh = node.mesh;
      if (mesh && mesh.indices.length >= 3) {
        if (PHYSICAL.test(node.name)) {
          const surface = table.find(node.name);
          solid.push({ mesh, matrix: world, surface });
          if (table.surfaces[surface]!.kind === 'grass') driven.add(`${fi}|${mesh.material}`);
        }
        const src = kn5.materials[mesh.material];
        if (active && mesh.visible && mesh.renderable && !isHiddenMaterial(src)) {
          if (!src?.alphaTested) visibleSolid.push({ mesh, matrix: world, surface: 0 });
          centre.fromArray(mesh.positions, mesh.indices[0]! * 3).applyMatrix4(world);
          const lodOut = mesh.lodOut > 0 ? mesh.lodOut : Infinity;
          const key = [fi, mesh.material, Math.round(centre.x / CELL), Math.round(centre.z / CELL), mesh.lodIn, lodOut, mesh.castShadows, mesh.transparent].join('|');
          let b = batches.get(key);
          if (!b) batches.set(key, (b = { batch: new MeshBatch(), kn5: fi, material: mesh.material, lodIn: mesh.lodIn, lodOut, cast: mesh.castShadows, transparent: mesh.transparent }));
          b.batch.add(mesh, world);
        }
      }
      for (const c of node.children) visit(c, world, active);
    };
    visit(kn5.root, root, true);
  }

  progress('Building collision', 0.4);
  await breathe();
  const collider = buildCollider(solid.length ? solid : visibleSolid, table.surfaces);

  const group = new THREE.Group();
  const banks = files.map((k) => new TextureBank(async (n) => k.textures.get(n.toLowerCase())?.data, gpu, limits));
  const materials = new Map<string, Promise<THREE.Material>>();
  const cells: { mesh: THREE.Mesh; lodIn: number; lodOut: number }[] = [];
  let done = 0;
  for (const b of batches.values()) {
    const key = `${b.kn5}|${b.material}|${b.transparent}`;
    let mat = materials.get(key);
    if (!mat) materials.set(key, (mat = buildMaterial(files[b.kn5]!, b.material, banks[b.kn5]!, 'track', b.transparent, driven.has(`${b.kn5}|${b.material}`))));
    const mesh = new THREE.Mesh(b.batch.build(), await mat);
    if (mesh.material.userData.leaf) puff(mesh.geometry);
    mesh.castShadow = b.cast && !mesh.material.transparent;
    mesh.receiveShadow = true;
    if (mesh.castShadow && !mesh.material.userData.turf && !mesh.material.userData.paved) mesh.layers.enable(FAR_CASTER);
    mesh.matrixAutoUpdate = false;
    mesh.userData.far = b.lodIn > 0;
    group.add(mesh);
    if (b.lodIn > 0 || b.lodOut < Infinity) cells.push({ mesh, lodIn: b.lodIn, lodOut: b.lodOut });
    if (++done % 40 === 0) { progress('Building scenery', 0.5 + (done / batches.size) * 0.45); await breathe(); }
  }

  let spline: Spline | null = null;
  if (def.ai) {
    try { spline = new Spline(parseAiLine(def.ai)); } catch (e) { console.warn(`Racing line ignored: ${(e as Error).message}`); }
  }
  const gates = readGates(markers);
  let startS = 0;
  if (spline?.closed && gates[0]) {
    const m = gates[0].left.clone().add(gates[0].right).multiplyScalar(0.5);
    const at = spline.locate(m.x, m.y, m.z);
    if (at.distance < 40) startS = at.s;
  }
  const spawns = buildSpawns(markers, spline, startS, collider);
  if (!spline && !gates.length) {
    // Nothing marks a start line, so draw one across the first grid slot.
    const s = spawns[0]!, side = new THREE.Vector3(Math.cos(s.heading), 0, -Math.sin(s.heading)).multiplyScalar(15);
    const ahead = s.position.clone().add(new THREE.Vector3(Math.sin(s.heading), 0, Math.cos(s.heading)).multiplyScalar(8));
    gates.push({ left: ahead.clone().add(side), right: ahead.sub(side) });
  }

  const track: Track = {
    group, collider, spline, startS, gates, spawns, shade: null,
    updateLods(cam) {
      for (const c of cells) {
        const s = c.mesh.geometry.boundingSphere!, d = s.center.distanceTo(cam);
        c.mesh.visible = d - s.radius < c.lodOut && d + s.radius >= c.lodIn;
      }
    },
    dispose() {
      track.shade?.dispose();
      for (const m of group.children as THREE.Mesh[]) m.geometry.dispose();
      for (const m of materials.values()) void m.then((x) => x.dispose());
      for (const b of banks) void b.dispose();
    },
  };
  return track;
}

function buildCollider(parts: { mesh: Kn5Mesh; matrix: THREE.Matrix4; surface: number }[], surfaces: Surface[]) {
  const tris = parts.reduce((s, p) => s + Math.floor(p.mesh.indices.length / 3), 0);
  if (!tris) throw new Error('This track has no geometry to drive on');
  const pos = new Float32Array(tris * 9), surf = new Uint8Array(tris), v = new THREE.Vector3();
  let t = 0;
  for (const { mesh, matrix, surface } of parts) {
    for (let i = 0; i + 2 < mesh.indices.length; i += 3, t++) {
      surf[t] = surface;
      for (let k = 0; k < 3; k++) v.fromArray(mesh.positions, mesh.indices[i + k]! * 3).applyMatrix4(matrix).toArray(pos, t * 9 + k * 3);
    }
  }
  return new Collider(pos, surf, surfaces);
}

function readGates(markers: Map<string, THREE.Matrix4>): Gate[] {
  const gates: Gate[] = [];
  const at = (n: string) => { const m = markers.get(n); return m && new THREE.Vector3().setFromMatrixPosition(m); };
  for (let i = 0; i < 20; i++) {
    const left = at(`AC_TIME_${i}_L`), right = at(`AC_TIME_${i}_R`);
    if (!left || !right) break;
    gates.push({ left, right });
  }
  return gates;
}

export const GRID_SIZE = 16;

function buildSpawns(markers: Map<string, THREE.Matrix4>, spline: Spline | null, startS: number, collider: Collider): Spawn[] {
  const spawns: Spawn[] = [];
  const fromMarkers = (prefix: string) => {
    for (let i = 0; i < 64; i++) {
      const m = markers.get(`${prefix}_${i}`);
      if (!m) break;
      const position = new THREE.Vector3().setFromMatrixPosition(m);
      let heading = Math.atan2(m.elements[8]!, m.elements[10]!);
      if (spline) {
        const line = spline.sample(spline.locate(position.x, position.y, position.z).s).heading;
        if (prefix !== 'AC_PIT' && Math.cos(line - heading) < 0) heading += Math.PI;
      }
      spawns.push({ position, heading });
    }
  };
  fromMarkers('AC_START');
  if (!spawns.length && !spline) { fromMarkers('AC_HOTLAP_START'); fromMarkers('AC_PIT'); }
  // Fill up the grid behind whatever we have.
  if (spline && spawns.length < GRID_SIZE) {
    const last = spawns.at(-1)?.position;
    let s = last ? spline.locate(last.x, last.y, last.z).s - 8 : spline.closed ? startS - 8 : 12 + GRID_SIZE * 8;
    for (let i = spawns.length; i < GRID_SIZE; i++, s -= 8) {
      const p = spline.sample(s), side = i % 2 ? -Math.min(2.5, p.right * 0.6) : Math.min(2.5, p.left * 0.6);
      spawns.push({ position: new THREE.Vector3(p.x + Math.cos(p.heading) * side, p.y, p.z - Math.sin(p.heading) * side), heading: p.heading });
    }
  }
  if (!spawns.length) {
    const box = collider.bvh.getBoundingBox(new THREE.Box3());
    spawns.push({ position: box.getCenter(new THREE.Vector3()).setY(box.max.y), heading: 0 });
  }
  for (let base = spawns.length, i = base; i < GRID_SIZE; i++) {
    const s = spawns[i - base] ?? spawns[0]!, back = 8 * Math.ceil((i + 1 - base) / base) + (base > 1 ? 8 * base / 2 : 0);
    spawns.push({ heading: s.heading, position: s.position.clone().add(new THREE.Vector3(-Math.sin(s.heading) * back, 0, -Math.cos(s.heading) * back)) });
  }
  const hit = { distance: 0, point: new THREE.Vector3(), normal: new THREE.Vector3(), surface: { kind: 'road' as const, grip: 1, drag: 0 } };
  const down = new THREE.Vector3(0, -1, 0);
  for (const s of spawns) {
    s.position.y += 2;
    if (collider.cast(s.position, down, 500, hit)) s.position.copy(hit.point);
  }
  return spawns;
}
