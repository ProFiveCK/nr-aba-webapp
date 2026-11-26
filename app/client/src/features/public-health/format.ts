import { useAuth } from '../../contexts/useAuth';
import { formatCurrency } from '../../lib/utils';
import type { PublicHealthGoal, PublicHealthKpi, PublicHealthTierCode } from './types';

/**
 * Display helpers shared by the Fit for Duty screens and printouts. They only
 * format what the server sends: whether a goal is met, a participant ready or
 * a check-in overdue is the server's answer, never recomputed here.
 */

export const LEVELS: PublicHealthTierCode[] = ['LV0', 'LV1', 'LV2', 'LV3'];

/** Who may do what; the server enforces the same split. */
export function useFitForDutyAccess() {
  const { user } = useAuth();
  const isManager = user?.permissions?.public_health_manage === true;
  const isAssessor = user?.permissions?.public_health_assess === true;
  return { isManager, canRecord: isManager || isAssessor };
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

export function formatNumber(kpi: Pick<PublicHealthKpi, 'decimals'>, value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return Number(value).toLocaleString('en-AU', { minimumFractionDigits: kpi.decimals, maximumFractionDigits: kpi.decimals });
}

export function formatValue(kpi: Pick<PublicHealthKpi, 'decimals' | 'unit'>, value: number | null | undefined): string {
  const text = formatNumber(kpi, value);
  return text === '—' || !kpi.unit ? text : `${text} ${kpi.unit}`;
}

/** Below or above the healthy range the specialist set for this measure, if any. */
export function rangeFlag(kpi: PublicHealthKpi, value: number | null | undefined): 'below' | 'above' | null {
  if (value === null || value === undefined) return null;
  if (kpi.healthy_min !== null && value < kpi.healthy_min) return 'below';
  if (kpi.healthy_max !== null && value > kpi.healthy_max) return 'above';
  return null;
}

export function healthyRangeText(kpi: PublicHealthKpi): string {
  const { healthy_min: min, healthy_max: max } = kpi;
  if (min !== null && max !== null) return `${formatNumber(kpi, min)}–${formatValue(kpi, max)}`;
  if (max !== null) return `up to ${formatValue(kpi, max)}`;
  if (min !== null) return `at least ${formatValue(kpi, min)}`;
  return '';
}

/**
 * The change from one value to another, and whether it is for the better.
 * `better` is null when the measure has no better direction or nothing moved.
 */
export function change(kpi: PublicHealthKpi, from: number | null | undefined, to: number | null | undefined) {
  if (from === null || from === undefined || to === null || to === undefined) return null;
  const delta = Number(to) - Number(from);
  const rounded = Number(delta.toFixed(kpi.decimals));
  const better = rounded === 0 || kpi.direction === 'none' ? null : (kpi.direction === 'lower') === rounded < 0;
  const sign = rounded > 0 ? '+' : rounded < 0 ? '−' : '±';
  return { delta: rounded, better, text: `${sign}${formatValue(kpi, Math.abs(rounded))}` };
}

export function goalText(goal: Pick<PublicHealthGoal, 'comparator' | 'target_value'>, kpi?: PublicHealthKpi) {
  const target = kpi ? formatValue(kpi, goal.target_value) : String(goal.target_value);
  return `${goal.comparator === 'at_most' ? 'at most' : 'at least'} ${target}`;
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

export const kpiByCode = (kpis: PublicHealthKpi[]) => new Map(kpis.map((kpi) => [kpi.code, kpi]));

/** Measures a check-in form asks for: active and typed in (BMI is worked out). */
export const enteredKpis = (kpis: PublicHealthKpi[]) => kpis.filter((kpi) => kpi.active && !kpi.calculation);

export const CHECK_IN_STATUS_TEXT: Record<'none' | 'overdue' | 'ok', string> = {
  none: 'No check-in yet',
  overdue: 'Check-in overdue',
  ok: 'Up to date',
};

export const LEVEL_CHANGE_TEXT: Record<string, string> = {
  initial: 'Enrolled',
  import: 'Imported',
  promotion: 'Moved up',
  demotion: 'Moved down',
  manual: 'Level confirmed',
};
