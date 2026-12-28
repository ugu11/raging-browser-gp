import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const HASH = /^[0-9a-f]{64}$/;

/** Streams an upload to `path`, which only appears once the size and SHA-256 are right. */
export async function receiveFile(req: IncomingMessage, path: string, hash: string, declared: number) {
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
    if (sha.digest('hex') !== hash) throw new Error('checksum mismatch');
    await rename(part, path);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}
