import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export const HASH = /^[0-9a-f]{64}$/;
/** The most a compressed mod may turn into: enough for any track, too little to fill a player's memory. */
const MAX_UNPACKED = 1024 * 1048576;

/** The bytes of a pack kept at `path`, compressed or not. Packs start with letters, so gzip cannot be mistaken for one. */
export async function unpacked(path: string) {
  const f = await open(path), { buffer } = await f.read(Buffer.alloc(2), 0, 2, 0).finally(() => f.close());
  const file = createReadStream(path);
  if (buffer.readUInt16BE() !== 0x1f8b) return file;
  const out = createGunzip();
  file.on('error', (e) => out.destroy(e));
  out.on('close', () => file.destroy());
  return file.pipe(out);
}

/**
 * Streams an upload to `path`, which only appears once the size and SHA-256 are right. The pack may come compressed;
 * `hash` is always that of the pack itself. Returns the SHA-256 of what was sent.
 */
export async function receiveFile(req: IncomingMessage, path: string, hash: string, declared: number): Promise<string> {
  const part = `${path}.${randomBytes(4).toString('hex')}.part`, sha = createHash('sha256');
  let size = 0;
  const check = new Transform({
    transform(chunk: Buffer, _e, next) {
      size += chunk.length;
      if (size > declared) return next(new Error('too long'));
      sha.update(chunk);
      next(null, chunk);
    },
  });
  try {
    await pipeline(req, check, createWriteStream(part));
    const sent = sha.digest('hex');
    if (sent !== hash) {
      const inner = createHash('sha256');
      let whole = 0;
      await pipeline(await unpacked(part), new Writable({
        write(chunk: Buffer, _e, next) { whole += chunk.length; inner.update(chunk); next(whole > MAX_UNPACKED ? new Error('too large once unpacked') : null); },
      }));
      if (inner.digest('hex') !== hash) throw new Error('checksum mismatch');
    }
    await rename(part, path);
    return sent;
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}
