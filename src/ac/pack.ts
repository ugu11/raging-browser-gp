import type { CarClass } from './class.ts';
import type { EngineSpecs } from './engine.ts';

/**
 * A "pack" is one car or track with only the files the game needs, stored as a single blob:
 *   "RBGPACK1" | uint32 LE manifest length | manifest JSON | file bytes back to back
 * Files are read lazily through Blob.slice, so a 500 MB track never has to sit in memory twice.
 */
export interface CarSpecs {
  mass: number;
  /** watts */
  power: number;
  /** m/s */
  topSpeed: number;
  drive: 'RWD' | 'FWD' | 'AWD';
  gears: number;
  maxRpm: number;
  /** Driver eye position in car space, when the mod exposes it. */
  eye?: [number, number, number];
  wheelRadius?: [number, number];
  /** [rpm, share of peak power], rising rpm */
  powerCurve?: [number, number][];
  /** Overall ratio per gear, final drive included. */
  ratios?: number[];
  /** Tyre friction coefficient, front. */
  grip?: number;
  /** Grip of the rear tyres as a share of the front ones. */
  rearGrip?: number;
  /** Slip angle at which the tyres hold best, degrees. */
  peakSlip?: number;
  /** Yaw inertia per kg, m². */
  yawInertia?: number;
  /** Share of the weight on the front axle. */
  frontWeight?: number;
  /** Centre of gravity above the ground, metres. */
  cgHeight?: number;
  /** Front axle's part of the braking force. */
  brakeFront?: number;
  /** Front axle's part of the drive, all-wheel drive only. */
  driveFront?: number;
  /** Engine braking at full revs in top gear, m/s². */
  coast?: number;
  /** Seconds a change up takes. */
  shift?: number;
  /** How far the differential locks under power, 0 open to 1. */
  diff?: number;
  /** How far the front wheels turn, degrees. */
  lock?: number;
  /** Front camber, degrees, below zero leaning in. */
  camber?: number;
  /** Rear toe, degrees, above zero pointing in. */
  toe?: number;
  /** Turbo pressure, bar. */
  turbo?: number;
  /** Revs at which the turbo gives all it has, how steeply it gets there, and how quickly it follows the pedal, 1/s. */
  spool?: [rpm: number, gamma: number, rate: number];
  /** What its wings press down with, newtons per (m/s)², and the front axle's part of it. */
  aero?: [down: number, front: number];
  /** Front axle's part of the weight that moves across in a corner, from springs and anti-roll bars. */
  rollFront?: number;
  /** How little a tyre's friction drops as load comes on: 1 not at all, 0.7 a lot. */
  loadGrip?: number;
  /** What tyres have left of their grip well past the angle they hold best at. */
  falloff?: number;
  /** How quickly the body follows on its springs, rad/s, and how well dampers settle it, 1 being without overshoot. */
  spring?: [rate: number, damping: number];
  /** Degrees the body leans per g, sideways and forwards. */
  lean?: [roll: number, dive: number];
  /** What the brakes can do as a share of what the tyres hold. */
  brakes?: number;
  class?: CarClass;
  /** Cars imported before there were classes have this instead; see `classOf`. */
  race?: boolean;
  /** What the mod says about its engine, for the sound and turbo lag. */
  engine?: Partial<EngineSpecs>;
}
export interface Layout { id: string; name: string; length?: string }
export interface Manifest {
  kind: 'car' | 'track';
  id: string;
  name: string;
  author?: string;
  specs?: CarSpecs;
  layouts?: Layout[];
  skins?: string[];
  files: [path: string, size: number][];
}

const MAGIC = 'RBGPACK1';

function manifestLength(head: Uint8Array): number {
  if (new TextDecoder().decode(head.subarray(0, 8)) !== MAGIC) throw new Error('Not a content pack');
  const len = new DataView(head.buffer, head.byteOffset).getUint32(8, true);
  if (len > 8e6) throw new Error('Content pack manifest is too large');
  return len;
}
function manifestIn(json: string): Manifest {
  const m = JSON.parse(json) as Manifest;
  if ((m.kind !== 'car' && m.kind !== 'track') || !Array.isArray(m.files)) throw new Error('Bad content pack manifest');
  return m;
}

export class Pack {
  readonly manifest: Manifest;
  readonly blob: Blob;
  private index = new Map<string, [number, number]>();
  private constructor(manifest: Manifest, blob: Blob, start: number) {
    this.manifest = manifest;
    this.blob = blob;
    for (const [path, size] of manifest.files) {
      this.index.set(path.toLowerCase(), [start, size]);
      start += size;
    }
    if (start !== blob.size) throw new Error('Content pack is truncated');
  }
  static async open(blob: Blob): Promise<Pack> {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const len = manifestLength(head);
    return new Pack(manifestIn(await blob.slice(12, 12 + len).text()), blob, 12 + len);
  }
  /** Only the manifest, for when the rest is not at hand. */
  static async peek(bytes: AsyncIterable<Uint8Array>): Promise<Manifest> {
    let head = new Uint8Array(0);
    for await (const b of bytes) {
      const more = new Uint8Array(head.length + b.length);
      more.set(head); more.set(b, head.length);
      head = more;
      if (head.length < 12) continue;
      const len = manifestLength(head);
      if (head.length >= 12 + len) return manifestIn(new TextDecoder().decode(head.subarray(12, 12 + len)));
    }
    throw new Error('Not a content pack');
  }
  static build(manifest: Omit<Manifest, 'files'>, files: { path: string; data: Blob | Uint8Array<ArrayBuffer> }[]): Pack {
    const full: Manifest = { ...manifest, files: files.map((f) => [f.path, f.data instanceof Blob ? f.data.size : f.data.length]) };
    const json = new TextEncoder().encode(JSON.stringify(full));
    const head = new Uint8Array(12);
    head.set(new TextEncoder().encode(MAGIC));
    new DataView(head.buffer).setUint32(8, json.length, true);
    return new Pack(full, new Blob([head, json, ...files.map((f) => f.data)]), 12 + json.length);
  }
  get paths() { return this.manifest.files.map((f) => f[0]); }
  has(path: string) { return this.index.has(path.toLowerCase()); }
  file(path: string): Blob | undefined {
    const e = this.index.get(path.toLowerCase());
    return e && this.blob.slice(e[0], e[0] + e[1]);
  }
  async read(path: string): Promise<ArrayBuffer | undefined> { return this.file(path)?.arrayBuffer(); }
}
