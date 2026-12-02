import { useAuth } from '../../contexts/useAuth';
import { formatCurrency } from '../../lib/utils';
import { formatDate } from '../../lib/date';
import type {
  AttendanceTally, PublicHealthIndicator, PublicHealthParticipant, PublicHealthPhase, PublicHealthProgramme, PublicHealthTierCode,
} from './types';

/**
 * Display helpers shared by the Fit for Duty screens and printouts. They only
 * format what the server sends: who is ready, on track or not attending is
 * the server's answer, never recomputed here.
 */

export const LEVELS: PublicHealthTierCode[] = ['LV0', 'LV1', 'LV2', 'LV3'];

/** Who may do what; the server enforces the same split (services/publicHealthAccess.js). */
export function useFitForDutyAccess() {
  const { user } = useAuth();
  const holds = (key: string) => user?.permissions?.[key] === true;
  const isManager = holds('public_health_manage');
  const isViewer = holds('public_health_view');
  return {
    isManager,
    canTakeAttendance: isManager || holds('public_health_assess'),
    /** Register and update participants; also sees bank details, which they enter. */
    canRegister: isManager || holds('public_health_register'),
    canVerify: holds('public_health_verify'),
    /** Sees allowances and pay runs. */
    seesPay: isManager || isViewer,
    /** Sees the dashboard, programmes and progress. */
    seesProgramme: isManager || isViewer || holds('public_health_assess'),
    canManageLogins: holds('public_health_logins'),
  };
}

/** What each objective can be measured by, and whether it is a rate. */
export const INDICATORS: Record<PublicHealthIndicator, { label: string; rate: boolean }> = {
  participants: { label: 'Participants', rate: false },
  participation: { label: 'Participation rate', rate: true },
  attendance: { label: 'Attendance rate', rate: true },
  retention: { label: 'Retention rate', rate: true },
  pass_rate: { label: 'Phase pass rate', rate: true },
  sessions: { label: 'Sessions held', rate: false },
};

/** A rate as 67%, or a dash when there was nothing to count. */
export const rateText = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${value}%`);

/** An indicator's value as it reads: 67% for a rate, 640 for a count. */
export const indicatorText = (indicator: PublicHealthIndicator, value: number | null) =>
  (INDICATORS[indicator].rate ? rateText(value) : value === null ? '—' : String(value));

/** This calendar year in Nauru, the reports' first period. */
export function thisYear() {
  const year = new Intl.DateTimeFormat('en', { timeZone: 'Pacific/Nauru', year: 'numeric' }).format(new Date());
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}

/** The programme categories already in use, for choosing one again. */
export const categoriesOf = (programmes: PublicHealthProgramme[]) =>
  [...new Set(programmes.map((p) => p.category).filter((c): c is string => Boolean(c)))].sort();

/** Why an inactive participant is inactive; null when they are active. */
export function inactiveReason(participant: PublicHealthParticipant) {
  if (participant.status !== 'inactive') return null;
  return participant.inactive_reason === 'deactivated' ? 'Manually deactivated'
    : participant.inactive_reason === 'older_excel_import' ? 'Earlier Excel import'
    : 'No reason recorded';
}

/** "Screened" or "2 pending"; null when there is no screening checklist. */
export function screeningText(screening: PublicHealthParticipant['screening']) {
  if (!screening.total) return null;
  return screening.complete ? 'Screened' : `${screening.pending} pending`;
}

/** "Missing phone, bank details"; null when the registration is complete. */
export function registrationGap(participant: PublicHealthParticipant) {
  return participant.registration_missing.length ? `Missing ${participant.registration_missing.join(', ')}` : null;
}

export function levelClass(level?: string | null) {
  switch (level) {
    case 'LV0': return 'bg-gray-100 text-gray-600 ring-gray-200';
    case 'LV1': return 'bg-teal-50 text-teal-800 ring-teal-200';
    case 'LV2': return 'bg-blue-50 text-blue-800 ring-blue-200';
    case 'LV3': return 'bg-purple-50 text-purple-800 ring-purple-200';
    default: return 'bg-teal-50 text-teal-800 ring-teal-200';
  }
}

/** Formats a BSB as it is typed: digits only, with the dash after three. */
export function formatBsbInput(value: string): string {
  const digits = value.replace(/[^0-9]/g, '').slice(0, 6);
  return digits.length <= 3 ? digits : `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

export const money = (value: number | null | undefined) => formatCurrency(Number(value || 0));

/** What a pay run row pays: the allowance when included, plus any repayment (entryPays on the server). */
export const paysOf = (e: { active: boolean; amount: number | string; repayment?: number | string | null }) =>
  (e.active ? Number(e.amount) : 0) + Number(e.repayment || 0);

/** Where a pay run stands: a draft, or the review of the ABA generated from it. */
export function payRunStatus(p: { status: string; review_stage?: string | null }): { label: string; className: string } {
  if (p.status === 'draft') return { label: 'Draft', className: 'bg-gray-100 text-gray-600' };
  if (p.review_stage === 'approved') return { label: 'Approved', className: 'bg-emerald-50 text-emerald-700' };
  if (p.review_stage === 'rejected') return { label: 'Rejected', className: 'bg-rose-50 text-rose-700' };
  return { label: 'Awaiting review', className: 'bg-amber-50 text-amber-700' };
}

/** Whole years between a date of birth and today. */
export function ageFrom(dateOfBirth: string | null | undefined, today = new Date()): number | null {
  if (!dateOfBirth) return null;
  const [y, m, d] = dateOfBirth.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  let age = today.getFullYear() - y;
  if (today.getMonth() + 1 < m || (today.getMonth() + 1 === m && today.getDate() < d)) age -= 1;
  return age >= 0 ? age : null;
}

/** "3 of 4", or a dash when no sessions were held. */
export function attendedText(t: Pick<AttendanceTally, 'held' | 'attended'>): string {
  return t.held ? `${t.attended} of ${t.held}` : '—';
}

/** Share of the points on offer earned, 0 to 1; null with nothing on offer. */
export function share(t: Pick<AttendanceTally, 'available' | 'earned'>): number | null {
  return t.available ? t.earned / t.available : null;
}

/** Average attendance per session, to one decimal place. */
export const averageText = (p: Pick<PublicHealthProgramme, 'sessions_held' | 'attendances'>) => (p.sessions_held ? (p.attendances / p.sessions_held).toFixed(1) : '—');

export const percentText = (value: number | null) => (value === null ? '—' : `${Math.round(value * 100)}%`);

/** "Phase 2 · 30 Nov – 21 Feb 2027" */
export function phaseText(phase: Pick<PublicHealthPhase, 'number' | 'start' | 'end'>): string {
  return `Phase ${phase.number} · ${formatDate(phase.start)} – ${formatDate(phase.end)}`;
}

/**
 * Whether typed or scanned text is a card code rather than a name. The server
 * decides what the code means; this only routes the text.
 */
export function looksLikeCard(text: string): boolean {
  const t = text.trim();
  if (/^ffd[\s-]*[a-z0-9]{4}[\s-]*[a-z0-9]{4}$/i.test(t)) return true;
  return /^[a-z0-9]{4}[\s-]?[a-z0-9]{4}$/i.test(t) && /\d/.test(t);
}

/** The number in a participant ID however it was typed (FFD-0012, ffd12, 0012), or null. */
export function idNumber(text: string): number | null {
  const match = /^(?:ffd)?[\s-]*(\d{1,9})$/i.exec(text.trim());
  return match ? Number(match[1]) || null : null;
}

/** Whether a participant matches what was typed: ID, name, village, department or reference. */
export function matchesSearch(
  p: { participant_no: number; full_name: string; village?: string | null; department_label?: string | null; external_ref?: string | null; workplace?: string | null; phone?: string | null },
  text: string,
): boolean {
  const term = text.trim().toLowerCase();
  if (!term) return true;
  const number = idNumber(term);
  if (number !== null && /^(ffd|0)/i.test(term)) return p.participant_no === number;
  return number === p.participant_no
    || [p.full_name, p.village, p.department_label, p.external_ref, p.workplace, p.phone].some((v) => v && v.toLowerCase().includes(term));
}

/** A Department Heads entry as listed: "21 · Finance", or "21-03 · Treasury" for a division. */
export function departmentText(d: { department_code: string; division_code?: string | null; name?: string | null }): string {
  const unit = d.division_code && d.division_code !== '00' ? `${d.department_code}-${d.division_code}` : d.department_code;
  return d.name ? `${unit} · ${d.name}` : unit;
}

export const PORTAL_TEXT: Record<'temporary' | 'active', string> = {
  temporary: 'Temporary password issued',
  active: 'Signed in with own password',
};

/** Where participants sign in to see their own record. */
export const portalLink = () => `${window.location.origin}/my-fit-for-duty`;

export const LEVEL_CHANGE_TEXT: Record<string, string> = {
  initial: 'Enrolled',
  import: 'Imported',
  promotion: 'Moved up',
  demotion: 'Moved down',
  manual: 'Level confirmed',
};

export const METHOD_TEXT: Record<'scan' | 'name', string> = { scan: 'Card', name: 'By name' };

export const ABSENCE_TEXT: Record<'absence' | 'medical', string> = { absence: 'Approved absence', medical: 'Medical exemption' };
