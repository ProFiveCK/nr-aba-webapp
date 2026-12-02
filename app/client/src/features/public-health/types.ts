export type PublicHealthTierCode = 'LV0' | 'LV1' | 'LV2' | 'LV3';

export interface PublicHealthTier {
  id: string;
  code: PublicHealthTierCode;
  label: string;
  /** Paid once per pay run (fortnightly). The column predates that wording. */
  monthly_amount: number;
  /** A completed phase of this many weeks with this share of the points on offer earns the next level. */
  phase_weeks: number;
  attendance_percent: number;
  sort_order: number;
  description?: string;
}

/** A programme people attend: a walking group, a cooking class. */
export interface PublicHealthProgramme {
  id: string;
  name: string;
  category: string | null;
  schedule: string | null;
  location: string | null;
  /** Points one attendance earns. */
  points: number;
  /** Whether people check out as well as in. */
  checkout: boolean;
  active: boolean;
  /** Sessions somebody attended. */
  sessions_held: number;
  last_held_on: string | null;
  attendances: number;
  created_at: string;
  updated_at: string;
}

/** Someone on a session's register. */
export interface PublicHealthAttendee {
  participant_id: string;
  participant_code: string;
  full_name: string;
  external_ref: string | null;
  village: string | null;
  status: 'active' | 'inactive';
  current_level: PublicHealthTierCode;
  method: 'scan' | 'name';
  recorded_at: string;
  recorded_by: string | null;
  checked_out_at: string | null;
}

export interface PublicHealthSession {
  id: string;
  programme_id: string;
  programme: string;
  category: string | null;
  /** The session's venue, or the programme's. */
  location: string | null;
  schedule: string | null;
  held_on: string;
  /** hh:mm, when planned. */
  starts_at: string | null;
  ends_at: string | null;
  officer: string | null;
  instructor: string | null;
  capacity: number | null;
  /** How many people it should have. */
  target: number | null;
  /** On the calendar, rather than only opened at the door. */
  planned: boolean;
  cancelled_at: string | null;
  cancel_reason: string | null;
  cancelled_by: string | null;
  points: number;
  /** Kept from the programme when the session opened. */
  checkout: boolean;
  attended: number;
  checked_out: number;
  opened_by: string | null;
  created_at: string;
  /** Present on a single session. */
  attendance?: PublicHealthAttendee[];
}

/** Attendance against what was on offer, between two dates. */
export interface AttendanceTally {
  held: number;
  attended: number;
  /** Points on offer and points earned. */
  available: number;
  earned: number;
  /** Sessions missed on days of an approved absence or medical exemption: not counted. */
  excused: number;
}

export interface PublicHealthPhase extends AttendanceTally {
  number: number;
  start: string;
  end: string;
}

export interface PublicHealthCurrentPhase extends PublicHealthPhase {
  /** Nothing missed that the rule needs, so far. */
  on_track: boolean;
  /** The share of points on offer this level needs. */
  percent: number;
  /** Points still to earn to reach that share of the points on offer so far. */
  needed: number;
}

export interface PublicHealthCompletedPhase extends PublicHealthPhase {
  met: boolean;
}

export interface PublicHealthParticipant {
  id: string;
  /** FFD-0001, assigned at registration. */
  participant_no: number;
  participant_code: string;
  full_name: string;
  /** Present only for officers; attendance staff never receive bank details. */
  bank_bsb?: string | null;
  bank_account?: string | null;
  bank_account_name?: string | null;
  bank_ready: boolean;
  /** What the registration is missing, from the server's one rule; empty when complete. */
  registration_missing: string[];
  /** Against the current screening checklist; never complete without one. */
  screening: PublicHealthScreening;
  /** What stops a move up from LV0: registration details, then 'screening'. Empty when verified. */
  verification_missing: string[];
  village?: string | null;
  status: 'active' | 'inactive';
  inactive_reason?: 'deactivated' | 'older_excel_import' | 'not_recorded' | null;
  /** The day they left, when known. */
  withdrawn_on?: string | null;
  /** Why they left; officers only. */
  withdrawal_reason?: string | null;
  external_ref?: string | null;
  date_of_birth?: string | null;
  sex?: 'female' | 'male' | null;
  phone?: string | null;
  email?: string | null;
  job_title?: string | null;
  workplace?: string | null;
  emergency_contact?: string | null;
  emergency_contact_name?: string | null;
  emergency_contact_phone?: string | null;
  enrolled_on?: string | null;
  consent_on?: string | null;
  /** From Administration > Department Heads. */
  department_profile_id?: string | null;
  department_label: string | null;
  /** Portal sign-in (officers only): none yet, a temporary password not yet replaced, or their own. */
  portal?: 'temporary' | 'active' | null;
  portal_last_login_at?: string | null;
  /** Held in the card's QR code: FFD-K7QM-2XPA. */
  card: string | null;
  card_issued_on?: string | null;
  current_level: PublicHealthTierCode;
  level_since?: string | null;
  /** Paid each pay run at the current level. */
  allowance: number;
  /** Why their payment is held, for those who see pay; null when it is not. */
  payment_hold?: string | null;
  payment_held_on?: string | null;
  last_attended_on: string | null;
  sessions_attended_total: number;
  /** Worked out by the server from attendance and the programme settings. */
  phase: PublicHealthCurrentPhase;
  completed_phases: PublicHealthCompletedPhase[];
  ready_level: PublicHealthTierCode | null;
  /** The last 14 days. */
  recent: AttendanceTally;
  not_attending: boolean;
  /** Since joining. */
  overall: AttendanceTally;
  created_at: string;
  updated_at: string;
}

/** Someone who can be checked in, as every device at the door has them. */
export type PublicHealthPersonAtDoor = Pick<PublicHealthParticipant,
  'id' | 'participant_no' | 'participant_code' | 'full_name' | 'village' | 'department_label' | 'external_ref' | 'workplace' | 'phone'
  | 'card' | 'current_level' | 'status'>;

export interface PublicHealthAttendanceMark {
  session_id: string;
  held_on: string;
  points: number;
  programme_id: string;
  programme: string;
  method: 'scan' | 'name';
  recorded_at: string;
  recorded_by: string | null;
  checked_out_at: string | null;
}

/** An approved absence or medical exemption, approved by the officer who recorded it. */
export interface PublicHealthAbsence {
  id: string;
  kind: 'absence' | 'medical';
  starts_on: string;
  ends_on: string;
  reason: string;
  approved_by: string | null;
  approved_at: string;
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
  attendance: PublicHealthAttendanceMark[];
  /** Sessions held so far this phase that they did not come to. */
  phase_missed: { session_id: string; held_on: string; programme: string }[];
  /** Every item on the current screening checklist, in order. */
  screening_checks: PublicHealthScreeningCheck[];
  absences: PublicHealthAbsence[];
  /** Every pay run they are in, newest first, for those who see pay. */
  payments?: PublicHealthPayment[];
}

/** One pay run's payment to a participant, or why there was none. */
export interface PublicHealthPayment {
  period_id: string;
  paid_date: string;
  status: PublicHealthPayPeriod['status'];
  review_stage: PublicHealthPayPeriod['review_stage'];
  level: PublicHealthTierCode;
  active: boolean;
  amount: number;
  repayment: number;
  /** The allowance when included, plus any repayment. */
  pays: number;
  hold_reason: string | null;
  no_attendance: boolean;
  returned_on: string | null;
  returned_reason: string | null;
  repaid_on: string | null;
}

/** A participant listed as a possible duplicate. */
export interface PublicHealthDuplicateMember {
  id: string;
  participant_code: string;
  full_name: string;
  status: 'active' | 'inactive';
}

/** Someone a registration being typed may duplicate, and what they share. */
export interface PublicHealthDuplicateMatch extends PublicHealthDuplicateMember {
  reason: string;
}

/** Participants sharing a name and date of birth, a phone or a bank account. */
export interface PublicHealthDuplicateGroup {
  key: string;
  reason: string;
  participants: PublicHealthDuplicateMember[];
}

export interface PublicHealthScreening {
  total: number;
  pending: number;
  complete: boolean;
}

export type PublicHealthScreeningStatus = 'completed' | 'not_applicable' | 'pending';

/** One checklist item for one participant: its status, the day it was done and who verified it. No results. */
export interface PublicHealthScreeningCheck {
  item_id: string;
  name: string;
  status: PublicHealthScreeningStatus;
  completed_on: string | null;
  verified_by: string | null;
  verified_at: string | null;
}

export interface PublicHealthScreeningItem {
  id: string;
  name: string;
}

/** What the door sees after a scan: this person's line on the register and the counts, not the whole register. */
export interface PublicHealthScanResult {
  result: 'recorded' | 'already' | 'checked_out';
  /** When they came in, if before this scan. */
  recorded_at: string | null;
  participant: Pick<PublicHealthParticipant, 'id' | 'full_name' | 'participant_code' | 'department_label' | 'village' | 'current_level' | 'card' | 'phase' | 'ready_level'>;
  entry: PublicHealthAttendee | null;
  attended: number;
  checked_out: number;
}

/** What changed on a register since a device last asked. */
export interface PublicHealthRegisterChanges {
  now: string;
  attended: number;
  checked_out: number;
  attendance: PublicHealthAttendee[];
}

export interface PublicHealthPayPeriod {
  id: string;
  paid_date: string;
  status: 'draft' | 'submitted' | 'approved';
  aba_batch_id?: string | null;
  can_delete?: boolean;
  entry_count?: number;
  active_count?: number;
  /** The latest ABA batch generated from this pay run, and its review. */
  batch_code?: string | null;
  review_stage?: 'submitted' | 'approved' | 'rejected' | null;
  reviewed_at?: string | null;
  review_comments?: string | null;
  created_at: string;
  updated_at: string;
  /** With one pay run: the run before it, and who it pays differently. */
  previous?: { id: string; paid_date: string } | null;
  changes?: PublicHealthPayChange[];
}

/** Someone paid differently from the run before: before_level null when they were not in it, after_level null when they left. */
export interface PublicHealthPayChange {
  participant_id: string;
  participant_code: string;
  full_name: string;
  before_level: PublicHealthTierCode | null;
  before_amount: number;
  after_level: PublicHealthTierCode | null;
  after_amount: number;
}

/** What allowances will cost: participants at each level now, and that mix scaled to the expected number. */
export interface PublicHealthProjection {
  target: number;
  year_end: string;
  pay_dates_left: number;
  levels: { code: PublicHealthTierCode; allowance: number; participants: number; at_target: number }[];
}

export interface PublicHealthPeriodEntry {
  id: string;
  participant_id: string;
  level: PublicHealthTierCode;
  active: boolean;
  amount: number;
  is_manual_override: boolean;
  /** Attendance in the 14 days before the pay date. */
  sessions_held: number | null;
  sessions_attended: number | null;
  no_attendance: boolean;
  hold_reason: string | null;
  /** Payments the bank returned from earlier runs, paid again here. */
  repayment: number;
  /** The allowance when included, plus any repayment. */
  pays: number;
  returned_on: string | null;
  returned_reason: string | null;
  repaid_on: string | null;
  participant_code: string;
  full_name: string;
  department_label: string | null;
  bank_bsb?: string | null;
  bank_account?: string | null;
  bank_account_name?: string | null;
  bank_ready?: boolean;
  village?: string | null;
}

/** Programme-wide settings. */
export interface PublicHealthSettings {
  /** Files every pay run's ABA. */
  department_code: string | null;
  funding_account_reference: string | null;
  /** How many people the programme expects; the dashboard counts registrations against it. */
  participant_target: number;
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

/** A department from Administration > Department Heads. */
export interface DepartmentProfile {
  id: string;
  department_code: string;
  division_code: string;
  name: string | null;
}

/** A temporary portal password, shown to the officer once. */
export interface PublicHealthPortalIssue {
  participant_code: string;
  temporary_password: string;
}

/** What a participant sees of their own record. */
export interface PublicHealthOwnRecord extends Pick<PublicHealthParticipant,
  'id' | 'full_name' | 'participant_code' | 'department_label' | 'village' | 'phone' | 'emergency_contact' | 'enrolled_on' | 'card'
  | 'current_level' | 'level_since' | 'allowance' | 'bank_bsb' | 'phase' | 'completed_phases' | 'ready_level' | 'last_attended_on'
  | 'sessions_attended_total'> {
  bank_account_masked: string | null;
  phase_missed: PublicHealthParticipantRecord['phase_missed'];
  attendance: Pick<PublicHealthAttendanceMark, 'held_on' | 'programme' | 'points'>[];
  level_history: Pick<PublicHealthLevelChange, 'id' | 'level' | 'effective_from' | 'effective_to'>[];
}

/** A staff login that holds Fit for Duty access and nothing else. */
export interface PublicHealthLogin {
  id: string;
  email: string;
  display_name: string | null;
  status: 'active' | 'inactive';
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
  /** Fit for Duty ticks beyond opening the app. */
  capabilities: string[];
}

/** What an objective is measured by: one of the monitoring report's totals. */
export type PublicHealthIndicator = 'participants' | 'participation' | 'attendance' | 'retention' | 'pass_rate' | 'sessions';

export interface PublicHealthObjective {
  id: string;
  objective: string;
  indicator: PublicHealthIndicator;
  target: number;
}

/** Counts for a reporting period, and the rates (%) worked from them; a rate is null with nothing to count. */
export interface PublicHealthOutcomes {
  participants: number;
  /** Participants who attended at least once. */
  attended: number;
  withdrew: number;
  phases: number;
  passed: number;
  moved_up: number;
  participation: number | null;
  attendance: number | null;
  retention: number | null;
  pass_rate: number | null;
}

export interface PublicHealthMonitoring {
  from: string;
  to: string;
  totals: PublicHealthOutcomes & { sessions: number };
  levels: { level: PublicHealthTierCode; phases: number; passed: number; pass_rate: number | null; moved_up: number }[];
  departments: (PublicHealthOutcomes & { department_code: string | null; department_name: string | null })[];
  months: { month: string; participants: number; attended: number; participation: number | null; attendance: number | null; sessions: number }[];
  objectives: (PublicHealthObjective & { actual: number | null; met: boolean })[];
}
