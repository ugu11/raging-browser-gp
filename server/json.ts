import type { IncomingMessage } from 'node:http';

export async function readJson(req: IncomingMessage, max = 200_000): Promise<unknown> {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > max) throw new Error('too long'); }
  const v = JSON.parse(text);
  if (!v || typeof v !== 'object') throw new Error('not an object');
  return v;
}
/** Text from outside, without control characters. */
export const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : '');
