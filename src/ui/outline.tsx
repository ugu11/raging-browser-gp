import { useEffect, useState } from 'preact/hooks';
import { parseAiLine } from '../ac/ailine.ts';
import { resolveLayout } from '../ac/import.ts';
import type { Pack } from '../ac/pack.ts';
import * as library from '../library.ts';

/** Track shape from the AI line, as an SVG path in a 64 unit box. */
export async function outlineOf(pack: Pack, layout: string): Promise<string> {
  const { ai } = await resolveLayout(pack, layout);
  if (!ai) return '';
  const { x, z } = parseAiLine(ai), step = Math.max(1, Math.floor(x.length / 160));
  const minX = Math.min(...x), maxX = Math.max(...x), minZ = Math.min(...z), maxZ = Math.max(...z), k = 52 / Math.max(maxX - minX, maxZ - minZ, 1);
  let d = '';
  for (let i = 0; i < x.length; i += step) d += `${d ? 'L' : 'M'}${(32 - (x[i]! - (minX + maxX) / 2) * k).toFixed(1)} ${(32 - (z[i]! - (minZ + maxZ) / 2) * k).toFixed(1)}`;
  return `${d}Z`;
}
const shapes = new Map<string, Promise<string>>();
export function Outline({ id, layout, known }: { id: string; layout: string; known?: string }) {
  const [d, setD] = useState('');
  useEffect(() => {
    if (known) return;
    const key = `${id}|${layout}`;
    let live = true, p = shapes.get(key);
    if (!p) shapes.set(key, (p = library.get(id).then((pack) => (pack ? outlineOf(pack, layout) : '')).catch(() => '')));
    void p.then((v) => { if (!v) shapes.delete(key); if (live) setD(v); });
    return () => { live = false; };
  }, [id, layout, known]);
  const path = known || d;
  return <svg class="outline" viewBox="0 0 64 64" aria-hidden="true">{path && <path d={path} />}</svg>;
}
