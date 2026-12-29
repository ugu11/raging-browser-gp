import '@fontsource/saira-condensed/latin-500.css';
import '@fontsource/saira-condensed/latin-600.css';
import '@fontsource/saira-condensed/latin-700.css';
import './style.css';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { downloadSize, effectiveManifest, SPEC_LIMITS, type CatalogChange, type CatalogItem, type SpecChanges } from '../shared/catalog.ts';
import { fromDrop, fromFileList, openArchive, type SourceFile } from './ac/archive.ts';
import { CLASSES, classOf, type CarClass } from './ac/class.ts';
import { ASPIRATIONS, engineCode, engineName, ENGINES, type EngineSpecs } from './ac/engine.ts';
import { importMods } from './ac/import.ts';
import type { Pack } from './ac/pack.ts';
import { hashBlob } from './library.ts';
import { compress, fetchDirect, sendFile } from './net/download.ts';
import { apiBase } from './net/server.ts';
import { Outline, outlineOf } from './ui/outline.tsx';

const TOKEN = 'rbgp-admin', megabytes = (n: number) => `${Math.max(1, Math.round(n / 1048576))} MB`;
class SignedOut extends Error {}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${apiBase}/api/admin/${path}`, {
    method, headers: { authorization: `Bearer ${sessionStorage.getItem(TOKEN) ?? ''}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }).catch(() => { throw new Error('The server cannot be reached'); });
  return answer<T>(res.status, await res.text(), path);
}
function answer<T>(status: number, text: string, path = ''): T {
  let data: { error?: string } | null = null;
  try { data = JSON.parse(text); } catch { /* not our server */ }
  if (status === 401 && path !== 'login') { sessionStorage.removeItem(TOKEN); throw new SignedOut(data?.error); }
  if (status >= 300 || !data) throw new Error(data?.error ?? `The game server did not answer (${status})`);
  return data as T;
}

/** Whether players can fetch from the bucket themselves. Only a browser on this site can tell. */
async function bucketRefuses(key: string): Promise<boolean> {
  const { url } = await fetch(`${apiBase}/api/catalog-link/${key}`).then((r) => r.json()).catch(() => ({})) as { url?: string | null };
  if (!url) return false;
  const stop = new AbortController();
  try { return !(await fetch(url, { signal: stop.signal })).ok; } catch { return true; } finally { stop.abort(); }
}

function Admin() {
  const [items, setItems] = useState<CatalogItem[] | null>(null), [error, setError] = useState(''), [signedIn, setSignedIn] = useState(!!sessionStorage.getItem(TOKEN));
  const [busy, setBusy] = useState<{ text: string; f?: number } | null>(null), [note, setNote] = useState(''), [dragging, setDragging] = useState(false), [detour, setDetour] = useState(false);
  const working = useRef(false);
  const failed = (e: unknown) => { if (e instanceof SignedOut) { setSignedIn(false); setItems(null); setError('Your session ended. Sign in again.'); } else setNote((e as Error).message); };
  const load = async () => {
    try { setItems(await call<CatalogItem[]>('GET', 'catalog')); setError(''); }
    catch (e) { if (e instanceof SignedOut) failed(e); else setError((e as Error).message); }
  };
  useEffect(() => { if (signedIn) void load(); }, [signedIn]);
  const sample = items?.filter((i) => i.visible).map((i) => i.key).sort()[0];
  useEffect(() => { if (sample) void bucketRefuses(sample).then(setDetour); }, [sample]);
  const put = (item: CatalogItem) => setItems((l) => [...(l ?? []).filter((i) => i.key !== item.key), item]);

  const send = async (key: string, name: string, blob: Blob) => {
    setBusy({ text: `Compressing ${name}` });
    const res = await sendFile(`/api/admin/catalog/${key}`, await compress(blob), { authorization: `Bearer ${sessionStorage.getItem(TOKEN)}` }, (f) => setBusy({ text: `Sending ${name} ${Math.round(f * 100)}%`, f }));
    return answer<CatalogItem>(res.status, res.text);
  };
  /** Mods from before they were stored compressed. */
  const loose = items?.filter((i) => !i.packed) ?? [];
  const compressAll = async () => {
    if (working.current) return;
    working.current = true;
    setNote('');
    const problems: string[] = [], headers = { authorization: `Bearer ${sessionStorage.getItem(TOKEN)}` };
    let before = 0, after = 0;
    for (const [n, i] of loose.entries()) {
      const name = `${effectiveManifest(i).name} (${n + 1} of ${loose.length})`;
      try {
        const { url } = await fetch(`${apiBase}/api/catalog-link/${i.key}`, { headers }).then((r) => r.json()) as { url?: string };
        const blob = await fetchDirect(url, () => fetch(`${apiBase}/api/catalog/${i.key}`, { headers }), i.key, (f) => setBusy({ text: `Fetching ${name} ${Math.round(f * 100)}%`, f }));
        const item = await send(i.key, name, blob);
        put(item);
        before += item.size; after += downloadSize(item);
      } catch (e) { if (e instanceof SignedOut) { failed(e); break; } problems.push(`${name}: ${(e as Error).message}`); }
    }
    working.current = false;
    setBusy(null);
    setNote([after && `Compressed. Players now download ${megabytes(after)} instead of ${megabytes(before)}.`, ...problems].filter(Boolean).join(' '));
  };

  const upload = async (pack: Pack) => {
    const { name } = pack.manifest;
    setBusy({ text: `Checking ${name}` });
    const key = await hashBlob(pack.blob);
    let item = await send(key, name, pack.blob);
    if (pack.manifest.kind === 'track' && !item.outlines) {
      const outlines: Record<string, string> = {};
      for (const l of pack.manifest.layouts ?? []) outlines[l.id] = await outlineOf(pack, l.id).catch(() => '');
      item = await call<CatalogItem>('PATCH', `catalog/${key}`, { outlines });
    }
    put(item);
    return name;
  };
  const add = async (archives: File[], folder: SourceFile[]) => {
    if (working.current) return;
    working.current = true;
    setNote('');
    const added: string[] = [], problems: string[] = [];
    const run = async (label: string, open: () => Promise<SourceFile[]>) => {
      try {
        setBusy({ text: `Opening ${label}` });
        const r = await importMods(await open(), label, (text) => setBusy({ text }));
        problems.push(...r.problems);
        for (const p of r.packs) {
          try { added.push(await upload(p)); }
          catch (e) { if (e instanceof SignedOut) throw e; problems.push(`${p.manifest.name}: ${(e as Error).message}`); }
        }
      } catch (e) { if (e instanceof SignedOut) failed(e); else problems.push((e as Error).message); }
    };
    for (const f of archives) await run(f.name, () => openArchive(f));
    if (folder.length) await run('folder', async () => folder);
    working.current = false;
    setBusy(null);
    setNote([added.length && `Added ${added.join(', ')}.`, ...problems].filter(Boolean).join(' ') || 'No cars or tracks found there');
  };
  const change = async (key: string, c: CatalogChange) => { try { put(await call<CatalogItem>('PATCH', `catalog/${key}`, c)); return true; } catch (e) { failed(e); return false; } };
  const remove = async (key: string) => { try { await call('DELETE', `catalog/${key}`); setItems((l) => l!.filter((i) => i.key !== key)); } catch (e) { failed(e); } };

  useEffect(() => {
    if (!signedIn) return;
    let depth = 0;
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const on: [string, (e: DragEvent) => void][] = [
      ['dragenter', (e) => { if (files(e)) { depth++; setDragging(true); } }],
      ['dragleave', () => { if (--depth <= 0) { depth = 0; setDragging(false); } }],
      ['dragover', (e) => { if (files(e)) e.preventDefault(); }],
      ['drop', (e) => { if (!files(e)) return; e.preventDefault(); depth = 0; setDragging(false); void fromDrop(e.dataTransfer!).then((d) => add(d.archives, d.folder)); }],
      ['beforeunload', (e) => { if (working.current) e.preventDefault(); }],
    ];
    for (const [t, f] of on) addEventListener(t, f as EventListener);
    return () => { for (const [t, f] of on) removeEventListener(t, f as EventListener); };
  }, [signedIn]);

  if (!signedIn) return <Login note={error} done={() => { setError(''); setSignedIn(true); }} />;
  const of = (kind: 'car' | 'track') => (items ?? []).filter((i) => i.manifest.kind === kind).sort((a, b) => effectiveManifest(a).name.localeCompare(effectiveManifest(b).name));
  return <main class="desk">
    <header><h1>Cars and tracks</h1><a href="/">Open the game</a>
      <button class="link" onClick={() => { sessionStorage.removeItem(TOKEN); setItems(null); setSignedIn(false); }}>Sign out</button></header>
    <Picker disabled={!!busy} pick={(files) => void add(files.filter((f) => !f.webkitRelativePath), fromFileList(files.filter((f) => f.webkitRelativePath)))} />
    {busy && <div class="inline" role="status"><p>{busy.text}</p><progress value={busy.f} max={1} /></div>}
    {note && !busy && <p class="inline" role="status">{note}</p>}
    {error && <p class="inline" role="alert">{error} <button class="link" onClick={() => void load()}>Try again</button></p>}
    {loose.length > 0 && !busy && <p class="inline">{loose.length === 1 ? 'One mod is' : `${loose.length} mods are`} stored uncompressed and slow to download. <button class="link" onClick={() => void compressAll()}>Compress now</button></p>}
    {detour && <p class="inline" role="alert">The bucket does not accept downloads from this site, so every mod goes through your server and uses its traffic. Allow this address in the bucket's CORS rules, for the S3-compatible API.</p>}
    {items && (['car', 'track'] as const).map((kind) => <section key={kind}>
      <h2>{kind === 'car' ? 'Cars' : 'Tracks'} <span>{of(kind).length}</span></h2>
      {of(kind).length ? <ul class="mods">{of(kind).map((i) => <Row key={i.key} item={i} change={(c) => change(i.key, c)} remove={() => remove(i.key)} />)}</ul>
        : <p class="hint">{kind === 'car' ? 'No cars added yet. Players still have the Starter GT.' : 'No tracks added yet. Players still have the Starter Raceway.'}</p>}
    </section>)}
    {items && <Drivers failed={failed} />}
    {dragging && <div class="drop"><p>Drop to add for everyone</p></div>}
  </main>;
}

interface DriverInfo { name: string; createdAt: number; times: number }
/** Helps people who forgot their password, and cleans up the leaderboards. */
function Drivers({ failed }: { failed: (e: unknown) => void }) {
  const [on, setOn] = useState(false), [name, setName] = useState(''), [found, setFound] = useState<DriverInfo | null>(null), [password, setPassword] = useState(''), [note, setNote] = useState(''), [sure, setSure] = useState('');
  useEffect(() => { void fetch(`${apiBase}/api/accounts`).then((r) => r.json()).then((r: { enabled?: boolean }) => setOn(r.enabled === true), () => {}); }, []);
  if (!on) return null;
  const run = async (method: string, driver: string, done: string, end = '', body?: unknown) => {
    setSure(''); setNote('');
    try { const d = await call<DriverInfo>(method, `drivers/${encodeURIComponent(driver)}${end}`, body); setFound(done === 'Account deleted' ? null : d); setNote(done); setPassword(''); }
    catch (e) { if (e instanceof SignedOut) failed(e); else { if (method === 'GET') setFound(null); setNote((e as Error).message); } }
  };
  const twice = (id: string, text: string, go: () => void) => <button onBlur={() => setSure('')} onClick={() => (sure === id ? go() : setSure(id))}>{sure === id ? 'Really? Press again' : text}</button>;
  return <section class="driver-tools">
    <h2>Drivers</h2>
    <form onSubmit={(e) => { e.preventDefault(); void run('GET', name, ''); }}><label class="field">Driver name<input value={name} required maxLength={20} onInput={(e) => setName(e.currentTarget.value)} /></label><button>Find</button></form>
    {found && <>
      <p><b>{found.name}</b> joined on {new Date(found.createdAt).toLocaleDateString()} and has times on {found.times} {found.times === 1 ? 'track' : 'tracks'}.</p>
      <form onSubmit={(e) => { e.preventDefault(); void run('PATCH', found.name, 'Password set. Every device is signed out', '', { password }); }}><label class="field">New password<input value={password} required minLength={8} autocomplete="off" onInput={(e) => setPassword(e.currentTarget.value)} /></label><button>Set password</button></form>
      <div class="row">{twice('times', 'Remove all times', () => void run('DELETE', found.name, 'Times removed', '/times'))}{twice('all', 'Delete account', () => void run('DELETE', found.name, 'Account deleted'))}</div>
    </>}
    {note && <p class="inline" role="status">{note}</p>}
  </section>;
}

function Login({ note, done }: { note: string; done: () => void }) {
  const [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    try { sessionStorage.setItem(TOKEN, (await call<{ token: string }>('POST', 'login', { password })).token); done(); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return <main class="login"><h1>Raging Browser GP admin</h1>
    <form onSubmit={submit}>
      <label class="field">Password<input type="password" value={password} required autofocus autocomplete="current-password" onInput={(e) => setPassword(e.currentTarget.value)} /></label>
      {(error || note) && <p class="problem" role="alert">{error || note}</p>}
      <button class="primary wide" disabled={busy}>Sign in</button>
    </form></main>;
}

function Picker({ disabled, pick }: { disabled: boolean; pick: (f: File[]) => void }) {
  const files = useRef<HTMLInputElement>(null), folder = useRef<HTMLInputElement>(null);
  useEffect(() => { folder.current!.webkitdirectory = true; }, []);
  const picked = (e: Event & { currentTarget: HTMLInputElement }) => { const f = [...(e.currentTarget.files ?? [])]; e.currentTarget.value = ''; if (f.length) pick(f); };
  return <div class="import">
    <div><b>Add for everyone</b><p>Drop Assetto Corsa cars or tracks here: .zip, .7z, .rar or an unpacked folder. Players see them straight away and download each one the first time they use it.</p></div>
    <button class="primary" disabled={disabled} onClick={() => files.current!.click()}>Choose files</button><button disabled={disabled} onClick={() => folder.current!.click()}>Choose folder</button>
    <input ref={files} type="file" hidden multiple accept=".zip,.7z,.rar,.kn5" onChange={picked} /><input ref={folder} type="file" hidden onChange={picked} />
  </div>;
}

function Row({ item, change, remove }: { item: CatalogItem; change: (c: CatalogChange) => Promise<boolean>; remove: () => Promise<void> }) {
  const [editing, setEditing] = useState(false), [sure, setSure] = useState(false);
  const m = effectiveManifest(item), s = m.specs, first = m.layouts?.[0]?.id ?? '';
  const about = [s && `${Math.round(s.power / 745.7)} hp, ${Math.round(s.mass)} kg, ${s.drive}, ${Math.round(s.topSpeed * 3.6)} km/h`,
    m.layouts && m.layouts.length > 1 && `${m.layouts.length} layouts`, m.author, megabytes(downloadSize(item))].filter(Boolean).join(', ');
  return <li class={item.visible ? '' : 'off'}>
    {m.kind === 'track' && <Outline id={item.key} layout={first} known={item.outlines?.[first]} />}
    <div class="modname"><b>{m.name}</b><span>{about}</span></div>
    <div class="row">
      <button class="switch" role="switch" aria-checked={item.visible} aria-label={`Show ${m.name} to players`} onClick={() => void change({ visible: !item.visible })}>{item.visible ? 'Visible' : 'Hidden'}</button>
      <button aria-expanded={editing} aria-label={`Edit ${m.name}`} onClick={() => setEditing(!editing)}>Edit</button>
      <button class="link" aria-label={sure ? `Really delete ${m.name}?` : `Delete ${m.name}`} onBlur={() => setSure(false)} onClick={() => (sure ? void remove() : setSure(true))}>{sure ? 'Really delete?' : 'Delete'}</button>
    </div>
    {editing && <Editor item={item} save={async (c) => { if (await change(c)) setEditing(false); }} cancel={() => setEditing(false)} />}
  </li>;
}

/** Fields in the units people use; the catalogue stores SI. */
const FIELDS = [
  { key: 'power', label: 'Power (hp)', unit: 745.7, step: 1 }, { key: 'mass', label: 'Weight (kg)', unit: 1, step: 1 },
  { key: 'topSpeed', label: 'Top speed (km/h)', unit: 1 / 3.6, step: 1 }, { key: 'grip', label: 'Tyre grip', unit: 1, step: 0.01 },
] as const;

function Editor({ item, save, cancel }: { item: CatalogItem; save: (c: CatalogChange) => Promise<void>; cancel: () => void }) {
  const m = item.manifest, own = m.specs, form = useRef<HTMLFormElement>(null);
  const show = (v: number | undefined, unit: number, step: number) => (v === undefined ? '' : String(Math.round(v / unit / step) * step).slice(0, 6));
  const submit = (e: Event) => {
    e.preventDefault();
    const f = new FormData(form.current!), text = (k: string) => String(f.get(k) ?? '').trim();
    const change: CatalogChange = { name: text('name') };
    if (m.kind === 'car') {
      const specs: SpecChanges = {};
      for (const { key, unit } of FIELDS) if (text(key)) specs[key] = Number(text(key)) * unit;
      if (text('drive')) specs.drive = text('drive') as SpecChanges['drive'];
      if (text('class')) specs.class = text('class') as CarClass;
      const kind = ENGINES[text('engine')], aspiration = text('aspiration') as EngineSpecs['aspiration'];
      if (kind || aspiration) specs.engine = { ...(kind && { cylinders: kind.cylinders, layout: kind.layout, flatPlane: !!kind.flatPlane }), ...(aspiration && { aspiration }) };
      change.specs = specs;
    } else change.layoutNames = Object.fromEntries((m.layouts ?? []).map((l) => [l.id, text(`layout:${l.id}`)]));
    void save(change);
  };
  return <form ref={form} class="editor" onSubmit={submit}>
    <label class="field span">Name<input name="name" maxLength={80} defaultValue={item.name ?? ''} placeholder={m.name} /></label>
    {m.kind === 'car' && <>
      {FIELDS.map(({ key, label, unit, step }) => <label key={key} class="field">{label}<input name={key} type="number" step="any" min={Math.ceil((SPEC_LIMITS[key][0] / unit) * 10) / 10} max={Math.floor((SPEC_LIMITS[key][1] / unit) * 10) / 10}
        defaultValue={show(item.specs?.[key], unit, step)} placeholder={show(own?.[key], unit, step) || 'Automatic'} /></label>)}
      <Pick label="Driven wheels" name="drive" value={item.specs?.drive ?? ''} options={[['', own ? `As in the mod (${own.drive})` : 'As in the mod'], ['RWD', 'Rear'], ['FWD', 'Front'], ['AWD', 'All four']]} />
      <Pick label="Type" name="class" value={item.specs?.class ?? (item.specs?.race === undefined ? '' : effectiveManifest(item).specs!.class!)} options={[['', own ? `As in the mod (${CLASSES[classOf(own, m)].label})` : 'As in the mod'], ...Object.entries(CLASSES).map(([k, c]) => [k, c.label] as [string, string])]} />
      <Pick label="Engine sound" name="engine" value={engineCode(item.specs?.engine) ?? ''} options={[['', own?.engine?.layout ? `As in the mod (${engineName({ ...own.engine, aspiration: undefined })})` : 'Automatic'], ...Object.entries(ENGINES).map(([k, e]) => [k, e.label] as [string, string])]} />
      <Pick label="Air intake" name="aspiration" value={item.specs?.engine?.aspiration ?? ''} options={[['', own?.engine?.aspiration ? `As in the mod (${ASPIRATIONS[own.engine.aspiration].toLowerCase()})` : 'Automatic'], ...Object.entries(ASPIRATIONS)]} />
    </>}
    {(m.layouts?.length ?? 0) > 1 && m.layouts!.map((l) => <label key={l.id} class="field">Layout {l.name}<input name={`layout:${l.id}`} maxLength={80} defaultValue={item.layoutNames?.[l.id] ?? ''} placeholder={l.name} /></label>)}
    <p class="hint span">Leave a field empty to use the mod's own value, shown in grey.{m.kind === 'car' && ' Changes apply from the next race.'}</p>
    <div class="row span"><button class="primary">Save</button><button type="button" onClick={cancel}>Cancel</button></div>
  </form>;
}

/** Preact ignores defaultValue on a select, so the option itself carries the choice. */
function Pick({ label, name, value, options }: { label: string; name: string; value: string; options: [string, string][] }) {
  return <label class="field">{label}<select name={name}>{options.map(([v, text]) => <option key={v} value={v} selected={v === value}>{text}</option>)}</select></label>;
}

render(<Admin />, document.getElementById('app')!);
