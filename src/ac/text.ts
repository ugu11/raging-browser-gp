/** Tolerant readers for the text files found in mods. */

export function decodeText(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b).replace(/^\ufeff/, ''); }
  catch { return new TextDecoder('windows-1252').decode(b); }
}

/** ui_car.json / ui_track.json are often invalid JSON: raw newlines in strings, trailing commas. */
export function parseLooseJson(text: string): Record<string, any> {
  let out = '', inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && inString) { out += c + (text[++i] ?? ''); continue; }
    if (c === '"') inString = !inString;
    if (inString && c < ' ') { out += c === '\n' ? '\\n' : ' '; continue; }
    if (!inString && c === ',' && /^\s*[}\]]/.test(text.slice(i + 1, i + 200))) continue;
    out += c;
  }
  try {
    const v = JSON.parse(out);
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

export type Ini = Record<string, Record<string, string>>;
export function parseIni(text: string): Ini {
  const out: Ini = {};
  let section: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(;|\/\/).*$/, '').trim();
    const head = /^\[(.+?)\]/.exec(line);
    if (head) { section = out[head[1]!.toUpperCase()] ??= {}; continue; }
    const eq = line.indexOf('=');
    if (eq > 0) section[line.slice(0, eq).trim().toUpperCase()] = line.slice(eq + 1).trim();
  }
  return out;
}
/** A .lut file: `x|y` on each line, by rising x. */
export function parseLut(text: string): [number, number][] {
  return text.split(/\r?\n/).map((l) => l.replace(/(;|#|\/\/).*$/, '').split('|').map((v) => parseFloat(v)))
    .filter((p): p is [number, number] => p.length === 2 && p.every(Number.isFinite)).sort((a, b) => a[0] - b[0]);
}
/** Value of a table at x, level beyond its ends. */
export function lookUp(table: [number, number][], x: number) {
  const i = table.findIndex((p) => p[0] >= x);
  if (i < 0) return table.at(-1)?.[1] ?? 0;
  if (!i) return table[0]![1];
  const [x0, y0] = table[i - 1]!, [x1, y1] = table[i]!;
  return y0 + ((y1 - y0) * (x - x0)) / Math.max(1e-9, x1 - x0);
}
/** First number in a value such as "420 bhp" or "1,250kg*". */
export function num(v: unknown): number | undefined {
  const m = /-?\d[\d.,]*/.exec(String(v ?? ''));
  if (!m) return undefined;
  const n = parseFloat(m[0].replace(/,(?=\d{3}\b)/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
}
export const vec = (v: string | undefined) => (v ?? '').split(',').map((s) => parseFloat(s) || 0);
