import { sha256 } from '@noble/hashes/sha2.js';
import { Pack, type Manifest } from './ac/pack.ts';
import { BUILTIN_CAR, BUILTIN_TRACK, buildBuiltinCar, buildBuiltinTrack, isBuiltin } from './builtin.ts';

/** Imported mods, kept in this browser's IndexedDB and keyed by content hash. */
export interface Entry { key: string; manifest: Manifest; size: number; borrowed: boolean; addedAt: number;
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

/** SubtleCrypto needs HTTPS, so plain-http LAN games use the JS hash. It also streams, which keeps memory flat. */
export async function hashBlob(blob: Blob): Promise<string> {
  const h = sha256.create();
  for (let o = 0; o < blob.size; o += 4 << 20) h.update(new Uint8Array(await blob.slice(o, o + (4 << 20)).arrayBuffer()));
  return [...h.digest()].map((b) => b.toString(16).padStart(2, '0')).join('');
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
/** Other players' mods are cached for quick rematches, then dropped after a week. */
export async function dropOldBorrowed() {
  const all = ((await tx('readonly', (e) => e.getAll()).catch(() => [])) ?? []) as Entry[];
  for (const e of all) if (e.borrowed && Date.now() - e.addedAt > 7 * 86400_000) await remove(e.key);
}
