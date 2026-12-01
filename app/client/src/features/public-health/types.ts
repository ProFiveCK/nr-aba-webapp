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

/** A programme people attend: a walking group, a cooking class. */
export interface PublicHealthProgramme {
  id: string;
  name: string;
  schedule: string | null;
  location: string | null;
  /** Points one attendance earns. */
  points: number;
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
}

export interface PublicHealthSession {
  id: string;
  programme_id: string;
  programme: string;
  location: string | null;
  schedule: string | null;
  held_on: string;
  points: number;
  attended: number;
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
}

export interface PublicHealthPhase extends AttendanceTally {
  number: number;
  start: string;
  end: string;
}

export interface PublicHealthCurrentPhase extends PublicHealthPhase {
  /** Nothing missed that the rule needs, so far. */
  on_track: boolean;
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
  last_attended_on: string | null;
  sessions_attended_total: number;
  /** Worked out by the server from attendance and the programme settings. */
  phase: PublicHealthCurrentPhase;
  completed_phases: PublicHealthCompletedPhase[];
  ready_level: PublicHealthTierCode | null;
  /** The last 14 days. */
  recent: AttendanceTally;
  not_attending: boolean;
  created_at: string;
  updated_at: string;
}

export interface PublicHealthAttendanceMark {
  session_id: string;
  held_on: string;
  points: number;
  programme_id: string;
  programme: string;
  method: 'scan' | 'name';
  recorded_at: string;
  recorded_by: string | null;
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

/** What the door sees after a scan. */
export interface PublicHealthScanResult {
  result: 'recorded' | 'already';
  recorded_at: string | null;
  participant: Pick<PublicHealthParticipant, 'id' | 'full_name' | 'participant_code' | 'department_label' | 'village' | 'current_level' | 'card' | 'phase' | 'ready_level'>;
  session: PublicHealthSession;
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
  participant_code: string;
  full_name: string;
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
  /** A completed phase with this share of the points on offer earns the next level. */
  phase_weeks: number;
  attendance_percent: number;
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
