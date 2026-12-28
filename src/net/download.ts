import { hashBlob } from '../library.ts';

/** Reads a content pack to the end, reporting progress, and refuses it unless it matches its hash. */
export async function readPack(res: Response, key: string, progress: (f: number) => void): Promise<Blob> {
  if (!res.ok || !res.body) throw new Error((await res.text()) || `Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 1, chunks: Uint8Array<ArrayBuffer>[] = [];
  let got = 0, shown = 0;
  for (const reader = res.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    const f = Math.min(1, got / total) * 0.98;
    if (f - shown > 0.02) { shown = f; progress(f); }
  }
  const blob = new Blob(chunks);
  if ((await hashBlob(blob)) !== key) throw new Error('A downloaded mod was damaged in transit');
  return blob;
}

/** XMLHttpRequest because fetch cannot report upload progress. */
export function sendFile(url: string, blob: Blob, headers: Record<string, string>, progress?: (f: number) => void, signal?: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((ok, fail) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    signal?.addEventListener('abort', () => x.abort());
    if (progress) x.upload.onprogress = (e) => progress(e.loaded / (e.total || 1));
    x.onload = () => ok({ status: x.status, text: x.responseText });
    x.onerror = () => fail(new Error('Upload was interrupted'));
    x.onabort = () => fail(new Error('Upload cancelled'));
    x.send(blob);
  });
}
