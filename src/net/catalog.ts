import { effectiveManifest, type CatalogItem } from '../../shared/catalog.ts';
import { Pack, type CarSpecs } from '../ac/pack.ts';
import * as library from '../library.ts';
import { readPack } from './download.ts';
import { apiBase } from './server.ts';

/** The cars and tracks this server offers to everyone. Files are fetched the first time they are used. */
const items = new Map<string, CatalogItem>();
const downloads = new Map<string, { done: Promise<Pack>; watch: Set<(f: number) => void> }>();

/** Keeps the last known list when the server cannot be reached: solo driving works without one. */
export async function load(timeout = 15_000): Promise<void> {
  try {
    const res = await fetch(`${apiBase}/api/catalog`, { signal: AbortSignal.timeout(timeout) });
    const list = res.ok ? ((await res.json()) as CatalogItem[]) : null;
    if (!Array.isArray(list)) return;
    items.clear();
    for (const i of list) items.set(i.key, i);
  } catch { /* offline, or a page hosted without a server */ }
}
export const has = (key: string) => items.has(key);
export function specs(key: string): CarSpecs | undefined { const i = items.get(key); return i && effectiveManifest(i).specs; }
export function entries(kind: 'car' | 'track'): library.Entry[] {
  return [...items.values()].filter((i) => i.manifest.kind === kind)
    .map((i) => ({ key: i.key, manifest: { ...effectiveManifest(i), files: [] }, size: i.size, borrowed: false, addedAt: i.addedAt, shared: true, outlines: i.outlines }));
}
/** Downloads a pack once, however many callers want it. */
export function fetchPack(key: string, progress: (f: number) => void): Promise<Pack> {
  let d = downloads.get(key);
  if (!d) {
    const watch = new Set<(f: number) => void>();
    const run = async () => {
      const tell = (f: number) => watch.forEach((w) => w(f)), through = async () => readPack(await fetch(`${apiBase}/api/catalog/${key}`), key, tell);
      const { url } = await fetch(`${apiBase}/api/catalog-link/${key}`).then((r) => (r.ok ? r.json() : {}), () => ({})) as { url?: string };
      // The bucket may not allow this site yet (CORS), so the server stays as the way round.
      const blob = url ? await fetch(url).then((r) => readPack(r, key, tell)).catch(through) : await through();
      const pack = await Pack.open(blob);
      await library.add(pack, key, true);
      return pack;
    };
    d = { watch, done: run().finally(() => downloads.delete(key)) };
    downloads.set(key, d);
  }
  d.watch.add(progress);
  return d.done;
}
