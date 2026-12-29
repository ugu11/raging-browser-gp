import type { Setup } from './setup.ts';

/** Messages between browser and server. Control traffic is JSON; car state is binary and relayed as-is. */
export const MAX_PLAYERS = 12;
export const CODE_LENGTH = 6;
export const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
export const SEND_HZ = 30;
/** Each penalty for exceeding track limits. */
export const PENALTY_SECONDS = 5;

/** Seconds between two drivers setting off on a rally stage. */
export const RALLY_GAP = 10;

/** `laps`: first to the end of a number of laps. `endurance`: most laps in a set time. `rally`: one at a time against the clock, start to finish. `drift`: points for sliding, the best of a number of runs, each a lap or the whole stage. */
export type Mode = 'laps' | 'endurance' | 'rally' | 'drift';
export const MODES: readonly Mode[] = ['laps', 'endurance', 'rally', 'drift'];
/** The longest endurance race, in minutes. */
export const MAX_MINUTES = 24 * 60;
export const MAX_QUALIFYING = 10;
/** `laps` is also the number of drift runs. `qualifying` is a number of laps, 0 for none. Rally stages and drifting have none. */
export interface Format { mode: Mode; laps: number; minutes: number; qualifying: number }

export type Time = 'day' | 'sunset';
export const TIMES: readonly Time[] = ['day', 'sunset'];
export type Weather = 'clear' | 'overcast' | 'rain';
export const WEATHERS: readonly Weather[] = ['clear', 'overcast', 'rain'];
/** What it looks like outside. It changes nothing about how cars drive. */
export interface Outlook { time: Time; weather: Weather }
/** Whatever is missing or unknown, as from an older browser or server, is a clear day. */
export function outlookOf(v: unknown): Outlook {
  const { time, weather } = (v ?? {}) as Partial<Outlook>;
  return { time: TIMES.includes(time!) ? time! : 'day', weather: WEATHERS.includes(weather!) ? weather! : 'clear' };
}

/** With `setup` the car drives with the new sliding physics; without it as it always did. */
export interface CarChoice { key: string; name: string; skin?: string; setup?: Setup }
export interface TrackChoice { key: string; layout: string; name: string }
export interface Settings extends Format, Outlook { track: TrackChoice; collisions: boolean; limits: boolean }
export interface Player {
  id: string;
  slot: number;
  name: string;
  car: CarChoice;
  ready: boolean;
  connected: boolean;
  /** 0..1 while fetching the lobby's content */
  loading: number;
  /** in the current race */
  racing: boolean;
  /** Fastest valid lap of the current race or qualifying, in seconds. */
  best: number | null;
}
/** `time` includes the penalty. `bestLap` is null when no lap counted. `runs` holds the points of every finished drift run. */
export interface Result { id: string; name: string; car: string; time: number | null; bestLap: number | null; laps: number; penalty: number; runs?: number[] }
export interface LobbyState {
  code: string;
  hostId: string;
  hasPassword: boolean;
  /** `grid` is the pause between qualifying and the race; `results` then holds the qualifying times. */
  phase: 'lobby' | 'race' | 'grid' | 'results';
  /** The cars on track are qualifying. */
  qualifying: boolean;
  /** Goes up every time cars go out on track. */
  heat: number;
  /** Everyone's id in starting order. */
  grid: string[];
  settings: Settings;
  players: Player[];
  /** server time in ms at which the lights go out */
  startAt: number | null;
  results: Result[];
}

export type ClientMessage =
  | { t: 'create'; name: string; car: CarChoice; password?: string }
  | { t: 'join'; code: string; name: string; car: CarChoice; password?: string }
  | { t: 'resume'; code: string; token: string }
  | { t: 'leave' }
  | { t: 'settings'; settings: Settings }
  | { t: 'car'; car: CarChoice }
  | { t: 'ready'; ready: boolean }
  | { t: 'loading'; value: number }
  | { t: 'kick'; id: string }
  | { t: 'start' }
  | { t: 'gridded' }
  /** `best` is left out while every lap was invalid. `penalty` is in seconds and not part of `total`. `runs` is only for drifting: the points of every run so far. */
  | { t: 'lap'; laps: number; best?: number; total: number; finished: boolean; penalty?: number; runs?: number[] }
  | { t: 'back' }
  | { t: 'ping'; at: number };

export type ServerMessage =
  /** `renew`: ms after which this connection is best replaced by a new one, on hosts that end it after a while. */
  | { t: 'joined'; id: string; token: string; state: LobbyState; renew?: number }
  | { t: 'state'; state: LobbyState }
  | { t: 'race' }
  | { t: 'error'; code: 'offline' | 'not-found' | 'password' | 'full' | 'bad-request' | 'slow-down' | 'kicked' | 'expired'; message: string }
  | { t: 'pong'; at: number; now: number };

/*
 * Car state, little-endian, 44 bytes:
 *   f64 server time (ms) | f32x3 position | i16x4 rotation | i16x3 velocity (cm/s) | i8 steer | u8 rpm/80 | u8 flags | u8 gear+1 | f32 race progress | u16 drift points/10
 * The server prefixes each record with the sender's slot and concatenates one tick's records.
 */
export const STATE_BYTES = 44;
export const RECORD_BYTES = STATE_BYTES + 1;

export interface CarState {
  time: number;
  x: number; y: number; z: number;
  qx: number; qy: number; qz: number; qw: number;
  vx: number; vy: number; vz: number;
  steer: number; rpm: number; gear: number;
  braking: boolean; sliding: boolean; throttle: boolean;
  /** has finished the race */
  done?: boolean;
  progress: number;
  /** What the driver would be ranked by now in a drift event. */
  points?: number;
}
const i16 = (v: number) => Math.max(-32767, Math.min(32767, Math.round(v)));

export function encodeState(s: CarState): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(STATE_BYTES));
  v.setFloat64(0, s.time, true);
  v.setFloat32(8, s.x, true); v.setFloat32(12, s.y, true); v.setFloat32(16, s.z, true);
  [s.qx, s.qy, s.qz, s.qw].forEach((q, i) => v.setInt16(20 + i * 2, i16(q * 32767), true));
  [s.vx, s.vy, s.vz].forEach((q, i) => v.setInt16(28 + i * 2, i16(q * 100), true));
  v.setInt8(34, Math.max(-127, Math.min(127, Math.round(s.steer * 127))));
  v.setUint8(35, Math.max(0, Math.min(255, Math.round(s.rpm / 80))));
  v.setUint8(36, (s.braking ? 1 : 0) | (s.sliding ? 2 : 0) | (s.throttle ? 4 : 0) | (s.done ? 8 : 0));
  v.setUint8(37, s.gear + 1);
  v.setFloat32(38, s.progress, true);
  v.setUint16(42, Math.min(65535, Math.round((s.points ?? 0) / 10)), true);
  return v.buffer;
}
export function decodeState(v: DataView, o: number): CarState | null {
  const flags = v.getUint8(o + 36);
  const s: CarState = {
    time: v.getFloat64(o, true),
    x: v.getFloat32(o + 8, true), y: v.getFloat32(o + 12, true), z: v.getFloat32(o + 16, true),
    qx: v.getInt16(o + 20, true) / 32767, qy: v.getInt16(o + 22, true) / 32767, qz: v.getInt16(o + 24, true) / 32767, qw: v.getInt16(o + 26, true) / 32767,
    vx: v.getInt16(o + 28, true) / 100, vy: v.getInt16(o + 30, true) / 100, vz: v.getInt16(o + 32, true) / 100,
    steer: v.getInt8(o + 34) / 127, rpm: v.getUint8(o + 35) * 80, gear: v.getUint8(o + 37) - 1,
    braking: !!(flags & 1), sliding: !!(flags & 2), throttle: !!(flags & 4), done: !!(flags & 8),
    progress: v.getFloat32(o + 38, true), points: v.getUint16(o + 42, true) * 10,
  };
  return Number.isFinite(s.time + s.x + s.y + s.z + s.progress) ? s : null;
}
