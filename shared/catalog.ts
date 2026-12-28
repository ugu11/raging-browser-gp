import type { CarSpecs, Manifest } from '../src/ac/pack.ts';

/** Cars and tracks the server offers to everyone, managed on the admin page. */
export type SpecChanges = Partial<Pick<CarSpecs, 'power' | 'mass' | 'topSpeed' | 'grip' | 'drive' | 'race' | 'engine'>>;
export interface CatalogItem {
  key: string;
  size: number;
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

/** Allowed values, in the units CarSpecs uses. */
export const SPEC_LIMITS = { power: [20e3, 2000e3], mass: [300, 8000], topSpeed: [20, 140], grip: [0.9, 1.8] } as const;

/** The manifest players see: the original with the admin's changes applied. */
export function effectiveManifest(i: CatalogItem): Omit<Manifest, 'files'> {
  const m = i.manifest;
  return {
    ...m, name: i.name || m.name,
    specs: m.specs && { ...m.specs, ...i.specs, ...(i.specs?.engine && { engine: { ...m.specs.engine, ...i.specs.engine } }) },
    layouts: m.layouts?.map((l) => ({ ...l, name: i.layoutNames?.[l.id] || (m.layouts!.length === 1 && i.name) || l.name })),
  };
}
