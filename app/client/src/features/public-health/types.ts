export type PublicHealthTierCode = 'LV0' | 'LV1' | 'LV2' | 'LV3';

export interface PublicHealthTier {
  id: string;
  code: PublicHealthTierCode;
  label: string;
  /** Paid once per pay run (fortnightly). The column predates that wording. */
  monthly_amount: number;
  sort_order: number;
  description?: string;
}

/** One measure in the catalogue the specialist agrees (weight, waist, blood pressure…). */
export interface PublicHealthKpi {
  id: string;
  code: string;
  label: string;
  unit: string | null;
  decimals: number;
  /** Which way is better; `none` is recorded only (height). */
  direction: 'lower' | 'higher' | 'none';
  healthy_min: number | null;
  healthy_max: number | null;
  /** Accepted entry range, to catch typing mistakes. */
  min_value: number | null;
  max_value: number | null;
  /** Worked out by the server, never typed in. */
  calculation: 'bmi' | null;
  description: string | null;
  active: boolean;
  sort_order: number;
}

export interface MeasuredValue {
  value: number;
  assessed_on: string;
}

export interface PublicHealthGoal {
  id: string;
  participant_id: string;
  kpi_id: string;
  kpi_code: string;
  target_level: PublicHealthTierCode;
  comparator: 'at_most' | 'at_least';
  target_value: number;
  baseline_value: number | null;
  set_on: string;
  due_on: string | null;
  status: 'open' | 'achieved' | 'withdrawn';
  closed_on: string | null;
  notes: string | null;
  /** Worked out by the server from the latest check-in since the goal was set. */
  latest_value: number | null;
  latest_on: string | null;
  met: boolean;
  /** 0 at the baseline, 1 at the target; null with no baseline. */
  progress: number | null;
}

export interface PublicHealthParticipant {
  id: string;
  full_name: string;
  /** Present only for officers; the specialist never receives bank details. */
  bank_bsb?: string | null;
  bank_account?: string | null;
  bank_account_name?: string | null;
  bank_ready: boolean;
  village?: string | null;
  status: 'active' | 'inactive';
  external_ref?: string | null;
  date_of_birth?: string | null;
  sex?: 'female' | 'male' | null;
  phone?: string | null;
  workplace?: string | null;
  emergency_contact?: string | null;
  enrolled_on?: string | null;
  consent_on?: string | null;
  health_notes?: string | null;
  current_level: PublicHealthTierCode;
  level_since?: string | null;
  /** Paid each pay run at the current level. */
  allowance: number;
  last_assessed_on: string | null;
  next_due_on: string | null;
  assessment_count: number;
  check_in_status: 'none' | 'overdue' | 'ok';
  latest: Record<string, MeasuredValue>;
  baseline: Record<string, MeasuredValue>;
  goals: PublicHealthGoal[];
  goals_open: number;
  goals_met: number;
  ready_level: PublicHealthTierCode | null;
  created_at: string;
  updated_at: string;
}

export interface PublicHealthAssessment {
  id: string;
  participant_id: string;
  assessed_on: string;
  assessor: string | null;
  notes: string | null;
  next_due_on: string | null;
  recorded_by: string | null;
  values: Record<string, number>;
  created_at: string;
  updated_at: string;
}

export interface PublicHealthLevelChange {
  id: string;
  level: PublicHealthTierCode;
  effective_from: string;
  effective_to: string | null;
  /** promotion / demotion / manual / initial / import */
  reason: string | null;
  notes: string | null;
  changed_by: string | null;
}

export interface PublicHealthParticipantRecord extends PublicHealthParticipant {
  level_history: PublicHealthLevelChange[];
  assessments: PublicHealthAssessment[];
  all_goals: PublicHealthGoal[];
}

export interface PublicHealthPayPeriod {
  id: string;
  paid_date: string;
  status: 'draft' | 'submitted' | 'approved';
  aba_batch_id?: string | null;
  entry_count?: number;
  active_count?: number;
  /** The latest ABA batch generated from this pay run, and its review. */
  batch_code?: string | null;
  review_stage?: 'submitted' | 'approved' | 'rejected' | null;
  reviewed_at?: string | null;
  review_comments?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicHealthPeriodEntry {
  id: string;
  participant_id: string;
  level: PublicHealthTierCode;
  active: boolean;
  amount: number;
  is_manual_override: boolean;
  full_name: string;
  bank_bsb?: string | null;
  bank_account?: string | null;
  bank_account_name?: string | null;
  bank_ready?: boolean;
  village?: string | null;
}

/** Programme-wide settings. The department code files every pay run's ABA. */
export interface PublicHealthSettings {
  department_code: string | null;
  updated_at?: string | null;
}

export interface PublicHealthReviewItem {
  batch_id: string;
  code: string;
  root_batch_id: string;
  department_code: string | null;
  file_name: string | null;
  pd_number: string | null;
  stage: 'submitted' | 'approved' | 'rejected';
  stage_updated_at: string | null;
  submitted_email: string | null;
  created_at: string;
  transactions?: Record<string, unknown>;
}
