/** Turns whatever the player drops on the page into a flat list of files. */
export interface SourceFile { path: string; size: number; read(): Promise<Blob | Uint8Array<ArrayBuffer>> }

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.?\/+/, '');
/** Skips videos, horns and similar before they are decompressed. */
const useful = (p: string) => /(^|\/)sfx\/(engine(_\d{3,5})?\.(wav|ogg|mp3)|[^/]+\.bank|guids\.txt)$/i.test(p) || /\.(kn5|ini|json|ai|acd|lut|dds|png|jpe?g)$/i.test(p) && !/(^|\/)(extension|sfx|__MACOSX)\//i.test(p);

export async function openArchive(file: File): Promise<SourceFile[]> {
  if (/\.kn5$/i.test(file.name)) return [{ path: file.name, size: file.size, read: async () => file }];
  const sig = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (sig[0] === 0x50 && sig[1] === 0x4b) return openZip(file);
  if ((sig[0] === 0x37 && sig[1] === 0x7a) || (sig[0] === 0x52 && sig[1] === 0x61)) return openWithLibarchive(file);
  throw new Error(`${file.name}: use a .zip, .7z, .rar or .kn5 file, or drop the mod folder itself`);
}

async function openZip(file: File): Promise<SourceFile[]> {
  const { unzip } = await import('fflate');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const entries = await new Promise<Record<string, Uint8Array>>((ok, fail) =>
    unzip(bytes, { filter: (f) => useful(norm(f.name)) }, (err, data) => (err ? fail(new Error(`Could not unzip: ${err.message}`)) : ok(data))));
  return Object.entries(entries).map(([name, data]) => ({ path: norm(name), size: data.length, read: async () => data as Uint8Array<ArrayBuffer> }));
}

async function openWithLibarchive(file: File): Promise<SourceFile[]> {
  const [{ Archive }, worker] = await Promise.all([import('libarchive.js'), import('./libarchive-worker.ts')]);
  Archive.init({ getWorker: worker.create });
  const archive = await Archive.open(file);
  if (await archive.hasEncryptedData()) throw new Error('This archive is password protected');
  const tree = await archive.extractFiles();
  const out: SourceFile[] = [];
  const visit = (node: Record<string, unknown>, dir: string) => {
    for (const [name, v] of Object.entries(node)) {
      if (v instanceof File) { if (useful(norm(dir + name))) out.push({ path: norm(dir + name), size: v.size, read: async () => v }); }
      else if (v && typeof v === 'object') visit(v as Record<string, unknown>, `${dir}${name}/`);
    }
  };
  visit(tree as Record<string, unknown>, '');
  return out;
}

export function fromFileList(files: Iterable<File>): SourceFile[] {
  return [...files].map((f) => ({ path: norm(f.webkitRelativePath || f.name), size: f.size, read: async () => f })).filter((f) => useful(f.path));
}

/** Reads a drop event: loose archives stay separate, folders are walked. Must be called synchronously from the handler. */
export async function fromDrop(dt: DataTransfer): Promise<{ archives: File[]; folder: SourceFile[] }> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry()).filter((e) => e !== null);
  const archives: File[] = [], folder: SourceFile[] = [];
  const toFile = (e: FileSystemEntry) => new Promise<File>((ok, fail) => (e as FileSystemFileEntry).file(ok, fail));
  const visit = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      if (!useful(norm(e.fullPath))) return;
      const f = await toFile(e);
      folder.push({ path: norm(e.fullPath), size: f.size, read: async () => f });
      return;
    }
    const reader = (e as FileSystemDirectoryEntry).createReader();
    for (;;) { // readEntries returns at most 100 at a time
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      await Promise.all(batch.map(visit));
    }
  };
  for (const e of entries) {
    if (e.isFile) archives.push(await toFile(e));
    else await visit(e);
  }
  return { archives, folder };
}
