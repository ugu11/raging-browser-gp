import * as THREE from 'three';
import { classOf } from './class.ts';
import { engineOf, type Engine } from './engine.ts';
import { checkLayers, type Layer } from './bank.ts';
import { BANK, bankClip, mainCarModel, RECORDING } from './import.ts';
import { parseKn5, type Kn5Node } from './kn5.ts';
import { buildMaterial, isHiddenMaterial, TextureBank, type GpuSupport, type TextureLimits } from './materials.ts';
import { MeshBatch } from './merge.ts';
import type { CarSpecs, Pack } from './pack.ts';

export const WHEELS = ['LF', 'RF', 'LR', 'RR'] as const;

export interface CarShape {
  /** Wheel contact points relative to the car origin (ground level, midway between the axles). Order LF RF LR RR, +X left, +Z forward. */
  contacts: THREE.Vector3[];
  radius: [front: number, rear: number];
  wheelbase: number;
  halfWidth: number;
  front: number;
  rear: number;
  height: number;
}
export interface CarInstance {
  root: THREE.Group;
  /** Rolls and pitches on the suspension; wheels do not. */
  body: THREE.Group;
  /** steer pivots, each with the spinning part as first child */
  wheels: THREE.Group[];
  eye: THREE.Vector3;
}
export interface CarModel {
  shape: CarShape; specs: CarSpecs; engine: Engine;
  /** Engine sound files the mod brought along. */
  recordings: { rpm: number; data: ArrayBuffer }[];
  bank?: { layers: (Layer & { clip: number })[]; clips: ArrayBuffer[] };
  instance(): CarInstance; dispose(): void;
}

const HIDDEN = /^(RIM_BLUR|COCKPIT_LR|STEER_LR|DAMAGE_GLASS|CINTURE_ON|SEATBELT_ON|AC_|COLLIDER)/i;

interface Part { geometry: THREE.BufferGeometry; material: THREE.Material }

export const DEFAULT_SPECS: CarSpecs = { mass: 1200, power: 300e3, topSpeed: 75, drive: 'RWD', gears: 6, maxRpm: 7500 };

export async function loadCar(pack: Pack, skin: string | undefined, gpu: GpuSupport, limits: TextureLimits, tuned?: CarSpecs): Promise<CarModel> {
  const path = mainCarModel(pack.manifest.files.map(([p, size]) => ({ path: p, size })), pack.manifest.id)?.path;
  if (!path) throw new Error('Car pack has no model');
  const kn5 = parseKn5((await pack.read(path))!);
  const bank = new TextureBank(async (name) => {
    const own = skin ? await pack.read(`skins/${skin}/${name}`) : undefined;
    return own ? new Uint8Array(own) : kn5.textures.get(name.toLowerCase())?.data;
  }, gpu, limits);

  // Sort meshes into the body and four wheels, all baked in car space.
  const wheelAt: (THREE.Vector3 | null)[] = [null, null, null, null];
  const buckets = Array.from({ length: 5 }, () => new Map<string, { batch: MeshBatch; material: number; transparent: boolean }>());
  let hasHighCockpit = false;
  const scan = (n: Kn5Node) => { if (/^COCKPIT_HR/i.test(n.name)) hasHighCockpit = true; n.children.forEach(scan); };
  scan(kn5.root);
  const visit = (node: Kn5Node, parent: THREE.Matrix4, bucket: number) => {
    if (!node.active || (HIDDEN.test(node.name) && (hasHighCockpit || !/^(COCKPIT|STEER)/i.test(node.name)))) return;
    let world = node.matrix ? new THREE.Matrix4().fromArray(node.matrix).premultiply(parent) : parent;
    const w = /^WHEEL_([LR][FR])$/i.exec(node.name);
    if (w && node !== kn5.root) {
      const i = WHEELS.indexOf(w[1]!.toUpperCase() as never);
      const at = new THREE.Vector3().setFromMatrixPosition(world);
      wheelAt[i] = at;
      world = new THREE.Matrix4().makeTranslation(-at.x, -at.y, -at.z).multiply(world);
      bucket = i + 1;
    }
    const m = node.mesh;
    if (m?.visible && m.renderable && m.indices.length >= 3 && m.lodIn <= 0 && !isHiddenMaterial(kn5.materials[m.material])) {
      const key = `${m.material}|${m.transparent}`;
      let b = buckets[bucket]!.get(key);
      if (!b) buckets[bucket]!.set(key, (b = { batch: new MeshBatch(), material: m.material, transparent: m.transparent }));
      b.batch.add(m, world);
    }
    for (const c of node.children) visit(c, world, bucket);
  };
  visit(kn5.root, new THREE.Matrix4(), 0);

  const materials = new Map<string, Promise<THREE.Material>>();
  const parts: Part[][] = [];
  for (const bucket of buckets) {
    parts.push(await Promise.all([...bucket].map(async ([key, b]) => {
      let mat = materials.get(key);
      if (!mat) materials.set(key, (mat = buildMaterial(kn5, b.material, bank, 'car', b.transparent)));
      return { geometry: b.batch.build(), material: await mat };
    })));
  }

  const boxOf = (list: Part[]) => list.reduce((box, p) => { p.geometry.computeBoundingBox(); return box.union(p.geometry.boundingBox!); }, new THREE.Box3());
  const body = boxOf(parts[0]!.length ? parts[0]! : parts.flat());
  const size = body.getSize(new THREE.Vector3());
  // Cars without named wheel nodes still drive; assume wheels near the corners.
  const guess = (i: number) => new THREE.Vector3((i % 2 ? -1 : 1) * size.x * 0.42, body.min.y + 0.33, i < 2 ? body.max.z - size.z * 0.2 : body.min.z + size.z * 0.2);
  const wheels = wheelAt.map((w, i) => w ?? guess(i));
  const { id, name } = pack.manifest, given = tuned ?? pack.manifest.specs ?? DEFAULT_SPECS;
  // Cars imported before there were classes have none, and their name says more than their figures.
  const specs = { ...given, class: classOf(given, { id, name }) };
  const radius = [0, 1].map((axle) => {
    if (specs.wheelRadius) return specs.wheelRadius[axle]!;
    const box = boxOf([...parts[1 + axle * 2]!, ...parts[2 + axle * 2]!]);
    const r = box.isEmpty() ? 0.33 : (box.max.y - box.min.y) / 2;
    return THREE.MathUtils.clamp(r, 0.15, 0.7);
  }) as [number, number];
  const ground = wheels.reduce((s, w, i) => s + w.y - radius[i < 2 ? 0 : 1], 0) / 4;
  const midZ = (wheels[0]!.z + wheels[1]!.z + wheels[2]!.z + wheels[3]!.z) / 4;
  const wheelbase = THREE.MathUtils.clamp(Math.abs(wheels[0]!.z - wheels[2]!.z), 1.2, 5);
  const origin = new THREE.Vector3(0, ground, midZ);
  const shape: CarShape = {
    contacts: wheels.map((w) => new THREE.Vector3(w.x, 0, w.z - midZ)), radius, wheelbase,
    halfWidth: THREE.MathUtils.clamp(size.x / 2, 0.5, 1.3), front: body.max.z - midZ, rear: body.min.z - midZ, height: body.max.y - ground,
  };

  const recordings = await Promise.all(pack.paths.filter((p) => RECORDING.test(p)).slice(0, 8).map(async (p) => ({ rpm: Number(RECORDING.exec(p)![1] ?? 0), data: (await pack.read(p))! })));
  const clips: ArrayBuffer[] = [], plan = await pack.read(BANK);
  if (plan) for (let i = 0, d; i < 64 && (d = await pack.read(bankClip(i))); i++) clips.push(d);
  const layers = plan ? checkLayers(plan, clips.length) : [];

  return {
    shape, specs, engine: engineOf(pack.manifest.id, pack.manifest.name, specs), recordings, ...(layers.length && { bank: { layers, clips } }),
    instance() {
      const root = new THREE.Group(), bodyGroup = new THREE.Group(), inner = new THREE.Group();
      const meshes = (list: Part[], to: THREE.Object3D) => {
        for (const p of list) {
          const m = new THREE.Mesh(p.geometry, p.material);
          m.castShadow = !p.material.transparent;
          to.add(m);
        }
      };
      inner.position.copy(origin).negate();
      meshes(parts[0]!, inner);
      bodyGroup.add(inner);
      root.add(bodyGroup);
      const pivots = wheels.map((w, i) => {
        const steer = new THREE.Group(), spin = new THREE.Group();
        steer.position.copy(w).sub(origin);
        meshes(parts[i + 1]!, spin);
        steer.add(spin);
        root.add(steer);
        return steer;
      });
      const eye = specs.eye ? new THREE.Vector3(...specs.eye).sub(origin) : new THREE.Vector3(shape.halfWidth * 0.35, shape.height * 0.82, -shape.wheelbase * 0.08);
      return { root, body: bodyGroup, wheels: pivots, eye };
    },
    dispose() {
      for (const p of parts.flat()) p.geometry.dispose();
      for (const m of materials.values()) void m.then((x) => x.dispose());
      void bank.dispose();
    },
  };
}
