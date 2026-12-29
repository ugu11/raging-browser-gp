import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Mode } from '../../shared/protocol.ts';
import { conditionsOf, type Conditions } from '../game/conditions.ts';

/** Where the menu shows the car. All of it is made here, in metres, around a car that stands at the origin and faces +z. */
export type Place = 'pits' | 'service' | 'meet';
export const placeOf = (m: Mode): Place => (m === 'rally' ? 'service' : m === 'drift' ? 'meet' : 'pits');
export interface Scene {
  group: THREE.Group;
  conditions: Conditions;
  /** What the paint reflects besides the sky. */
  lamps: THREE.Group;
  /** Where the camera stands around the car, in radians from its nose, and how far it wanders to either side. */
  angle: number; swing: number;
}

type At = [x: number, y: number, z: number];
interface Turn { rx?: number; ry?: number; rz?: number }
const FONT = '700 40px "Saira Condensed"', FLAG = 0xffce1f, INK = 0x14181b;

/** Repeatable, so that the place looks the same every time. */
function dice(seed: number) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }

/** Collects shapes of plain colour and turns them into one mesh each for what is lit, what is lit and seen from both sides, what shines, what glows and what glows far away. */
class Kit {
  private parts: Record<'matt' | 'cloth' | 'glow' | 'far' | 'paint', THREE.BufferGeometry[]> = { matt: [], cloth: [], glow: [], far: [], paint: [] };
  readonly group = new THREE.Group();
  add(g: THREE.BufferGeometry, colour: number, [x, y, z]: At = [0, 0, 0], { rx = 0, ry = 0, rz = 0 }: Turn = {}, kind: keyof Kit['parts'] = 'matt') {
    const flat = g.index ? g.toNonIndexed() : g, c = new THREE.Color(colour), n = flat.getAttribute('position').count;
    flat.deleteAttribute('uv');
    flat.setAttribute('color', new THREE.BufferAttribute(Float32Array.from({ length: n * 3 }, (_, i) => c.toArray()[i % 3]!), 3));
    flat.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)), new THREE.Vector3(1, 1, 1)));
    this.parts[kind].push(flat);
  }
  /** Stands on `y`. */
  box(w: number, h: number, d: number, [x, y, z]: At, colour: number, turn?: Turn, kind?: keyof Kit['parts']) { this.add(new THREE.BoxGeometry(w, h, d), colour, [x, y + h / 2, z], turn, kind); }
  glow(w: number, h: number, d: number, at: At, colour: number, turn?: Turn, kind: 'glow' | 'far' = 'glow') { this.box(w, h, d, at, colour, turn, kind); }
  tube(top: number, foot: number, h: number, [x, y, z]: At, colour: number, turn?: Turn, sides = 14) { this.add(new THREE.CylinderGeometry(top, foot, h, sides), colour, [x, y + h / 2, z], turn); }
  /** A thin pole between two points. */
  pole(a: At, b: At, r: number, colour: number) {
    const from = new THREE.Vector3(...a), way = new THREE.Vector3(...b).sub(from), g = new THREE.CylinderGeometry(r, r, way.length(), 8);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), way.clone().normalize()));
    this.add(g, colour, from.addScaledVector(way, 0.5).toArray());
  }
  /** Lying on its side, one on the other. */
  tyres(x: number, z: number, count: number, band: number, y = 0) {
    for (let i = 0; i < count; i++) {
      const at = y + i * 0.29;
      this.tube(0.33, 0.33, 0.24, [x, at + 0.02, z], 0x1b1c1e, {}, 20);
      this.tube(0.3, 0.3, 0.28, [x, at, z], 0x232426, {}, 20);
      this.tube(0.235, 0.235, 0.283, [x, at, z], band, {}, 20);
      this.tube(0.215, 0.215, 0.286, [x, at, z], 0x55595c, {}, 16);
    }
  }
  cone(x: number, z: number) { this.box(0.34, 0.03, 0.34, [x, 0, z], 0x202223); this.tube(0.03, 0.13, 0.46, [x, 0.03, z], 0xe8521c); this.tube(0.068, 0.092, 0.11, [x, 0.22, z], 0xf2f2ee); }
  /** A flat picture. */
  picture(w: number, h: number, at: At, turn: Turn, draw: (g: CanvasRenderingContext2D, w: number, h: number) => void, { glow = false, clear = false, text = false, detail = 128, max = 1024 } = {}) {
    const c = document.createElement('canvas'), k = Math.min(detail, max / Math.max(w, h));
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const g = c.getContext('2d')!;
    g.scale(c.width / w, c.height / h);
    draw(g, w, h);
    const map = new THREE.CanvasTexture(c);
    if (text) void document.fonts.load(FONT).then(() => { draw(g, w, h); map.needsUpdate = true; }, () => {});
    map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 8;
    const look = { map, transparent: clear, depthWrite: !clear, ...(clear && { polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }) };
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), glow ? new THREE.MeshBasicMaterial({ ...look, fog: false }) : new THREE.MeshLambertMaterial(look));
    m.position.set(...at); m.rotation.set(turn.rx ?? 0, turn.ry ?? 0, turn.rz ?? 0, 'YXZ');
    m.receiveShadow = !glow;
    this.group.add(m);
    return m;
  }
  done() {
    const make = (kind: keyof Kit['parts'], material: THREE.Material) => {
      if (!this.parts[kind].length) return undefined;
      const m = new THREE.Mesh(mergeGeometries(this.parts[kind])!, material);
      m.castShadow = m.receiveShadow = kind !== 'glow' && kind !== 'far';
      this.group.add(m);
      return m;
    };
    const bright = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
    make('matt', new THREE.MeshLambertMaterial({ vertexColors: true }));
    make('cloth', new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
    make('paint', new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.28, metalness: 0.25 }));
    make('far', bright);
    return { glow: make('glow', bright) };
  }
}

/** Blotches and grit, so that a floor is not one flat colour. */
function grime(g: CanvasRenderingContext2D, w: number, h: number, seed: number, strength = 1, tones: [string, string] = ['0,0,0', '255,255,255']) {
  const r = dice(seed);
  for (let i = 0; i < 90; i++) {
    const x = r() * w, y = r() * h, size = 0.4 + r() * 2.6, a = (0.015 + r() * 0.04) * strength, blot = g.createRadialGradient(x, y, 0, x, y, size), tone = tones[r() < 0.6 ? 0 : 1];
    blot.addColorStop(0, `rgba(${tone},${a})`); blot.addColorStop(1, `rgba(${tone},0)`);
    g.fillStyle = blot;
    g.fillRect(x - size, y - size, size * 2, size * 2);
  }
  for (let i = 0; i < 9000; i++) { g.fillStyle = `rgba(${tones[r() < 0.5 ? 0 : 1]},${0.12 * strength * r()})`; const s = 0.012 + r() * 0.03; g.fillRect(r() * w, r() * h, s, s); }
}
const pool = (g: CanvasRenderingContext2D, x: number, y: number, r: number, inner: string, outer: string) => { const p = g.createRadialGradient(x, y, 0, x, y, r); p.addColorStop(0, inner); p.addColorStop(1, outer); g.fillStyle = p; g.fillRect(x - r, y - r, r * 2, r * 2); };
const FLAT: Turn = { rx: -Math.PI / 2 };
const words = (g: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, colour: string, align: CanvasTextAlign = 'center') => {
  // Letters are drawn in centimetres, because browsers do not draw text less than a unit high.
  g.save(); g.scale(0.01, 0.01); g.font = `700 ${size * 100}px "Saira Condensed", "Arial Narrow", sans-serif`; g.textAlign = align; g.textBaseline = 'middle'; g.fillStyle = colour; g.fillText(text, x * 100, y * 100); g.restore();
};
/** Something bright or dark for the paint to reflect. */
function panel(to: THREE.Group, w: number, h: number, at: At, colour: number, power = 1) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(colour).multiplyScalar(power), side: THREE.DoubleSide }));
  m.position.set(...at); m.lookAt(0, 0, 0);
  to.add(m);
}

// Pits --------------------------------------------------------------------------------------------
function pits(): Scene {
  const k = new Kit(), BAY = 6.6, DOOR = -2.9, BACK = -10, OPEN = 3.3, r = dice(11);
  k.picture(56, 26, [0, 0, 5], FLAT, (g, w, h) => {
    // The picture's lower edge is nearest to the pit lane.
    const z = (v: number) => v + 8, x = (v: number) => v + w / 2;
    g.fillStyle = '#a5a6a2'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#5d6164'; g.fillRect(0, z(4.4), w, h);
    grime(g, w, h, 5, 1.2);
    g.strokeStyle = 'rgba(60,62,62,.5)'; g.lineWidth = 0.03;
    for (let i = -28; i < 28; i += 3.3) { g.beginPath(); g.moveTo(x(i), 0); g.lineTo(x(i), z(4.4)); g.stroke(); }
    g.fillStyle = '#e9e9e4'; g.fillRect(0, z(4.3), w, 0.16);
    for (let b = -4; b <= 4; b++) {
      // Where a car stops: the box, a mark for each front wheel and one for the nose.
      const c = x(b * BAY);
      g.strokeStyle = b ? '#dcdcd6' : '#ffce1f'; g.lineWidth = 0.1;
      g.strokeRect(c - 1.45, z(-2.8), 2.9, 5.9);
      g.fillStyle = g.strokeStyle; g.fillRect(c - 0.9, z(2.72), 1.8, 0.1);
    }
    const rr = dice(3);
    g.lineCap = 'round';
    for (let i = 0; i < 16; i++) { // where cars have left in a hurry
      const c = x(Math.round(rr() * 8 - 4) * BAY) + rr() * 0.3;
      g.strokeStyle = `rgba(20,20,22,${0.1 + rr() * 0.16})`; g.lineWidth = 0.24;
      for (const s of [-0.78, 0.78]) { g.beginPath(); g.moveTo(c + s, z(-1.4 + rr())); g.bezierCurveTo(c + s, z(3), c + s + 1, z(5), c + s + 6 + rr() * 4, z(6.5)); g.stroke(); }
    }
  }, { max: 2048 });
  // Garage floors are painted and take the light of the lamps above.
  k.picture(BAY * 8, 7.2, [0, 0.012, -6.4], FLAT, (g, w, h) => {
    g.fillStyle = '#7c8284'; g.fillRect(0, 0, w, h);
    grime(g, w, h, 9, 0.8);
    for (let b = 0; b < 8; b++) pool(g, (b + 0.5) * BAY - BAY / 2, 3.4, 3, 'rgba(255,255,255,.3)', 'rgba(255,255,255,0)');
    const dim = g.createLinearGradient(0, 0, 0, h); dim.addColorStop(0, 'rgba(0,0,0,.45)'); dim.addColorStop(1, 'rgba(0,0,0,.05)');
    g.fillStyle = dim; g.fillRect(0, 0, w, h);
  });
  const teams = [0x24507e, 0x2f6b4f, 0x8f2a22, 0x37474f, INK, 0x7a3f12, 0x2a4d8f, 0x5b2c55];
  for (let b = -4; b <= 3; b++) {
    const c = b * BAY, own = b === 0, team = own ? 0x23282c : teams[b + 4]!;
    const shut = b === -3 || b === 2;
    k.box(0.55, 4.4, 0.6, [c - BAY / 2, 0, DOOR], 0xd9dad6);
    k.box(0.57, 1, 0.62, [c - BAY / 2, 0, DOOR], own || b === 1 ? FLAG : team);
    k.box(0.16, OPEN, 7, [c - BAY / 2, 0, -6.5], 0x4a5054);
    k.picture(1.1, 0.72, [c, 3.86, DOOR + 0.32], {}, (g, w, h) => { g.fillStyle = own ? '#ffce1f' : '#14181b'; g.fillRect(0, 0, w, h); words(g, String(b + 5).padStart(2, '0'), w / 2, h / 2 + 0.03, 0.62, own ? '#14181b' : '#fff'); }, { text: true });
    if (shut) { // rolled down
      for (let y = 0; y < OPEN; y += 0.15) k.box(BAY - 0.5, 0.135, 0.06, [c, y, DOOR - 0.05], Math.round(y / 0.15) % 2 ? 0xa3a8a9 : 0xb2b7b7);
      continue;
    }
    k.box(BAY, OPEN, 0.1, [c, 0, BACK], 0x33393d);
    k.box(BAY - 0.2, 1.25, 0.12, [c, 1.5, BACK + 0.02], team);
    k.box(BAY - 0.2, 0.08, 0.14, [c, 1.42, BACK + 0.02], FLAG);
    for (const s of [-1, 1]) { // panels along the sides, and cabinets below them
      k.box(0.05, 1.1, 6.2, [c + s * 3.18, 1.55, -6.5], team);
      const red = own ? 0xb3261c : 0x3d4448;
      for (let i = 0; i < 3; i++) {
        const z = -9 + i * 1.55;
        k.box(0.62, 0.95, 1.4, [c + s * 2.82, 0.08, z], red);
        k.box(0.66, 0.05, 1.44, [c + s * 2.82, 1.03, z], 0x222629);
        for (let d = 0; d < 4; d++) k.box(0.03, 0.025, 1.1, [c + s * 2.49, 0.24 + d * 0.21, z], 0xc9cdce);
      }
    }
    for (const x of [-1.6, 1.6]) k.glow(0.16, 0.05, 6, [c + x, OPEN - 0.12, -6.5], 0xf6faff);
    k.box(BAY, 0.06, 7.1, [c, OPEN, -6.5], 0x5b6265);
    // Screens with lap times.
    for (const [x, w] of [[-1.5, 1.05], [-0.3, 1.05], [1.5, 1.05]] as const) {
      k.box(w + 0.08, 0.68, 0.06, [c + x, 1.72, BACK + 0.35], 0x101214);
      k.picture(w, 0.6, [c + x, 2.06, BACK + 0.385], {}, (g, W, h) => {
        g.fillStyle = '#0c1a22'; g.fillRect(0, 0, W, h);
        if (x === 1.5) { g.strokeStyle = '#ffce1f'; g.lineWidth = 0.012; g.beginPath(); for (let i = 0; i <= 40; i++) g.lineTo((i / 40) * W, h * (0.5 + 0.3 * Math.sin(i * 0.7) * Math.cos(i * 0.23 + b))); g.stroke(); return; }
        for (let i = 0; i < 7; i++) { g.fillStyle = i ? '#7fa3b0' : '#ffce1f'; g.fillRect(0.05, 0.05 + i * 0.075, 0.1, 0.04); g.fillRect(0.2, 0.05 + i * 0.075, 0.3 + r() * 0.2, 0.04); g.fillStyle = i % 3 ? '#56d08a' : '#c58cf0'; g.fillRect(W - 0.24, 0.05 + i * 0.075, 0.18, 0.04); }
      }, { glow: true, detail: 160 });
    }
    k.tyres(c - 1.2, -8.8, 4, 0xd8322a); k.tyres(c - 0.45, -8.9, 4, 0xd8322a); k.tyres(c + 0.5, -8.8, 3, FLAG); k.tyres(c + 1.25, -8.95, 4, 0xe8e8e4);
  }
  k.picture(5.4, 0.62, [0, 2.92, BACK + 0.1], {}, (g, w, h) => { g.fillStyle = '#ffce1f'; g.fillRect(0, 0, w, h); words(g, 'RAGING BROWSER GP', w / 2, h / 2 + 0.03, 0.56, '#14181b'); }, { text: true });
  // Above the doors: the beam, a balcony with glass, and the lounge behind it.
  k.box(BAY * 8, 1.1, 0.55, [-BAY / 2, OPEN, DOOR], 0xeceeea);
  k.box(BAY * 8, 0.1, 0.58, [-BAY / 2, OPEN, DOOR], FLAG);
  k.box(BAY * 8, 0.2, 2.6, [-BAY / 2, 4.4, DOOR - 0.4], 0xc7cac7);
  for (let x = -30; x < 24; x += 1.65) { k.box(0.05, 1, 0.05, [x, 4.6, DOOR + 0.8], 0x8d9496); k.box(1.45, 0.72, 0.02, [x + 0.82, 4.7, DOOR + 0.8], 0xa9c4cf); k.box(1.5, 2.3, 0.05, [x + 0.82, 4.6, DOOR - 1.6], x % 3.3 < 1 ? 0x37505e : 0x2f4653); }
  k.box(BAY * 8, 0.06, 0.08, [-BAY / 2, 5.55, DOOR + 0.8], 0x8d9496);
  k.box(BAY * 8, 0.3, 5, [-BAY / 2, 6.95, DOOR - 1], 0xf2f3f0);
  // Air comes down from a boom beside the box.
  k.pole([-2.15, 3.05, DOOR + 0.2], [-2.15, 3.05, 1.2], 0.045, 0x2b3033);
  k.pole([-2.15, 3.55, DOOR + 0.3], [-2.15, 3.08, 0.4], 0.015, 0x2b3033);
  const hose = (t: number): At => [-2.15, 3.03 - 2.1 * Math.sin((t * Math.PI) / 2), 1.1 - 0.9 * t * t];
  for (let i = 0; i < 9; i++) k.pole(hose(i / 9), hose((i + 1) / 9), 0.018, 0xd8322a);
  k.box(0.09, 0.1, 0.24, [-2.15, 0.86, 0.2], FLAG);
  k.tyres(-2.55, -1.55, 3, 0xd8322a); k.tyres(-2.6, -2.25, 2, 0xd8322a);
  k.tyres(2.75, -2.1, 3, FLAG);
  // A trolley jack, and the board that is held out to drivers.
  k.box(0.32, 0.1, 1.1, [-3.4, 0.08, 0.1], 0xb3261c, { ry: 0.5 }); k.pole([-3.62, 0.18, -0.3], [-3.95, 1.05, -0.95], 0.022, 0xc9cdce);
  k.cone(-4.7, 3.7); k.cone(-1.9, 3.75); k.cone(4.9, 3.6); k.cone(-8.2, 3.7);
  k.done();

  const lamps = new THREE.Group();
  panel(lamps, 40, 9, [0, 2.5, -14], 0x5a6063);
  panel(lamps, 40, 1.4, [0, 6.6, -13], 0xf2f3f0);
  for (const x of [-9, -3, 3, 9]) panel(lamps, 4, 0.5, [x, 3.4, -11], 0xffffff, 2.2);
  return { group: k.group, lamps, conditions: { ...conditionsOf({ time: 'day', weather: 'clear' }), mirror: 0.75, reach: 24 }, angle: 0.6, swing: 0.3 };
}

// Rally service park ------------------------------------------------------------------------------
/** A frame tent with a hipped roof, open to the front. */
function tent(k: Kit, x: number, z: number, wide: number, deep: number, roof: number, trim: number, back: number | null) {
  const EAVE = 2.75, PEAK = 4.3, hw = wide / 2, hd = deep / 2, at = (dx: number, y: number, dz: number): At => [x + dx, y, z + dz];
  const tri = (a: At, b: At, c: At, colour: number) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([...a, ...b, ...c]), 3)); g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2)); g.computeVertexNormals(); k.add(g, colour, undefined, undefined, 'cloth'); };
  const top = [at(0, PEAK, -hd * 0.35), at(0, PEAK, hd * 0.35)] as const, c = [at(-hw, EAVE, -hd), at(hw, EAVE, -hd), at(hw, EAVE, hd), at(-hw, EAVE, hd)] as const;
  tri(c[1], c[0], top[0], roof); tri(c[3], c[2], top[1], roof);
  tri(c[2], c[1], top[0], roof); tri(c[2], top[0], top[1], roof); tri(c[0], c[3], top[1], roof); tri(c[0], top[1], top[0], roof);
  for (const [w, d, dx, dz] of [[wide, 0.03, 0, hd], [wide, 0.03, 0, -hd], [0.03, deep, hw, 0], [0.03, deep, -hw, 0]] as const) k.box(w, 0.34, d, at(dx, EAVE - 0.33, dz), trim);
  const metal = 0xb9bfc1;
  for (const p of c) { k.pole([p[0], 0, p[2]], [p[0], EAVE, p[2]], 0.045, metal); k.box(0.3, 0.12, 0.3, [p[0], 0, p[2]], 0x2a2d30); k.pole([p[0], EAVE - 0.03, p[2]], top[p[2] > z ? 1 : 0], 0.025, metal); }
  for (const s of [-1, 1]) for (let i = 0; i < 6; i++) { // scissors that fold the frame
    const a = -hd + (i * deep) / 6, b = a + deep / 6;
    k.pole(at(s * hw, EAVE - 0.05, a), at(s * hw, EAVE - 0.42, b), 0.014, metal); k.pole(at(s * hw, EAVE - 0.42, a), at(s * hw, EAVE - 0.05, b), 0.014, metal);
  }
  if (back !== null) k.box(wide - 0.1, EAVE - 0.35, 0.03, at(0, 0.03, -hd + 0.05), back);
}
function service(): Scene {
  const k = new Kit(), r = dice(23);
  k.picture(70, 70, [0, 0, -8], FLAT, (g, w, h) => {
    g.fillStyle = '#9a8a70'; g.fillRect(0, 0, w, h);
    grime(g, w, h, 7, 1.8, ['70,52,32', '214,198,168']);
    const q = dice(41);
    for (let i = 0; i < 420; i++) { // grass where nobody drives
      const x = q() * w, y = q() * h, away = Math.abs(y - 42) / 12;
      if (away * q() < 0.42 && y > 28) continue;
      pool(g, x, y, 0.5 + q() * 1.8, `rgba(${74 + q() * 26},${92 + q() * 24},44,.55)`, 'rgba(80,100,44,0)');
    }
    g.lineCap = 'round'; // wheel tracks out to the stage
    for (let i = 0; i < 12; i++) { g.strokeStyle = `rgba(74,56,38,${0.1 + q() * 0.14})`; g.lineWidth = 0.22; const y = 48 + q() * 6; for (const s of [0, 1.6]) { g.beginPath(); g.moveTo(0, y + s); g.bezierCurveTo(20, y + s + q() * 3, 45, y + s - 3, w, y + s + q() * 2); g.stroke(); } }
    for (let i = 0; i < 26000; i++) { const v = 90 + q() * 130; g.fillStyle = `rgba(${v},${v * 0.92},${v * 0.8},.55)`; const s = 0.02 + q() * 0.05; g.fillRect(q() * w, 28 + q() * 30, s, s * 0.8); }
  }, { max: 2048 });
  // The groundsheet every crew has to lay under its car.
  k.picture(8.4, 8.2, [0, 0.02, -0.7], FLAT, (g, w, h) => {
    g.fillStyle = '#3c4a55'; g.fillRect(0, 0, w, h);
    g.strokeStyle = 'rgba(255,255,255,.05)'; g.lineWidth = 0.02;
    for (let i = 0; i < w; i += 0.6) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i, h); g.stroke(); }
    for (let i = 0; i < h; i += 0.6) { g.beginPath(); g.moveTo(0, i); g.lineTo(w, i); g.stroke(); }
    grime(g, w, h, 13, 1.6, ['20,18,16', '178,150,110']);
    const q = dice(8);
    for (let i = 0; i < 2600; i++) { const near = Math.sign(q() - 0.5) * 0.8 + (q() + q() - 1) * 0.75, v = 105 + q() * 70; g.fillStyle = `rgba(${v},${v * 0.9},${v * 0.74},.6)`; g.beginPath(); g.arc(w / 2 + near, q() * h, 0.005 + q() ** 3 * 0.022, 0, 7); g.fill(); } // what falls off the car
    g.strokeStyle = '#ffce1f'; g.lineWidth = 0.09; g.strokeRect(0.12, 0.12, w - 0.24, h - 0.24);
  }, { detail: 180, max: 1500 });
  tent(k, 0, -0.7, 9, 8.6, 0xe9ebe8, 0xc7301c, 0xdfe2df);
  k.picture(7.6, 1.5, [0, 1.5, -4.88], {}, (g, w, h) => {
    g.fillStyle = '#c7301c'; g.fillRect(0, 0, w, h); g.fillStyle = '#ffce1f'; g.beginPath(); g.moveTo(w * 0.74, 0); g.lineTo(w * 0.8, 0); g.lineTo(w * 0.74, h); g.lineTo(w * 0.68, h); g.fill();
    g.fillStyle = '#14181b'; g.beginPath(); g.moveTo(w * 0.8, 0); g.lineTo(w, 0); g.lineTo(w, h); g.lineTo(w * 0.74, h); g.fill();
    words(g, 'RAGING RALLY TEAM', w * 0.35, h / 2 + 0.03, 0.62, '#fff'); words(g, 'SERVICE', w * 0.885, h / 2 + 0.03, 0.42, '#ffce1f');
  }, { text: true });
  k.picture(3.4, 0.28, [0, 2.59, 3.63], {}, (g, w, h) => { g.fillStyle = '#c7301c'; g.fillRect(0, 0, w, h); words(g, 'SERVICE PARK', w / 2, h / 2 + 0.02, 0.23, '#fff'); }, { text: true });
  // Along the back and the left: benches, tool chests, wheels, fuel, lamps.
  k.box(2.2, 0.05, 0.75, [-2.9, 0.86, -4.2], 0x9aa1a4); for (const [x, z] of [[-3.9, -4.5], [-1.9, -4.5], [-3.9, -3.9], [-1.9, -3.9]] as const) k.pole([x, 0, z], [x, 0.86, z], 0.022, 0x6d7477);
  k.box(0.5, 0.26, 0.28, [-3.4, 0.91, -4.25], 0xb3261c); k.box(0.34, 0.2, 0.3, [-2.6, 0.91, -4.2], 0x2a63b8); k.tube(0.07, 0.07, 0.24, [-2.15, 0.91, -4.15], FLAG); k.tube(0.07, 0.07, 0.24, [-1.98, 0.91, -4.3], 0x2f6b4f);
  for (const [x, c] of [[1.2, 0xb3261c], [2.35, 0x2b3033]] as const) {
    k.box(1, 0.95, 0.55, [x, 0.12, -4.3], c); k.box(1.04, 0.05, 0.6, [x, 1.07, -4.3], 0x1d2022);
    for (let d = 0; d < 5; d++) k.box(0.8, 0.025, 0.03, [x, 0.26 + d * 0.17, -4.01], 0xc9cdce);
  }
  k.tyres(-3.7, -2.6, 4, 0xe8e8e4); k.tyres(-3.75, -1.85, 3, 0xe8e8e4); k.tyres(-3.65, -1.1, 2, 0xe8e8e4); k.tyres(3.8, -3.3, 4, 0xe8e8e4);
  for (const [x, z, c] of [[-0.6, -4.35, 0xc7301c], [-0.25, -4.3, 0xc7301c], [0.12, -4.38, 0x2f6b4f]] as const) { k.box(0.28, 0.42, 0.2, [x, 0.02, z], c); k.box(0.16, 0.05, 0.05, [x, 0.46, z], c); }
  for (const x of [-4.1, 3.4]) { // work lamps on tripods
    for (const a of [0, 2.1, 4.2]) k.pole([x + Math.cos(a) * 0.4, 0, -3.35 + Math.sin(a) * 0.4], [x, 0.9, -3.35], 0.016, FLAG);
    k.pole([x, 0.85, -3.35], [x, 2, -3.35], 0.02, FLAG);
    const ry = x < 0 ? 0.8 : -0.8;
    k.box(0.36, 0.26, 0.09, [x, 1.95, -3.35], 0x202326, { ry }); k.glow(0.3, 0.2, 0.02, [x + Math.sin(ry) * 0.055, 1.98, -3.35 + Math.cos(ry) * 0.055], 0xfff3d2, { ry });
  }
  for (const z of [-2.4, 0.6]) k.glow(4.6, 0.06, 0.1, [0, 2.95, z], 0xfff6e0);
  k.box(0.3, 0.1, 1.05, [2.6, 0.06, 0.4], 0x2a63b8, { ry: -0.6 }); k.pole([2.85, 0.16, 0], [3.35, 1, -0.6], 0.02, 0xc9cdce);

  // The rest of the park: other crews, their vans, and tape to keep people out.
  tent(k, -11.5, -3.4, 8, 7.6, 0x2a5a94, 0xe9ebe8, null);
  tent(k, -21.5, -5, 8, 7.6, 0xe9ebe8, 0x2f6b4f, 0x2f6b4f);
  tent(k, 11.8, -4, 8, 7.6, 0xe0a81a, INK, 0x3a3f43);
  const van = (x: number, z: number, ry: number, colour: number, stripe: number) => {
    const turn = new THREE.Matrix4().makeRotationY(ry), at = (dx: number, y: number, dz: number): At => { const v = new THREE.Vector3(dx, 0, dz).applyMatrix4(turn); return [x + v.x, y, z + v.z]; };
    const b = (w: number, h: number, d: number, dx: number, y: number, dz: number, c: number) => k.box(w, h, d, at(dx, y, dz), c, { ry });
    b(2.1, 2.1, 4.4, 0, 0.45, -0.7, colour); b(2.12, 0.35, 4.42, 0, 1.15, -0.7, stripe); b(2.05, 1, 1.5, 0, 0.45, 2.1, colour); b(1.95, 0.85, 0.9, 0, 1.4, 1.75, 0x26343c); b(2, 0.12, 0.9, 0, 2.25, 1.6, colour); b(2.1, 0.25, 0.15, 0, 0.45, 2.88, 0x2a2d30);
    for (const s of [-1, 1]) { for (const dz of [-1.9, 1.8]) k.tube(0.36, 0.36, 0.26, [at(s * 0.95, 0, dz)[0], 0.23, at(s * 0.95, 0, dz)[2]], 0x1b1c1e, { rz: Math.PI / 2, ry }, 18); b(0.3, 0.2, 0.04, s * 0.75, 0.95, 2.87, 0xe9e9e0); }
  };
  van(-6.3, -9.2, 0.35, 0xe4e6e3, 0xc7301c); van(3.6, -10.2, -0.5, 0xe4e6e3, 0xc7301c); van(-14.5, -12, 0.5, 0x24507e, 0xe9ebe8); van(15, -11.5, -0.2, 0x3a3f43, 0xe0a81a);
  for (let x = -16; x <= 12; x += 2.8) { k.pole([x, 0, 5.2 - Math.abs(x) * 0.05 - 11.5], [x, 1, 5.2 - Math.abs(x) * 0.05 - 11.5], 0.03, 0xe8521c); }
  for (let i = 0; i < 130; i++) k.box(0.2, 0.09, 0.01, [-16 + i * 0.215, 0.86, 5.2 - Math.abs(-16 + i * 0.215) * 0.05 - 11.5], i % 2 ? 0xd8322a : 0xf2f2ee);
  k.cone(-5.4, 3.4); k.cone(-7.2, 3.1); k.cone(5.6, 3.6);
  // Fir trees up a hillside.
  const slope = (x: number, z: number) => Math.max(0, -z - 17) * 0.34 + Math.sin(x * 0.11) * Math.max(0, -z - 17) * 0.06;
  const hill = new THREE.PlaneGeometry(240, 90, 40, 14).rotateX(-Math.PI / 2).translate(0, 0, -61), p = hill.getAttribute('position');
  for (let i = 0; i < p.count; i++) p.setY(i, slope(p.getX(i), p.getZ(i)) - 0.05);
  hill.computeVertexNormals();
  k.add(hill, 0x57652f);
  for (let i = 0; i < 170; i++) {
    const z = -18.5 - r() ** 1.6 * 48, x = (r() - 0.5) * (70 + -z * 1.9), s = 0.75 + r() * 0.85, y = slope(x, z) - 0.2, ry = r() * 6, green = new THREE.Color().setHSL(0.27 + r() * 0.07, 0.28 + r() * 0.14, 0.13 + r() * 0.09).getHex();
    k.tube(0.13 * s, 0.2 * s, 1.6 * s, [x, y, z], 0x4b3a2a, {}, 5);
    for (let j = 0; j < 3; j++) k.add(new THREE.ConeGeometry((2.1 - j * 0.55) * s, 3.2 * s, 6), green, [x, y + (2.4 + j * 1.9) * s, z], { ry: ry + j });
  }
  k.done();

  const lamps = new THREE.Group();
  panel(lamps, 9, 8, [0, 4.6, 0.01], 0xc9c6c0, 0.8); // the canvas overhead
  panel(lamps, 26, 3.5, [0, 1.2, -14], 0x4a4f3a); panel(lamps, 8, 0.4, [0, 4.2, 1.4], 0xfff6e0, 3); panel(lamps, 8, 0.4, [0, 4.2, -1.4], 0xfff6e0, 3);
  // Late in the day, so that the sun comes in under the roof.
  const evening = conditionsOf({ time: 'sunset', weather: 'clear' });
  return { group: k.group, lamps, conditions: { ...evening, sun: [0.6, 0.3, 0.74], rays: [0.6, 0.3, 0.74], sunColour: 0xffcb94, fill: 1.75, mirror: 0.7, reach: 24 }, angle: 0.5, swing: 0.2 };
}

// Car meet ----------------------------------------------------------------------------------------
/** Outlines of parked cars seen from the side: distance from the middle towards the nose, and height. */
const SHAPES = {
  coupe: { long: 4.4, wide: 1.74, body: [[-2.2, 0.62], [-2.17, 0.92], [-1.45, 0.98], [0.5, 0.9], [1.9, 0.72], [2.18, 0.58]], glass: [[-1.5, 0.95], [-0.75, 1.25], [0.1, 1.27], [0.85, 0.88]], wing: true },
  hatch: { long: 3.9, wide: 1.68, body: [[-1.95, 0.6], [-1.93, 0.95], [0.6, 0.95], [1.65, 0.82], [1.93, 0.6]], glass: [[-1.88, 0.93], [-1.5, 1.38], [0.1, 1.42], [0.98, 0.91]], wing: false },
  saloon: { long: 4.6, wide: 1.74, body: [[-2.3, 0.62], [-2.27, 0.98], [-1.35, 1.02], [0.75, 0.94], [2.1, 0.8], [2.28, 0.6]], glass: [[-1.5, 0.98], [-0.85, 1.36], [0.2, 1.38], [1.08, 0.91]], wing: true },
  van: { long: 3.4, wide: 1.48, body: [[-1.7, 0.5], [-1.68, 1.05], [1.4, 1], [1.68, 0.85], [1.7, 0.5]], glass: [[-1.64, 1.02], [-1.55, 1.75], [0.9, 1.78], [1.42, 0.98]], wing: false },
} satisfies Record<string, { long: number; wide: number; body: [number, number][]; glass: [number, number][]; wing: boolean }>;
function parked(k: Kit, kind: keyof typeof SHAPES, x: number, z: number, ry: number, colour: number, on: boolean) {
  const { long, wide, body, glass, wing } = SHAPES[kind], turn = new THREE.Matrix4().makeRotationY(ry).setPosition(x, 0, z), base = long * 0.29, R = 0.31, LOW = 0.2;
  const put = (g: THREE.BufferGeometry, c: number, how: 'matt' | 'paint' | 'glow' = 'matt') => k.add(g.applyMatrix4(turn), c, undefined, undefined, how);
  const box = (w: number, h: number, d: number, dx: number, y: number, dz: number, c: number, how?: 'matt' | 'paint' | 'glow') => put(new THREE.BoxGeometry(w, h, d).translate(dx, y, dz), c, how);
  /** An outline pulled across the car, rounded at both sides and leaning inwards with height. */
  const pull = (s: THREE.Shape, w: number, round: number, lean: number, from: number) => {
    const g = new THREE.ExtrudeGeometry(s, { depth: w - round * 2, bevelEnabled: true, bevelSize: round * 0.7, bevelThickness: round, bevelOffset: -round * 0.7, bevelSegments: 2, curveSegments: 9 }).translate(0, 0, round - w / 2).rotateY(-Math.PI / 2);
    const p = g.getAttribute('position');
    for (let i = 0; i < p.count; i++) p.setX(i, p.getX(i) * (1 - Math.max(0, p.getY(i) - from) * lean));
    g.computeVertexNormals();
    return g;
  };
  const lower = new THREE.Shape();
  lower.moveTo(-long / 2 + 0.06, LOW);
  for (const at of [-base, base]) { lower.lineTo(at - R - 0.05, LOW); lower.absarc(at, R, R + 0.05, Math.PI + 0.3, -0.3, true); lower.lineTo(at + R + 0.05, LOW); }
  lower.lineTo(long / 2 - 0.06, LOW);
  for (const [a, y] of [...body].reverse()) lower.lineTo(a, y);
  put(pull(lower, wide, 0.1, 0.12, 0.6), colour, 'paint');
  const cabin = new THREE.Shape(glass.map(([a, y]) => new THREE.Vector2(a, y)));
  put(pull(cabin, wide - 0.12, 0.09, 0.42, 0.9), 0x0b0e12, 'paint');
  const [, rear, front] = glass as [number, number][], roof = new THREE.Shape([[rear![0] + 0.02, rear![1] - 0.02], [front![0] - 0.02, front![1] - 0.02], [front![0] - 0.06, front![1] + 0.025], [rear![0] + 0.06, rear![1] + 0.025]].map(([a, y]) => new THREE.Vector2(a!, y!)));
  put(pull(roof, (wide - 0.12) * (1 - (rear![1] - 0.9) * 0.42) - 0.06, 0.03, 0, 9), colour, 'paint');
  box(wide - 0.3, 0.3, long - 0.5, 0, 0.35, 0, 0x08090a);
  for (const a of [-base, base]) for (const s of [-1, 1]) {
    put(new THREE.CylinderGeometry(R, R, 0.22, 20).rotateZ(Math.PI / 2).translate(s * (wide / 2 - 0.12), R, a), 0x121314);
    put(new THREE.CylinderGeometry(R * 0.72, R * 0.72, 0.24, 16).rotateZ(Math.PI / 2).translate(s * (wide / 2 - 0.12), R, a), 0x2a2c30);
    for (let i = 0; i < 5; i++) put(new THREE.BoxGeometry(0.25, R * 1.36, 0.045).rotateX((i * Math.PI) / 5).translate(s * (wide / 2 - 0.12), R, a), 0xb9bdc2, 'paint');
  }
  const nose = long / 2, half = wide / 2;
  for (const s of [-1, 1]) {
    box(0.36, 0.12, 0.05, s * (half - 0.32), body.at(-1)![1] + 0.05, nose - 0.04, on ? 0xfff1d0 : 0x6d7478, on ? 'glow' : 'paint');
    box(0.4, 0.12, 0.05, s * (half - 0.32), body[0]![1] + 0.14, -nose + 0.0, on ? 0xff2a1a : 0x5a0f0c, on ? 'glow' : 'paint');
    box(0.16, 0.11, 0.1, s * (half + 0.03), glass.at(-1)![1] + 0.08, glass.at(-1)![0] - 0.25, colour, 'paint');
  }
  box(wide - 0.75, 0.12, 0.04, 0, body.at(-1)![1] - 0.14, nose - 0.02, 0x0b0c0d);
  box(0.34, 0.16, 0.02, 0, 0.42, -nose - 0.03, 0xe8e8e2);
  if (wing) { box(wide - 0.16, 0.035, 0.26, 0, body[1]![1] + 0.26, -nose + 0.22, colour, 'paint'); for (const s of [-1, 1]) box(0.03, 0.26, 0.12, s * 0.5, body[1]![1] + 0.12, -nose + 0.24, 0x111315); }
}
/** Strokes on a grid of 10 by 10, y down, so that the sign does not need a Japanese font. It says "dorifuto". */
const DRIFT: [number, number][][][] = [
  [[[3.5, 0.5], [3.5, 9.5]], [[3.5, 3.8], [7.5, 5.8]], [[6.2, 0.6], [7.2, 2.2]], [[8, 0], [9, 1.6]]],
  [[[2.6, 1], [2.6, 6]], [[7.4, 0.8], [7.4, 5], [6.4, 7.6], [3.8, 9.6]]],
  [[[1.6, 1.4], [8.4, 1.4], [7.6, 5], [5.6, 7.8], [2.6, 9.6]]],
  [[[3.9, 0.5], [3.9, 9.5]], [[3.9, 3.8], [8, 5.9]]],
];
function neon(g: CanvasRenderingContext2D, x: number, y: number, size: number, colour: string, down: boolean) {
  g.lineCap = g.lineJoin = 'round';
  DRIFT.forEach((letter, i) => {
    for (const [w, c, blur] of [[0.16, colour, size * 0.5], [0.13, colour, size * 0.2], [0.05, '#fff', 0]] as const) {
      g.strokeStyle = c; g.lineWidth = w * size; g.shadowColor = colour; g.shadowBlur = blur * 60;
      for (const s of letter) { g.beginPath(); for (const [a, b] of s) g.lineTo(x + (down ? 0 : i * size * 1.1) + (a / 10) * size, y + (down ? i * size * 1.1 : 0) + (b / 10) * size); g.stroke(); }
    }
  });
  g.shadowBlur = 0;
}
function meet(): Scene {
  const k = new Kit(), r = dice(77), lampsAt: [number, number][] = [[-7.6, -5.6], [4.6, -5.6], [-19, -5.6], [16, -5.6], [-7.6, -17], [8, -17]];
  const ground = k.picture(64, 40, [0, 0, -8], FLAT, (g, w, h) => {
    const x = (v: number) => v + w / 2, z = (v: number) => v + 28;
    g.fillStyle = '#34373c'; g.fillRect(0, 0, w, h);
    grime(g, w, h, 31, 2);
    for (const [lx, lz] of lampsAt) pool(g, x(lx), z(lz) + 1.2, 7.5, 'rgba(255,226,176,.42)', 'rgba(255,226,176,0)');
    pool(g, x(0), z(0.4), 6, 'rgba(226,234,255,.3)', 'rgba(226,234,255,0)');
    pool(g, x(-9), z(-13.6), 5, 'rgba(120,200,255,.4)', 'rgba(120,200,255,0)'); pool(g, x(7), z(-13.6), 6, 'rgba(255,70,150,.34)', 'rgba(255,70,150,0)');
    g.fillStyle = 'rgba(232,232,224,.85)';
    for (let i = -10; i <= 10; i++) for (const [from, to] of [[-2.7, 2.7], [-11.6, -6.4]] as const) g.fillRect(x(i * 3 - 1.5) - 0.06, z(from), 0.12, to - from);
    g.fillRect(0, z(-2.76), w, 0.1); g.fillRect(0, z(-11.65), w, 0.1);
    g.lineCap = 'round'; // somebody could not wait
    for (const [cx, cz, rad, a] of [[7, 7.5, 3.6, 0.5], [7.4, 7.2, 4.3, 0.4], [-8, 6.5, 3.2, 0.42]] as const) for (const s of [0, 1.45]) { g.strokeStyle = `rgba(8,8,10,${a})`; g.lineWidth = 0.22; g.beginPath(); g.arc(x(cx), z(cz), rad + s, 0.4, 5.6); g.stroke(); }
  }, { max: 2048 });
  for (let i = -8; i <= 6; i++) { k.box(1.7, 0.12, 0.16, [i * 3, 0, -2.5], 0xa9aaa4); k.box(1.7, 0.12, 0.16, [i * 3, 0, -11.3], 0xa9aaa4); }
  // The space to the right of the player's car stays free, for the camera.
  const paints = [0xe9ecef, 0x1d3f9c, 0xc3201b, 0xf0b400, 0x6a2c91, 0x101215, 0x2f7d5b, 0x8f979d, 0xe06a1b, 0xdfe3e6];
  const kinds = ['coupe', 'saloon', 'hatch', 'coupe', 'van', 'coupe', 'saloon'] as const;
  ([-1, -2, -3, -5, -6, 3, 4]).forEach((b, i) => parked(k, kinds[i]!, b * 3 + (r() - 0.5) * 0.2, (r() - 0.5) * 0.5, b % 3 ? 0 : Math.PI, paints[i]!, i === 1 || i === 3));
  ([-6, -5, -4, -2, -1, 0, 1, 3, 4]).forEach((b, i) => parked(k, kinds[(i * 3 + 1) % 7]!, b * 3 + (r() - 0.5) * 0.2, -9 + (r() - 0.5) * 0.4, i % 3 === 1 ? Math.PI : 0, paints[(i * 7 + 4) % 10]!, i % 3 !== 2));
  for (const [x, z] of lampsAt) {
    k.pole([x, 0, z], [x, 6.8, z], 0.07, 0x4a4f54); k.box(0.5, 0.5, 0.5, [x, 0, z], 0x8c8d88);
    k.pole([x, 6.8, z], [x, 7, z + 1.5], 0.05, 0x4a4f54); k.box(0.36, 0.08, 0.8, [x, 6.98, z + 1.6], 0x4a4f54); k.glow(0.3, 0.03, 0.7, [x, 6.94, z + 1.6], 0xffe9c4, {}, 'far');
  }
  // Drinks machines, as in every Japanese car park.
  const cans = ['#e23b2e', '#2f7de0', '#f3b21a', '#2ea05a', '#f2f2f2', '#8a4a26', '#e87ab0'];
  [0xd8261c, 0xf2f3f4, 0x1f5fbf, 0xd8261c, 0xf2f3f4].forEach((c, i) => {
    const x = -11.6 + i * 1.12, z = -13.9;
    k.box(1.02, 1.86, 0.74, [x, 0.05, z], c);
    k.picture(0.9, 1.62, [x, 0.98, z + 0.375], {}, (g, w, h) => {
      g.fillStyle = i % 2 ? '#dfeaf4' : '#f7fbff'; g.fillRect(0, 0, w, h);
      for (let row = 0; row < 3; row++) for (let n = 0; n < 7; n++) { g.fillStyle = cans[(row * 3 + n * 2 + i) % 7]!; g.fillRect(0.06 + n * 0.115, 0.1 + row * 0.29, 0.075, 0.17); g.fillStyle = '#58b7ff'; g.fillRect(0.075 + n * 0.115, 0.295 + row * 0.29, 0.045, 0.02); }
      g.fillStyle = '#2b3138'; g.fillRect(0.06, 1.2, w - 0.12, 0.22); g.fillStyle = '#b8c1c9'; g.fillRect(w - 0.2, 0.97, 0.14, 0.16);
    }, { glow: true, detail: 300 });
  });
  // The shop behind, lit from inside.
  k.box(17, 4, 5, [6.5, 0, -18], 0x2a2d33);
  k.picture(15.6, 2.5, [6.5, 1.4, -15.48], {}, (g, w, h) => {
    const q = dice(5);
    g.fillStyle = '#f4f7ef'; g.fillRect(0, 0, w, h);
    for (let row = 0; row < 4; row++) for (let x = 0; x < w;) { const n = 0.08 + q() * 0.1, tall = 0.12 + q() * 0.15, hue = q() * 360, c = `hsl(${hue},${25 + q() * 35}%,${50 + q() * 25}%)`; for (let i = 1 + q() * 4; i > 0; i--) { g.fillStyle = c; g.fillRect(x, 1.22 + row * 0.38 - tall, n * 0.85, tall); x += n; } }
    g.fillStyle = '#c9ccc4'; for (let row = 0; row < 4; row++) g.fillRect(0, 1.22 + row * 0.38, w, 0.03);
    g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(0, 0, w, 0.8);
    g.fillStyle = '#23272c'; for (let x = 0; x <= w; x += 1.95) g.fillRect(x - 0.04, 0, 0.08, h);
  }, { glow: true, detail: 100, max: 1600 });
  k.glow(16.4, 0.16, 0.1, [6.5, 2.86, -15.4], 0xff4f9a); k.glow(16.4, 0.16, 0.1, [6.5, 3.62, -15.4], 0x37c8ff);
  k.picture(5.6, 1.5, [3.4, 4.9, -15.6], {}, (g) => neon(g, 0.45, 0.22, 1.05, '#ff3d92', false), { glow: true, clear: true, detail: 180 });
  k.pole([-4.4, 0, -14.6], [-4.4, 6.6, -14.6], 0.09, 0x3c4046); // the sign by the entrance
  k.box(1.3, 4.9, 0.3, [-4.4, 2.3, -14.6], 0x14161c);
  k.picture(1.2, 4.8, [-4.4, 4.75, -14.43], {}, (g, w, h) => { g.fillStyle = '#10131b'; g.fillRect(0, 0, w, h); g.strokeStyle = '#37c8ff'; g.lineWidth = 0.05; g.strokeRect(0.07, 0.07, w - 0.14, h - 0.14); neon(g, 0.17, 0.25, 0.86, '#37c8ff', true); g.fillStyle = '#2b6fe0'; g.fillRect(0.22, 3.95, 0.76, 0.66); words(g, 'P', 0.6, 4.3, 0.66, '#fff'); }, { glow: true, text: true, detail: 220 });
  // An expressway on pillars, with the city beyond.
  k.box(130, 1.5, 9, [0, 9.2, -34], 0x474a52); k.box(130, 1, 0.25, [0, 10.7, -29.6], 0x5a5e66);
  for (let x = -54; x <= 54; x += 13.5) { k.box(1.9, 7.6, 1.9, [x, 0, -34], 0x40434a); k.box(3, 1.6, 7.4, [x, 7.6, -34], 0x40434a); k.pole([x + 4, 10.7, -30], [x + 4, 15, -30], 0.07, 0x555a60); k.glow(0.9, 0.1, 0.3, [x + 4.3, 15, -30], 0xffc26e, {}, 'far'); }
  for (let i = 0; i < 16; i++) k.glow(0.5, 0.16, 0.1, [-52 + r() * 104, 11.8, -29.4], i % 2 ? 0xff3a22 : 0xfff0cc, {}, 'far');
  const city = k.picture(210, 46, [0, 21, -90], {}, (g, w, h) => {
    const q = dice(19);
    for (const [shade, tall] of [['#171925', 40], ['#10121b', 27]] as const) for (let x = 0; x < w;) {
      const b = 5 + q() * 9, top = h - (tall * 0.35 + q() * tall * 0.65);
      g.fillStyle = shade; g.fillRect(x, top, b, h);
      for (let y = top + 0.9; y < h - 1; y += 1.25) for (let a = x + 0.6; a < x + b - 0.8; a += 1.05) if (q() < 0.36) { g.fillStyle = ['#ffd995', '#fff0cf', '#a8cdf0', '#ffbe6b'][Math.floor(q() * 4)]!; g.globalAlpha = 0.35 + q() * 0.6; g.fillRect(a, y, 0.55, 0.6); g.globalAlpha = 1; }
      if (q() < 0.5) { g.fillStyle = '#ff3524'; g.fillRect(x + b / 2 - 0.25, top - 0.7, 0.5, 0.5); }
      x += b + q() * 1.2;
    }
  }, { glow: true, clear: true, detail: 12, max: 2520 });
  const { glow } = k.done();
  // The asphalt is damp: lights show in it upside down.
  Object.assign(ground.material, { transparent: true, opacity: 0.86, depthWrite: true });
  ground.renderOrder = 1;
  const below = new THREE.Group();
  below.scale.y = -1;
  below.add(new THREE.Mesh(glow!.geometry, glow!.material));
  for (const o of k.group.children) if (o instanceof THREE.Mesh && o !== glow && o !== city && o.material instanceof THREE.MeshBasicMaterial && o.material.map) below.add(o.clone());
  k.group.add(below);

  const lamps = new THREE.Group();
  for (const [x, z] of [[-5, 1], [5, 1], [0, -5], [0, 6]] as const) panel(lamps, 3.4, 0.7, [x, 7, z], 0xffe9c4, 5);
  panel(lamps, 14, 2, [8, 1.6, -11], 0xfff6e6, 1.4); panel(lamps, 14, 0.4, [8, 4, -11], 0xff3d92, 5); panel(lamps, 7, 2.4, [-11, 1.6, -9], 0xbfe0ff, 2); panel(lamps, 16, 0.5, [-13, 3, 4], 0x37c8ff, 2.2); panel(lamps, 12, 0.5, [13, 2.6, 6], 0xff5f8f, 1.6);
  const night: Conditions = {
    ...conditionsOf({ time: 'day', weather: 'clear' }), sun: [0.3, 0.2, -0.9], rays: [0.42, 0.85, 0.5], sunColour: 0xffeccf, sunPower: 2.1, soft: 3,
    above: 0x59658c, below: 0x4a4038, fill: 1.15, horizon: 0x2b2738, zenith: 0x060810, glow: [0.5, 0.28, 0.3], halo: [0, 0.05], flare: [0, 0, 0], disc: 0,
    cover: [0.5, 0.9, 0, 1], cloudLit: [0.05, 0.045, 0.06], cloudDark: [0.02, 0.02, 0.03], sight: 520, exposure: 1.1, mirror: 0.8, floor: 0x15161a, wind: 0, reach: 24,
  };
  return { group: k.group, lamps, conditions: night, angle: 0.6, swing: 0.3 };
}

const MAKE: Record<Place, () => Scene> = { pits, service, meet }, made = new Map<Place, Scene>();
/** Built the first time it is needed. */
export function sceneOf(p: Place): Scene {
  let s = made.get(p);
  if (!s) made.set(p, (s = MAKE[p]()));
  return s;
}
