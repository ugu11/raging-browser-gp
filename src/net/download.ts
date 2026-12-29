import { UPLOAD_CHUNK, type UploadAnswer, type UploadRequest } from '../../shared/upload.ts';
import type { Job, News } from './pack-worker.ts';
import PackWorker from './pack-worker.ts?worker&inline';
import { wsUrl } from './server.ts';

/** One worker per job. Built in, so that a page from before an update does not look for a file that is gone. */
function work(job: Job, progress?: (f: number) => void, signal?: AbortSignal): Promise<Blob> {
  return new Promise<Blob>((ok, fail) => {
    signal?.throwIfAborted();
    const w = new PackWorker(), end = () => { w.terminate(); signal?.removeEventListener('abort', stop); }, stop = () => { end(); fail(signal!.reason); };
    signal?.addEventListener('abort', stop);
    w.onmessage = ({ data: n }: MessageEvent<News>) => {
      if ('progress' in n) return progress?.(n.progress);
      end();
      if ('blob' in n) ok(n.blob); else fail(new Error(n.error));
    };
    w.onerror = (e) => { end(); fail(new Error(e.message || 'Download failed')); };
    w.postMessage(job);
  });
}

/** Mods travel compressed: textures shrink to half, those of many cars to a fifth. */
export const compress = async (blob: Blob) => (typeof CompressionStream === 'undefined' ? blob : work({ blob }));

/** Fetches a pack from the bucket if the server knows a link to it, and otherwise, or when the bucket refuses this site, from the server at `path`. */
export async function fetchDirect(url: string | undefined, path: string, headers: Record<string, string>, key: string, progress: (f: number) => void, signal?: AbortSignal): Promise<Blob> {
  if (url) try { return await work({ url, key }, progress, signal); } catch { signal?.throwIfAborted(); }
  return work({ url: new URL(path, location.href).href, headers, key }, progress, signal);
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
