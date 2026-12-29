import type { TrackChoice } from './protocol.ts';

export const NAME_MIN = 3, NAME_MAX = 20, PASSWORD_MIN = 8, PASSWORD_MAX = 200;
/** Latin letters only: look-alikes from other alphabets would let one driver pose as another. */
const NAME_RE = /^[\p{Script=Latin}\d](?:[\p{Script=Latin}\d_-]| (?! )){1,18}[\p{Script=Latin}\d_-]$/u;
/** The name as it will be shown, or why it cannot be used. */
export function checkName(v: unknown): { name: string } | { problem: string } {
  const name = typeof v === 'string' ? v.normalize('NFKC').trim() : '';
  if (name.length < NAME_MIN || name.length > NAME_MAX) return { problem: `Names have ${NAME_MIN} to ${NAME_MAX} characters` };
  return NAME_RE.test(name) && NAME_RE.test(name.toLowerCase()) ? { name } : { problem: 'Use letters, digits, single spaces, - and _ in the name' };
}
export const checkPassword = (v: unknown) => (typeof v !== 'string' || v.length < PASSWORD_MIN ? `Passwords need at least ${PASSWORD_MIN} characters` : v.length > PASSWORD_MAX ? 'That password is too long' : '');

export interface SignedIn { name: string; token: string }
/** Lap times travel and are stored in whole milliseconds. */
export interface BoardRow { name: string; time: number; car: string; at: number }
export interface Board { rows: BoardRow[]; /** drivers with a time */ total: number; mine: { rank: number; time: number } | null }
/** `cars` are places in the list of cars that comes along. */
export interface TrackRecord { track: string; layout: string; name: string; best: BoardRow; drivers: number; cars: number[] }
/** `more` when there are tracks beyond those listed. */
export interface Records { tracks: TrackRecord[]; cars: string[]; more: boolean }
export type CarRecord = Pick<TrackRecord, 'track' | 'layout' | 'name' | 'best'>;
/** `lap` is where the car went, see `lap.ts`. It is only kept where the time is a record. */
export interface NewTime { track: TrackChoice; time: number; car: string; carKey?: string; lap?: string }
/** The lap behind a record. */
export interface Ghost { name: string; time: number; car: string; carKey: string; lap: string }
export interface TimeSaved { /** false when an earlier lap was as fast */ improved: boolean; rank: number; time: number; /** The same among those who drove this car. */ car: { improved: boolean; rank: number; time: number } }
export const LAP_LIMITS = [5_000, 3_600_000] as const;
export const BOARD_ROWS = 50;
