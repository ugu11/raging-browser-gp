import { sha256 } from '@noble/hashes/sha2.js';
import { Pack, type Manifest } from './ac/pack.ts';
import { BUILTIN_CAR, BUILTIN_TRACK, buildBuiltinCar, buildBuiltinTrack, isBuiltin } from './builtin.ts';

/** Imported mods, kept in this browser's IndexedDB and keyed by content hash. */
export interface Entry { key: string; manifest: Manifest; size: number; borrowed: boolean; addedAt: number; usedAt?: number;
  /** Offered by the server to everyone, so it may not be on this computer yet. */
  shared?: boolean; outlines?: Record<string, string> }

let db: Promise<IDBDatabase> | undefined;
const open = () => (db ??= new Promise((ok, fail) => {
  const r = indexedDB.open('raging-browser-gp', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('entries', { keyPath: 'key' }); r.result.createObjectStore('blobs'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
}));
async function tx<T>(mode: IDBTransactionMode, fn: (entries: IDBObjectStore, blobs: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const t = (await open()).transaction(['entries', 'blobs'], mode);
  return new Promise((ok, fail) => {
    const req = fn(t.objectStore('entries'), t.objectStore('blobs'));
    t.oncomplete = () => ok(req ? req.result : undefined);
    t.onabort = t.onerror = () => fail(t.error?.name === 'QuotaExceededError' ? new Error('This browser has no storage left for mods') : t.error);
  });
}

const builtins = new Map<string, Pack>();
function builtin(key: string) {
  let p = builtins.get(key);
  if (!p) builtins.set(key, (p = key === BUILTIN_CAR ? buildBuiltinCar() : buildBuiltinTrack()));
  return p;
}

const hex = (d: Uint8Array) => [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
/** The browser's own hash is several times faster, but needs HTTPS and everything in memory. LAN games over plain http and huge mods use the other. */
export async function hashBlob(blob: Blob): Promise<string> {
  if (globalThis.crypto?.subtle && blob.size < 512 * 1048576) {
    try { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))); } catch { /* not enough memory */ }
  }
  const h = sha256.create();
  for (let o = 0; o < blob.size; o += 4 << 20) h.update(new Uint8Array(await blob.slice(o, o + (4 << 20)).arrayBuffer()));
  return hex(h.digest());
}

/** Falls back to memory when the browser refuses storage (private windows). */
const memory = new Map<string, Pack>();

export async function list(kind: Manifest['kind']): Promise<Entry[]> {
  const key = kind === 'car' ? BUILTIN_CAR : BUILTIN_TRACK, b = builtin(key);
  const stored = ((await tx('readonly', (e) => e.getAll()).catch(() => [])) ?? []) as Entry[];
  for (const [k, p] of memory) if (!stored.some((s) => s.key === k)) stored.push({ key: k, manifest: p.manifest, size: p.blob.size, borrowed: false, addedAt: 0 });
  return [{ key, manifest: b.manifest, size: 0, borrowed: false, addedAt: 0 },
    ...stored.filter((s) => s.manifest.kind === kind && !s.borrowed).sort((x, y) => x.manifest.name.localeCompare(y.manifest.name))];
}
export async function add(pack: Pack, key?: string, borrowed = false): Promise<string> {
  key ??= await hashBlob(pack.blob);
  const known = (await tx('readonly', (e) => e.get(key)).catch(() => undefined)) as Entry | undefined;
  const entry: Entry = { key, manifest: pack.manifest, size: pack.blob.size, borrowed: borrowed && known?.borrowed !== false, addedAt: Date.now() };
  try { await tx('readwrite', (e, b) => { e.put(entry); if (!known) b.put(pack.blob, key); }); }
  catch (e) { memory.set(key, pack); console.warn('Mod kept in memory only', e); }
  void navigator.storage?.persist?.();
  return key;
}
export async function remove(key: string) {
  memory.delete(key);
  await tx('readwrite', (e, b) => { e.delete(key); b.delete(key); }).catch(() => {});
}
export async function get(key: string): Promise<Pack | undefined> {
  if (isBuiltin(key)) return builtin(key);
  if (memory.has(key)) return memory.get(key);
  const blob = (await tx('readonly', (_e, b) => b.get(key)).catch(() => undefined)) as Blob | undefined;
  return blob && Pack.open(blob);
}
/** Remembers that a mod was driven or driven on just now. */
export async function used(key: string) {
  const e = (await tx('readonly', (s) => s.get(key)).catch(() => undefined)) as Entry | undefined;
  if (e) await tx('readwrite', (s) => { s.put({ ...e, usedAt: Date.now() }); }).catch(() => {});
}
const KEEP = 5;
/** Mods from the server and from other players stay for a week after they were last used, and the last few of each kind for good. */
export async function dropOldBorrowed() {
  const all = (((await tx('readonly', (e) => e.getAll()).catch(() => [])) ?? []) as Entry[]).filter((e) => e.borrowed), at = (e: Entry) => e.usedAt ?? e.addedAt;
  for (const kind of ['car', 'track']) {
    const old = all.filter((e) => e.manifest.kind === kind).sort((a, b) => at(b) - at(a)).slice(KEEP);
    for (const e of old) if (Date.now() - at(e) > 7 * 86400_000) await remove(e.key);
  }
}
