import { hashBlob } from '../hash.ts';

/** Fetch a pack, or compress one. Away from the page, because whatever draws there holds up every piece of a download. */
export type Job = { url: string; headers?: Record<string, string>; key: string } | { blob: Blob };
export type News = { progress: number } | { blob: Blob } | { error: string };

const tell = (n: News) => postMessage(n);

/** Large pieces become blobs as they fill up, which the browser may keep on disk. */
async function gather(stream: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<Blob> {
  const done: Blob[] = [];
  let parts: Uint8Array<ArrayBuffer>[] = [], size = 0;
  for (const reader = stream.getReader(); ;) {
    const { done: end, value } = await reader.read();
    if (end) return new Blob([...done, ...parts]);
    parts.push(value);
    if ((size += value.length) > 32 << 20) { done.push(new Blob(parts)); parts = []; size = 0; }
  }
}

/** Reads a content pack to the end, unpacking it as it comes in, and refuses it unless it matches its hash. */
async function fetchPack(url: string, headers: Record<string, string> | undefined, key: string): Promise<Blob> {
  const res = await fetch(url, { headers });
  if (!res.ok || !res.body) throw new Error((await res.text()) || `Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 1, reader = res.body.getReader();
  let first: Uint8Array<ArrayBuffer> | undefined = (await reader.read()).value, got = 0, shown = 0;
  const bytes = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(to) {
      const value = first ?? (await reader.read()).value;
      first = undefined;
      if (!value) return to.close();
      got += value.length;
      to.enqueue(value);
      const f = Math.min(1, got / total) * 0.98;
      if (f - shown > 0.02) { shown = f; tell({ progress: f }); }
    },
  });
  const gzipped = first?.[0] === 0x1f && first[1] === 0x8b, blob = await gather(gzipped ? bytes.pipeThrough(new DecompressionStream('gzip')) : bytes);
  if ((await hashBlob(blob)) !== key) throw new Error('A downloaded mod was damaged in transit');
  return blob;
}

onmessage = async ({ data: job }: MessageEvent<Job>) => {
  try { tell({ blob: 'blob' in job ? await gather(job.blob.stream().pipeThrough(new CompressionStream('gzip'))) : await fetchPack(job.url, job.headers, job.key) }); }
  catch (e) { tell({ error: (e as Error).message }); }
};
