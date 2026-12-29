import type { Board, Ghost, NewTime, SignedIn, TimeSaved } from '../../shared/accounts.ts';
import type { TrackChoice } from '../../shared/protocol.ts';
import { apiBase } from './server.ts';

const STORE = 'rbgp-account';
const restore = (): SignedIn | null => { try { const a = JSON.parse(localStorage.getItem(STORE) ?? 'null'); return typeof a?.name === 'string' && typeof a.token === 'string' ? a : null; } catch { return null; } };

export class ApiError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

/** Who is signed in on this browser. The server checks the token with every request. */
export let me = restore();
/** Whether the server has accounts at all. */
export let enabled = !!me;
function set(a: SignedIn | null) {
  me = a;
  try { a ? localStorage.setItem(STORE, JSON.stringify(a)) : localStorage.removeItem(STORE); } catch { /* private window */ }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const used = me, res = await fetch(`${apiBase}/api/${path}`, {
    method, headers: { ...(used && { authorization: `Bearer ${used.token}` }), ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(70_000),
  }).catch(() => { throw new ApiError(0, 'The server cannot be reached'); });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (res.status === 401 && used && me === used) set(null);
  if (!res.ok || !data) throw new ApiError(res.status, data?.error ?? `The game server did not answer (${res.status})`);
  return data;
}

export async function check() { try { enabled = (await call<{ enabled: boolean }>('GET', 'accounts')).enabled === true; } catch { /* asleep or offline: keep what we knew */ } }
export async function create(name: string, password: string) { set(await call<SignedIn>('POST', 'accounts', { name, password })); }
export async function signIn(name: string, password: string) { set(await call<SignedIn>('POST', 'accounts/session', { name, password })); }
/** Works without a connection too; the session then simply runs out. */
export async function signOut() { const gone = call('DELETE', 'accounts/session'); set(null); await gone.catch(() => {}); }
export async function changePassword(password: string, next: string) { set(await call<SignedIn>('PATCH', 'accounts/me', { password, next })); }
export async function close(password: string) { await call('DELETE', 'accounts/me', { password }); set(null); }
const placeOf = (t: TrackChoice, car?: string) => new URLSearchParams({ track: t.key, layout: t.layout, ...(car !== undefined && { car }) });
/** The best laps on a track, or only those driven with one car. */
export const board = (t: TrackChoice, car?: string) => call<Board>('GET', `times?${placeOf(t, car)}`);
/** The lap behind the record, or null where none was kept. */
export const ghost = async (t: TrackChoice, car?: string) => (await call<{ ghost: Ghost | null }>('GET', `ghost?${placeOf(t, car)}`)).ghost;

/** Sends a lap. Free hosts take a minute to wake up, so it does not give up at once. */
export async function addTime(t: NewTime): Promise<TimeSaved> {
  for (let attempt = 1, driver = me?.name; ; attempt++) {
    try { return await call<TimeSaved>('POST', 'times', t); }
    catch (e) {
      // A server from before laps came along with times turns the whole thing away.
      if (e instanceof ApiError && e.status === 400 && t.lap) { t = { ...t, lap: undefined }; continue; }
      if (attempt === 4 || !(e instanceof ApiError) || (e.status && e.status < 500)) throw e;
    }
    await new Promise((r) => setTimeout(r, 5000 * attempt));
    if (me?.name !== driver) throw new ApiError(401, 'Signed out before the lap was saved');
  }
}
