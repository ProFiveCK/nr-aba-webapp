import type { PublicHealthSession } from './types';

/** Calendar days as YYYY-MM-DD, worked in UTC so no timezone shifts a day. */
const asDate = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const asIso = (date: Date) => date.toISOString().slice(0, 10);

export function addDays(iso: string, days: number) {
  const date = asDate(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return asIso(date);
}

/** 0 Sunday to 6 Saturday, as the server's weekdays. */
export const weekday = (iso: string) => asDate(iso).getUTCDay();

export const WEEKDAYS = [
  { day: 1, short: 'Mon' }, { day: 2, short: 'Tue' }, { day: 3, short: 'Wed' }, { day: 4, short: 'Thu' },
  { day: 5, short: 'Fri' }, { day: 6, short: 'Sat' }, { day: 0, short: 'Sun' },
];

/** The seven days, Monday first, of the week `iso` is in. */
export function weekOf(iso: string) {
  const monday = addDays(iso, -((weekday(iso) + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/** The weeks, Monday first, that cover the month `iso` is in. */
export function monthOf(iso: string) {
  const first = `${iso.slice(0, 7)}-01`;
  const weeks: string[][] = [];
  for (let monday = weekOf(first)[0]; monday.slice(0, 7) <= first.slice(0, 7); monday = addDays(monday, 7)) {
    weeks.push(weekOf(monday));
  }
  return weeks;
}

/** The same day a month on (or back), kept within the shorter month. */
export function addMonths(iso: string, months: number) {
  const [year, month, day] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return asIso(target);
}

export const monthTitle = (iso: string) =>
  asDate(iso).toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export const dayTitle = (iso: string) =>
  asDate(iso).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** 17:00–18:00, or the start alone, or nothing. */
export function sessionTime(session: Pick<PublicHealthSession, 'starts_at' | 'ends_at'>) {
  if (!session.starts_at) return '';
  return session.ends_at ? `${session.starts_at}–${session.ends_at}` : session.starts_at;
}

/** A day's sessions by start time, untimed ones last, then by name. */
export function byTime(a: PublicHealthSession, b: PublicHealthSession) {
  return a.held_on.localeCompare(b.held_on)
    || (a.starts_at ?? '99').localeCompare(b.starts_at ?? '99')
    || a.programme.localeCompare(b.programme);
}
