import { UPLOAD_CHUNK, type UploadAnswer, type UploadRequest } from '../../shared/upload.ts';
import { hashBlob } from '../library.ts';
import { wsUrl } from './server.ts';

const gzipped = (d: Uint8Array) => d[0] === 0x1f && d[1] === 0x8b;

/** Mods travel compressed: textures shrink to half, those of many cars to a fifth. */
export async function compress(blob: Blob): Promise<Blob> {
  if (typeof CompressionStream === 'undefined') return blob;
  return new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

/** Reads a content pack to the end, unpacking it as it comes in, and refuses it unless it matches its hash. */
export async function readPack(res: Response, key: string, progress: (f: number) => void): Promise<Blob> {
  if (!res.ok || !res.body) throw new Error((await res.text()) || `Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 1, reader = res.body.getReader(), first = await reader.read();
  let got = 0, shown = 0;
  const bytes = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(to) {
      const { done, value } = got ? await reader.read() : first;
      if (done) return to.close();
      got += value.length;
      to.enqueue(value);
      const f = Math.min(1, got / total) * 0.98;
      if (f - shown > 0.02) { shown = f; progress(f); }
    },
    cancel: (why) => reader.cancel(why),
  });
  // Into a blob directly, which the browser may keep on disk.
  const blob = await new Response(first.value && gzipped(first.value) ? bytes.pipeThrough(new DecompressionStream('gzip')) : bytes).blob();
  if ((await hashBlob(blob)) !== key) throw new Error('A downloaded mod was damaged in transit');
  return blob;
}

/** Fetches a pack from the bucket if the server knows a link to it, and otherwise, or when the bucket refuses this site, through the server. */
export async function fetchDirect(url: string | undefined, through: () => Promise<Response>, key: string, progress: (f: number) => void, signal?: AbortSignal): Promise<Blob> {
  const detour = async () => readPack(await through(), key, progress);
  return url ? fetch(url, { signal }).then((r) => readPack(r, key, progress)).catch(() => { signal?.throwIfAborted(); return detour(); }) : detour();
}

/** Sends a file in pieces over a WebSocket: hosts such as Vercel refuse requests of more than a few MB. */
export function sendFile(path: string, blob: Blob, headers: Record<string, string>, progress?: (f: number) => void, signal?: AbortSignal): Promise<UploadAnswer> {
  return new Promise((ok, fail) => {
    const ws = new WebSocket(wsUrl());
    let over = false;
    const end = (error?: string) => { over = true; ws.close(); if (error) fail(new Error(error)); };
    signal?.addEventListener('abort', () => end('Upload cancelled'));
    ws.onmessage = (e) => { ok(JSON.parse(String(e.data)) as UploadAnswer); end(); };
    ws.onclose = () => { if (!over) end('Upload was interrupted'); };
    ws.onopen = async () => {
      ws.send(JSON.stringify({ t: 'upload', path, size: blob.size, headers } satisfies UploadRequest));
      try {
        for (let at = 0; at < blob.size && !over;) {
          // Read a few MB at a time, and keep little waiting so that the progress shown is what has really left.
          const part = await blob.slice(at, at + 64 * UPLOAD_CHUNK).arrayBuffer();
          for (let o = 0; o < part.byteLength && !over; o += UPLOAD_CHUNK) {
            while (ws.bufferedAmount > 32 * UPLOAD_CHUNK && !over) await new Promise((r) => setTimeout(r, 10));
            if (!over) ws.send(part.slice(o, o + UPLOAD_CHUNK));
            progress?.((at + o) / blob.size);
          }
          at += part.byteLength;
        }
      } catch { if (!over) end('The file could not be read'); }
    };
  });
}
