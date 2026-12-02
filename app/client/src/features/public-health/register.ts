import { attendedText } from './format';
import type { PublicHealthAttendee, PublicHealthScanResult } from './types';

export const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });

/** The register with `rows` added or brought up to date, latest arrival first. */
export function mergeRegister(current: PublicHealthAttendee[], rows: PublicHealthAttendee[]): PublicHealthAttendee[] {
  const byId = new Map(current.map((row) => [row.participant_id, row]));
  for (const row of rows) byId.set(row.participant_id, row);
  return [...byId.values()].sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
}

/**
 * Whether a register built up from changes agrees with the server's counts.
 * When it does not, something was missed (someone taken off, a scan sent
 * late from a phone that was offline) and the whole register is fetched.
 */
export function registerMatches(rows: PublicHealthAttendee[], counts: { attended: number; checked_out: number }): boolean {
  return rows.length === counts.attended && rows.filter((row) => row.checked_out_at).length === counts.checked_out;
}

export interface ScanMessage {
  tone: 'good' | 'warn' | 'bad';
  title: string;
  detail?: string;
  ready?: string | null;
}

/** What the door shows after a scan. */
export function scanMessage(r: PublicHealthScanResult): ScanMessage {
  const p = r.participant;
  const standing = `${p.participant_code} · ${p.current_level} · Phase ${p.phase.number}: ${attendedText(p.phase)}`;
  switch (r.result) {
    case 'recorded':
      return { tone: 'good', title: p.full_name, detail: standing, ready: p.ready_level };
    case 'checked_out':
      return { tone: 'good', title: `${p.full_name} checked out`, detail: standing, ready: p.ready_level };
    default:
      return {
        tone: 'warn',
        title: r.entry?.checked_out_at ? `${p.full_name} has checked out` : `${p.full_name} is already in`,
        detail: `${standing}${r.recorded_at ? ` · in at ${timeOf(r.recorded_at)}` : ''}`,
        ready: p.ready_level,
      };
  }
}
