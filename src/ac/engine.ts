import { characterOf, type CarClass } from './class.ts';

/** What kind of engine a car has, read from the text and data files of a mod. Shapes its sound, and how a turbo responds. */
export interface EngineSpecs {
  /** Rotors for a rotary, 0 for an electric car. */
  cylinders: number;
  layout: 'inline' | 'V' | 'flat' | 'W' | 'rotary' | 'electric';
  /** V8 with evenly firing banks (Ferrari, racing engines) instead of the uneven American burble. */
  flatPlane?: boolean;
  aspiration: 'na' | 'turbo' | 'supercharged';
  /** rpm */
  idle?: number;
}
export type Kind = Pick<EngineSpecs, 'cylinders' | 'layout' | 'flatPlane'>;

/** What the admin page offers. */
export const ENGINES: Record<string, Kind & { label: string }> = {
  I3: { label: '3 cylinders', cylinders: 3, layout: 'inline' }, I4: { label: '4 cylinders', cylinders: 4, layout: 'inline' },
  I5: { label: '5 cylinders', cylinders: 5, layout: 'inline' }, I6: { label: 'Straight six', cylinders: 6, layout: 'inline' },
  F4: { label: 'Flat four', cylinders: 4, layout: 'flat' }, F6: { label: 'Flat six', cylinders: 6, layout: 'flat' },
  V6: { label: 'V6', cylinders: 6, layout: 'V' }, V8: { label: 'V8, cross-plane', cylinders: 8, layout: 'V' },
  V8F: { label: 'V8, flat-plane', cylinders: 8, layout: 'V', flatPlane: true }, V10: { label: 'V10', cylinders: 10, layout: 'V' },
  V12: { label: 'V12', cylinders: 12, layout: 'V' }, R2: { label: 'Rotary', cylinders: 2, layout: 'rotary' },
  EV: { label: 'Electric', cylinders: 0, layout: 'electric' },
};
export const ASPIRATIONS: Record<EngineSpecs['aspiration'], string> = { na: 'Naturally aspirated', turbo: 'Turbo', supercharged: 'Supercharged' };

/** The matching entry of ENGINES, if there is one. */
export const engineCode = (e: Partial<EngineSpecs> | undefined) => (e?.layout ? Object.keys(ENGINES).find((k) => {
  const o = ENGINES[k]!;
  return o.layout === e.layout && o.cylinders === e.cylinders && !!o.flatPlane === !!e.flatPlane;
}) : undefined);
export function engineName(e: Partial<EngineSpecs> | undefined): string {
  if (!e?.layout) return e?.aspiration ? ASPIRATIONS[e.aspiration] : '';
  const code = engineCode(e), name = code ? ENGINES[code]!.label : e.layout === 'rotary' ? `${e.cylinders}-rotor` : `${{ inline: 'Inline ', V: 'V', flat: 'Flat ', W: 'W' }[e.layout as 'V']}${e.cylinders}`;
  return e.aspiration && e.aspiration !== 'na' ? `${name}, ${ASPIRATIONS[e.aspiration].toLowerCase()}` : name;
}

const WORDS: Record<string, number> = { single: 1, one: 1, twin: 2, two: 2, three: 3, triple: 3, four: 4, five: 5, six: 6, eight: 8, ten: 10, twelve: 12, sixteen: 16 };
const count = (s: string) => WORDS[s.toLowerCase()] ?? Number(s);
const N = '(1[0126]|[2-68]|two|three|four|five|six|eight|ten|twelve|sixteen)';

/** Phrases that name an engine. Lower-case text never matches short codes such as I4 or L6. */
const PHRASES: [RegExp, (m: RegExpExecArray) => Partial<Kind> | null][] = [
  [/\bV-?(6|8|10|12|16)(?![\d.])(?![- ]?(?:speed|gear|door|valve))/gi, (m) => ({ layout: 'V', cylinders: +m[1]! })],
  [/\bVR6\b/gi, () => ({ layout: 'V', cylinders: 6 })],
  // V2 and V4 are more often the version of a mod than an engine.
  [/\bV-?(2|4)(?![\d.])(?=[- ]?(?:engine|motor|twin|turbo))/gi, (m) => ({ layout: 'V', cylinders: +m[1]! })],
  [/\bV-?twin\b/gi, () => ({ layout: 'V', cylinders: 2 })],
  [/\bW-?(12|16)(?![\d.])/gi, (m) => ({ layout: 'W', cylinders: +m[1]! })],
  [new RegExp(`\\b(?:flat|boxer|horizontally[- ]opposed)[- ]?${N}\\b`, 'gi'), (m) => ({ layout: 'flat', cylinders: count(m[1]!) })],
  [new RegExp(`\\b${N}[- ]cyl(?:inders?)?\\.?[- ](?:boxer|flat|horizontally)`, 'gi'), (m) => ({ layout: 'flat', cylinders: count(m[1]!) })],
  [/\bH-?([46])\b(?=[- ]?(?:engine|motor|boxer|turbo))/g, (m) => ({ layout: 'flat', cylinders: +m[1]! })],
  [new RegExp(`\\b(?:inline|in-line|straight)[- ]?${N}\\b(?![- ]?(?:speed|gear))`, 'gi'), (m) => ({ layout: 'inline', cylinders: count(m[1]!) })],
  [/\b[IL]-?([3-6])\b(?![- ]?(?:speed|gear))(?!\.\d)/g, (m) => ({ layout: 'inline', cylinders: +m[1]! })],
  [new RegExp(`\\b${N}[- ]?cyl(?:s|\\b|inders?)`, 'gi'), (m) => ({ cylinders: count(m[1]!) })],
  [/\b(two|three|four|twin|triple|[234])[- ]rotor/gi, (m) => ({ layout: 'rotary', cylinders: count(m[1]!) })],
  [/\b(?:13B|20B|R26B)(?=\b|-)/gi, (m) => ({ layout: 'rotary', cylinders: /^2/.test(m[0]) ? 3 : /^R/i.test(m[0]) ? 4 : 2 })],
  [/\b(?:wankel|rotary(?![- ]?(?:gear|sequential|knob|shift|switch)))/gi, () => ({ layout: 'rotary', cylinders: 2 })],
  [/\b(?:all|fully|purely?|100%|battery)[- ]electric\b|\bformula[- ]e\b|\belectric[- ](?:car|vehicle|hypercar|supercar|sports|sedan|saloon|hatch|suv|racer|race|racing)/gi, () => ({ layout: 'electric', cylinders: 0 })],
  [/\b(?:EV|BEV)\b/g, () => ({ layout: 'electric', cylinders: 0 })],
];
/** Text just before an engine name that means it belongs to some other car. */
const OTHER = /(?:unlike|instead of|replac(?:es|ing|ed(?! (?:by|with)))|rivals?|compared|than(?: the| a)?|predecessor'?s?|previous|former|no longer|not a|without|optional|lost its|swapped (?:out )?(?:the|its))\b[^.;,]{0,30}$/i;
const GONE = /^[^.;]{0,20}\b(?:(?:has|have|had|was|is|been|got)\b[^.;]{0,12}\b(?:replaced|removed|swapped)|gives way|made way)/i;
/** Names and series that look like engines but are not. */
const NOISE = /\bV8[- ]?(?:super[- ]?cars?|star\b|thunder\b)|\bBMW\s+i[3-8x]\b|\bi[1-9]0?\b(?=\s*(?:eDrive|xDrive|roadster|concept))|\bmercedes\W+(?:amg\W+)?(?:f1\W+)?W1\d\b/gi;

function phrase(text: string): Partial<Kind> | null {
  text = text.replace(NOISE, ' ');
  const found: { at: number; score: number; kind: Partial<Kind> }[] = [];
  PHRASES.forEach(([re, read]) => {
    for (const m of text.matchAll(re)) {
      const kind = read(m as RegExpExecArray), before = text.slice(Math.max(0, m.index - 45), m.index), after = text.slice(m.index + m[0].length, m.index + m[0].length + 45);
      if (!kind) continue;
      const near = /engine|motor\b|lit(?:re|er)|\d\.\d ?l?\b|\bcc\b|turbo|aspirated|powered|produc|mid-|front-/i.test(before + after) ? 2 : 0;
      found.push({ at: m.index, score: near + (kind.layout ? 1 : 0) - (OTHER.test(before) || GONE.test(after) ? 6 : 0), kind });
    }
  });
  const best = found.filter((f) => f.score > -3).sort((a, b) => b.score - a.score || a.at - b.at)[0];
  if (!best) return null;
  const kind = { ...best.kind };
  // "4 cylinder" next to "boxer" elsewhere in the text.
  if (!kind.layout && /\b(?:boxer|flat[- ]engine|horizontally[- ]opposed)\b/i.test(text)) kind.layout = 'flat';
  kind.layout ??= kind.cylinders! <= 6 ? 'inline' : 'V';
  return kind;
}

const T = 'turbo', S = 'supercharged';
/** Engines people know by code, and cars whose text rarely mentions the engine. First match wins. */
const KNOWN: [RegExp, string, EngineSpecs['aspiration']?][] = [
  [/\b(?:2jz|1jz|rb2[0-9]|b58|n54|n55|s55|s58)/, 'I6', T], [/\b(?:sr20|4g63|2\.0 tf?si|ecoboost 2|k20c|ea888)/, 'I4', T], [/\b(?:ej2[05]|fa20f)/, 'F4', T], [/\bvr38/, 'V6', T],
  [/\b(?:ls[1-9]|lsx|lt[1-5]|coyote|hemi|hellcat|small block|big block)\b/, 'V8'], [/\bs65\b/, 'V8'], [/\b(?:s5[024]|m30)\b/, 'I6'], [/\b(?:f20c|f22c|k2[04]a?|b1[68][bc]?|4a-?ge|s14b\d\d)\b/, 'I4'],
  [/\b(?:taycan|tesla|rimac|model s|roadster ev|e-tron gt|ioniq|leaf|id\.? ?r|nio ep9|porsche mission|bmw i[34x])\b/, 'EV'], [/\bbmw i8\b/, 'I3', T],
  [/\brx-?[378]\b|\b787b?\b/, 'R2'], [/\b718 (?:cayman|boxster)(?! gt)/, 'F4', T], [/\b9(?:11|30|64|91|92|93|96|97)\b.*turbo|\bgt2\b.*rs|\b93[05]\b/, 'F6', T],
  [/\b91[789]\b/, 'V8F'], [/\bcarrera gt\b/, 'V10'], [/\b(?:911|930|964|99[1-7]|cayman|boxster|carrera|rsr)\b/, 'F6'], [/\b(?:944|924)\b/, 'I4'], [/\b928\b/, 'V8'],
  [/\b(?:impreza|wrx|sti)\b/, 'F4', T], [/\b(?:brz|gt-?86|ft-?86|scion fr-?s)\b/, 'F4'],
  [/\b(?:huracan|gallardo|r8|lfa|viper)\b/, 'V10'], [/\b(?:aventador|murcielago|diablo|countach|miura|zonda|huayra|f50|enzo|la ?ferrari|599|812|f12|550|f1 gtr|250 gto|365|testa ?rossa)\b/, 'V12'],
  [/\b(?:f40|488|f8 tributo|sf90)\b/, 'V8F', T], [/\bferrari\b.*\b(?:296|312t?)\b|\bdino\b/, 'V6'], [/\b(?:458|430|f430|360|355|f355|348|328|308)\b/, 'V8F'],
  [/\b(?:mclaren|mp4-?12c|650s|p1|720s|765lt|600lt|570s)\b/, 'V8F', T], [/\b(?:koenigsegg|agera|regera|one:1)\b/, 'V8F', T], [/\b(?:chiron|veyron)\b/, 'V8', T],
  [/\b(?:gt-?r)\b.*\b(?:r35|nismo|gt3)\b|\br35\b/, 'V6', T], [/\b(?:r3[234]|supra)\b/, 'I6', T], [/\b(?:350z|370z)\b/, 'V6'], [/\bnsx\b/, 'V6'],
  [/\b(?:corvette|camaro|mustang|cobra|gt40|charger|challenger|firebird|nascar|stock car|slk 63|c63|sls|amg gt|m3 e9[023]|e9[23])\b/, 'V8'],
  [/\b(?:m5 e60|e60 m5)\b/, 'V10'], [/\bm3 e30|e30 m3\b/, 'I4'], [/\b(?:m[34]|1m|m2|z4)\b.*\b(?:gt4|f8\d|g8\d|turbo)\b|\b1m\b/, 'I6', T], [/\b(?:e36|e46|z3 m|z4)\b/, 'I6'],
  [/\b(?:quattro s1|sport quattro|ur-?quattro|rs3|tt rs)\b/, 'I5', T], [/\b(?:evo(?:lution)?|lancer|delta|integrale|golf gti|golf r|a1 s1|mito|giulietta|4c|megane|fiesta st|yaris gr|abarth)\b/, 'I4', T],
  [/\b(?:mx-?5|miata|elise|exige s1|s2000|civic|integra|ae86|caterham|seven|clio|106|205|fiat 500|mini)\b/, 'I4'], [/\b(?:exige|evora)\b/, 'V6', S],
];

/** Stable number from 0 to 1 for a car, so that similar cars do not sound the same. */
export function seedOf(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507); h ^= h >>> 13;
  return (h >>> 0) / 2 ** 32;
}

type Text = { name?: unknown; tags?: unknown; description?: unknown; class?: unknown; specs?: unknown };
const words = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : Array.isArray(v) ? v.map(words).join(' | ') : v && typeof v === 'object' ? Object.values(v).map(words).join(' | ') : '').slice(0, 20_000).replace(/<[^>]*>/g, ' ');

/** Reads what the mod says; anything it does not say is left out. */
export function readEngine(id: string, ui: Text, data?: Record<string, Record<string, string>>): Partial<EngineSpecs> | undefined {
  const name = words(ui.name), head = `${name} | ${words(ui.tags)}`, body = `${words(ui.description)} | ${words(ui.specs)}`, all = `${head} | ${body}`;
  const known = KNOWN.find(([re]) => re.test(`${name} ${id.replace(/_/g, ' ')}`.toLowerCase()));
  // A bare "electric" can be the steering or half of a hybrid, so it only counts where it describes the car.
  const bare = /(?:^|\| *)(?:electric|ev|bev)(?: car)? *(?:\||$)/i.test(head) || /\belectric\b/i.test(name);
  let kind = phrase(head) ?? (bare && !/hybrid/i.test(all) ? ENGINES.EV! : null) ?? phrase(body) ?? (known ? ENGINES[known[1]]! : null) ?? phrase(words(ui.class));
  if (!kind && /\belectric motors?\b/i.test(body) && !/hybrid|petrol|gasoline|combustion/i.test(body)) kind = ENGINES.EV!;
  if (kind?.layout === 'electric' && /\bhybrid\b/i.test(all) && known && known[1] !== 'EV') kind = ENGINES[known[1]]!;
  const e: Partial<EngineSpecs> = {};
  if (kind) {
    e.cylinders = kind.cylinders!; e.layout = kind.layout!;
    if (e.layout === 'V' && e.cylinders === 8 && (kind.flatPlane || (known && known[1] === 'V8F') || /flat[- ]?plane|\bferrari\b/i.test(all)) && !/cross[- ]?plane/i.test(all)) e.flatPlane = true;
  }
  if (e.layout === 'electric') e.aspiration = 'na';
  else {
    const forced = /\bsupercharge[dr]\b|\bkompressor\b/i, turbo = /(?<!non-|no |without (?:a )?)(?:\b|twin|bi|quad)turbo(?:s|charge[dr]|charging)?\b|\bTF?SI\b|\bTDI\b|\becoboost\b|\bT-?GDI\b/i, na = /\bnaturally[- ]aspirated\b|\batmospheric\b|\bnon[- ]turbo\b|\bN\/A\b/i;
    const says = (t: string) => (forced.test(t) ? S : turbo.test(t) ? T : na.test(t) ? 'na' : undefined);
    const boosted = Object.keys(data ?? {}).some((k) => /^TURBO_\d+$/.test(k)), text = says(head) ?? says(body.replace(/[^.;|]*\b(?:unlike|instead of|predecessor|optional)\b[^.;|]*/gi, ' '));
    // The physics data is the authority on boost; the text only says which kind.
    e.aspiration = boosted ? (text === S || known?.[2] === S ? S : T) : text ?? (data?.ENGINE_DATA ? 'na' : known?.[2]);
    if (!e.aspiration) delete e.aspiration;
  }
  const idle = Number.parseFloat(data?.ENGINE_DATA?.MINIMUM ?? '');
  if (idle >= 300 && idle <= 5000) e.idle = idle;
  return Object.keys(e).length ? e : undefined;
}

export interface CarFigures { mass: number; power: number; maxRpm: number; race?: boolean; class?: CarClass; engine?: Partial<EngineSpecs> }
export interface Engine extends EngineSpecs { idle: number; seed: number }

/** A complete engine for any car. Gaps are filled from its name, then from its figures, always the same way for the same car. */
export function engineOf(id: string, name: string, car: CarFigures): Engine {
  const { race } = characterOf(car), seed = seedOf(id || name), known: Partial<EngineSpecs> = { ...(car.engine?.layout ? {} : readEngine(id, { name })), ...car.engine }, hp = car.power / 745.7;
  let kind: Partial<Kind> = known;
  if (!known.layout || known.cylinders === undefined) {
    const pick = (...codes: string[]) => ENGINES[codes[Math.floor(seed * codes.length) % codes.length]!]!;
    if (car.maxRpm > 14000) kind = pick('V10', 'V12', 'V8F');
    else if (car.maxRpm > 10500) kind = car.mass < 900 ? pick('V8F', 'V10', 'V6') : pick('V10', 'V12');
    else if (car.maxRpm > 9000 && hp > 200) kind = pick('F6', 'V8F', 'I6');
    else if (hp > 620) kind = car.maxRpm < 7000 ? pick('V8', 'V12', 'V8F') : pick('V12', 'V10', 'V8F');
    else if (hp > 400) kind = race ? pick('V8', 'F6', 'V10', 'V8F') : pick('V8', 'V8F', 'F6', 'I6');
    else if (hp > 250) kind = pick('I6', 'V6', 'F6', 'V8');
    else if (hp > 90) kind = pick('I4', 'I4', 'I4', 'F4', 'I5');
    else kind = pick('I4', 'I3', 'I4');
  }
  const layout = kind.layout!, cylinders = kind.cylinders!, electric = layout === 'electric';
  // Lots of power without revs means boost.
  const boost = electric ? 0 : hp / Math.max(1, cylinders * (layout === 'rotary' ? 2 : 1)) / (car.maxRpm / 1000);
  return {
    layout, cylinders, seed, ...(kind.flatPlane ? { flatPlane: true } : {}),
    aspiration: electric ? 'na' : known.aspiration ?? (boost > 10 ? 'turbo' : 'na'),
    idle: Math.min(car.maxRpm * 0.3, Math.max(450, known.idle ?? (race ? 1300 : layout === 'V' && cylinders === 8 && !kind.flatPlane ? 720 : 880) + (seed - 0.5) * 120)),
  };
}
