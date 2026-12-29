import type { LobbyState } from '../../shared/protocol.ts';
import { Pack } from '../ac/pack.ts';
import { isBuiltin } from '../builtin.ts';
import * as library from '../library.ts';
import * as catalog from './catalog.ts';
import { compress, fetchDirect, sendFile } from './download.ts';
import { apiBase } from './server.ts';

/**
 * Keeps this browser in step with the mods a lobby uses: uploads what only we have, downloads the
 * rest, and verifies every download against its hash.
 */
export class ContentSync {
  /** Overall 0..1 */
  progress = 0;
  uploading = false;
  private have = new Set<string>();
  private busy = new Map<string, { value: number; abort: AbortController }>();
  private confirmed = new Set<string>();
  private wanted = new Set<string>();
  private mine = new Set<string>();
  private auth: () => { code: string; token: string };
  private changed: () => void;
  private rejected: (key: string, message: string) => void;

  constructor(auth: () => { code: string; token: string }, changed: () => void, rejected: (key: string, message: string) => void) {
    this.auth = auth; this.changed = changed; this.rejected = rejected;
  }
  update(state: LobbyState, me: string) {
    const host = state.hostId === me;
    this.wanted = new Set([state.settings.track.key, ...state.players.map((p) => p.car.key)].filter((k) => !isBuiltin(k)));
    this.mine = new Set(state.players.filter((p) => p.id === me).map((p) => p.car.key));
    if (host) this.mine.add(state.settings.track.key);
    for (const [k, b] of this.busy) if (!this.wanted.has(k)) b.abort.abort();
    for (const k of this.wanted) {
      if (this.busy.has(k) || (this.have.has(k) && this.confirmed.has(k))) continue;
      const job = { value: 0, abort: new AbortController() };
      this.busy.set(k, job);
      void this.fetchOrSend(k, job).catch((e) => {
        if (!job.abort.signal.aborted) this.rejected(k, (e as Error).message);
      }).finally(() => { this.busy.delete(k); this.report(); });
    }
    this.report();
  }
  get ready() { return [...this.wanted].every((k) => this.have.has(k)); }
  stop() { for (const b of this.busy.values()) b.abort.abort(); this.wanted.clear(); }

  private report() {
    const keys = [...this.wanted];
    this.progress = keys.length ? keys.reduce((s, k) => s + (this.have.has(k) ? 1 : (this.busy.get(k)?.value ?? 0)), 0) / keys.length : 1;
    this.changed();
  }
  private headers() { const a = this.auth(); return { 'x-lobby': a.code, 'x-token': a.token }; }

  private async fetchOrSend(key: string, job: { value: number; abort: AbortController }) {
    const url = `${apiBase}/api/content/${key}`, { signal } = job.abort;
    const local = await library.get(key);
    if (local) {
      void library.used(key);
      this.have.add(key);
      const head = await fetch(url, { method: 'HEAD', headers: this.headers(), signal });
      // Anyone holding a mod may supply it, but the person who picked it normally does.
      if (head.status === 404 && this.mine.has(key)) {
        this.uploading = true;
        try {
          const r = await sendFile(`/api/content/${key}`, await compress(local.blob), this.headers(), undefined, signal);
          if (r.status >= 300) throw new Error(r.text || `Upload failed (${r.status})`);
        } finally { this.uploading = false; }
      }
      this.confirmed.add(key);
      return;
    }
    if (catalog.has(key)) {
      await catalog.fetchPack(key, (f) => { job.value = f; this.report(); });
      this.have.add(key);
      this.confirmed.add(key);
      return;
    }
    for (;;) {
      const res = await fetch(`${apiBase}/api/content-link/${key}`, { headers: this.headers(), signal });
      if (res.status === 404 || res.status === 403) { // still being uploaded
        await new Promise((r) => setTimeout(r, 1500));
        signal.throwIfAborted();
        continue;
      }
      if (!res.ok) throw new Error((await res.text()) || `Download failed (${res.status})`);
      const blob = await fetchDirect(res.status === 200 ? await res.text() : undefined, () => fetch(url, { headers: this.headers(), signal }), key, (f) => { job.value = f; this.report(); }, signal);
      await library.add(await Pack.open(blob), key, true);
      this.have.add(key);
      this.confirmed.add(key);
      return;
    }
  }
}
