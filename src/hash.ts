import { sha256 } from '@noble/hashes/sha2.js';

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
