import { classOf } from '../src/ac/class.ts';
import type { CarSpecs, Manifest } from '../src/ac/pack.ts';

/** Cars and tracks the server offers to everyone, managed on the admin page. */
export type SpecChanges = Partial<Pick<CarSpecs, 'power' | 'mass' | 'topSpeed' | 'grip' | 'drive' | 'class' | 'race' | 'engine'>>;
export interface CatalogItem {
  key: string;
  size: number;
  /** Bytes to download, for mods stored compressed. Those added before that was possible have none. */
  packed?: number;
  /** As imported, without the file list. */
  manifest: Omit<Manifest, 'files'>;
  visible: boolean;
  addedAt: number;
  /** Everything below overrides the mod's own data. */
  name?: string;
  specs?: SpecChanges;
  layoutNames?: Record<string, string>;
  /** SVG path per layout, so the list can show a track before it is downloaded. */
  outlines?: Record<string, string>;
}
export type CatalogChange = Pick<Partial<CatalogItem>, 'visible' | 'name' | 'specs' | 'layoutNames' | 'outlines'>;

export const downloadSize = (i: CatalogItem) => i.packed ?? i.size;

/** Allowed values, in the units CarSpecs uses. */
export const SPEC_LIMITS = { power: [20e3, 2000e3], mass: [300, 8000], topSpeed: [20, 140], grip: [0.9, 1.8] } as const;

/** The manifest players see: the original with the admin's changes applied. */
export function effectiveManifest(i: CatalogItem): Omit<Manifest, 'files'> {
  const m = i.manifest, s = i.specs;
  // From the mod's own weight and power, so that retuning a car does not turn it into another kind. Edits made before there were classes say `race`.
  const kind = m.specs && (s?.class ?? classOf({ ...m.specs, ...(s?.race !== undefined && { race: s.race, class: undefined }) }, { id: m.id, name: m.name }));
  return {
    ...m, name: i.name || m.name,
    specs: m.specs && { ...m.specs, ...s, ...(s?.engine && { engine: { ...m.specs.engine, ...s.engine } }), class: kind },
    layouts: m.layouts?.map((l) => ({ ...l, name: i.layoutNames?.[l.id] || (m.layouts!.length === 1 && i.name) || l.name })),
  };
}
