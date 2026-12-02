import dotenv from 'dotenv';

dotenv.config();

export const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Refusing to start.');
  process.exit(1);
}

// Government jobs require an explicit operational opt-in and signed per-person plans.
export const GOVERNMENT_LEAVE_SCHEDULER_ENABLED = process.env.GOVERNMENT_LEAVE_SCHEDULER === 'on';

export const SESSION_MINUTES = Number(process.env.REVIEWER_SESSION_MINUTES || 480);
export const PASS_HASH_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
export const FRONTEND_BASE_URL = process.env.FRONTEND_BASE_URL || 'http://localhost:8080';
export const TEMP_PASSWORD_LENGTH = Number(process.env.REVIEWER_TEMP_PASSWORD_LENGTH || 12);
export const SMTP_SECURE = process.env.SMTP_SECURE === 'true';
export const SMTP_HOST = process.env.SMTP_HOST;
export const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
export const SMTP_USER = process.env.SMTP_USER;
export const SMTP_PASS = process.env.SMTP_PASS;
export const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER || 'no-reply@example.com';
export const REPLY_TO = process.env.REPLY_TO_EMAIL;

export const ACCOUNT_ROLES = ['user', 'banking', 'reviewer', 'admin', 'payroll', 'public_health'];
// Roles selectable on the public signup form (admin is intentionally excluded).
export const SIGNUP_ROLES = ['user', 'banking', 'payroll', 'public_health', 'reviewer'];
export const REVIEW_ACCESS_ROLES = ['reviewer', 'admin'];
export const ACCOUNT_STATUSES = ['active', 'inactive'];
export const BSB_REGEX = /^[0-9]{3}-[0-9]{3}$/;
export const BANK_PRESET_KEYS = [
  'CBA-RON', 'CBA-Agent', 'CBA-DFAT', 'CBA-NSUDP', 'CBA-NZAID', 'CBA-DEV.FUND',
  'CBA-Seabed.Account', 'CBA-Tank Farm'
];
export const DEFAULT_BANK_PRESETS = ['CBA-RON'];
export const ADMIN_ARCHIVE_LIMIT_DEFAULT = 100;
export const REVIEWER_ARCHIVE_LIMIT_DEFAULT = 50;
export const PAYROLL_ACCESS_ROLES = ['payroll', 'admin'];
export const PAYROLL_PYTHON_BIN = process.env.PAYROLL_PYTHON_BIN || process.env.PYTHON_BIN || 'python3';
export const PAYROLL_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const AUTH_LOCKOUT_WINDOW_MS = Number(process.env.AUTH_LOCKOUT_WINDOW_MS || 15 * 60 * 1000);
export const AUTH_MAX_FAILED_ATTEMPTS = Number(process.env.AUTH_MAX_FAILED_ATTEMPTS || 5);
// Applies whenever a password is set. Existing shorter passwords still sign
// in; they are replaced at the next change or reset.
export const PASSWORD_MIN_LENGTH = 12;
export const EXCEL_MIME_TYPES = new Set([
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream'
]);

export const ADMIN_ARCHIVE_LIMIT_MAX = 500;
export const REVIEWER_ARCHIVE_LIMIT_MAX = 100;
export const BLACKLIST_IMPORT_LIMIT = 1000;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Google sign-in. Unset disables the /api/auth/google endpoint entirely.
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';

export const COOKIE_NAME = 'auth_token';
export const isProd = process.env.NODE_ENV === 'production' || FRONTEND_BASE_URL.startsWith('https://');

// SFTP sync
export const SFTP_SYNC_METHOD = process.env.SFTP_SYNC_METHOD || 'database';
export const WINDOWS_SYNC_URL = process.env.WINDOWS_SYNC_URL || 'http://host.docker.internal:8088/sync-trigger';
export const SYNC_TRIGGER_PATH = process.env.SYNC_TRIGGER_PATH || null;
export const SYNC_TIMEOUT = Number(process.env.SYNC_TIMEOUT || 30000);
export const SYNC_ALLOWED_HOSTS = String(process.env.SYNC_ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export const WORKFLOW_GUIDE_TEXT = `Workflow Guide:\n\n1. Level 1 users prepare an ABA file in the Generator, enter the PD#, add notes, and click Commit.\n2. Reviewers are notified by email, open the Reviewer tab, and approve or reject the batch.\n3. If rejected, the submitter fixes their copy (upload via Reader → Load) and resubmits.\n4. Once approved, reviewers/admins can download the ABA from the archive; admins can delete batches when finished.`;

// File upload limits
export const FOREX_TT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const FOREX_TT_ALLOWED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
]);
export const FOREX_TT_ALLOWED_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg']);

// Policies & Procedures. The kinds of document the library holds, and the
// files a document may carry (attachments to download, and the pictures in
// its text). The server sends the kinds to the UI, so this is the one list.
export const POLICY_TYPES = [
  { key: 'policy', label: 'Policy' },
  { key: 'procedure', label: 'Procedure' },
  { key: 'guideline', label: 'Guideline' },
  { key: 'form', label: 'Form' },
];
// Below nginx's 10 MB request limit (app/docker/nginx.conf), with room for
// the rest of the upload request.
export const POLICY_MAX_FILE_BYTES = 8 * 1024 * 1024;

// Permissions
export const PERMISSIONS = {
  SUBMIT_ABA: 'submit_aba',
  REVIEW_ABA: 'review_aba',
  NOTIFY_ABA_SUBMISSIONS: 'notify_aba_submissions',
  SUBMIT_FOREX_TT: 'submit_forex_tt',
  REVIEW_FOREX_TT: 'review_forex_tt',
  NOTIFY_FOREX_TT_SUBMISSIONS: 'notify_forex_tt_submissions',
  PUBLIC_HEALTH_MANAGE: 'public_health_manage',
  // Attendance staff: scan participant cards and keep session registers,
  // without bank details, level changes or pay runs. The key predates the
  // attendance programme (it was the health specialist's); only the label
  // changed. The officer tick (manage) covers this too.
  PUBLIC_HEALTH_ASSESS: 'public_health_assess',
  PUBLIC_HEALTH_REVIEW: 'public_health_review',
  // Clinic staff: record each participant's screening items as completed or
  // not applicable. Sees participants as attendance staff do, without bank
  // details; officers can hold it too.
  PUBLIC_HEALTH_VERIFY: 'public_health_verify',
  // Managers who follow the programme: every list and report, no changes and
  // no bank details.
  PUBLIC_HEALTH_VIEW: 'public_health_view',
  // Data entry: register participants and update their details, bank details
  // included. Not levels, status, pay runs or settings.
  PUBLIC_HEALTH_REGISTER: 'public_health_register',
  // The programme's own administrator: creates and changes Fit for Duty-only
  // logins (routes/public-health-logins.js). Only an Administrator grants it.
  PUBLIC_HEALTH_LOGINS: 'public_health_logins',
  ADMIN: 'admin',
  // App-level access. A single `role` column could not express someone who is
  // simultaneously an ABA preparer, a reviewer and a banking officer; these can
  // be granted in any combination.
  HR_ACCESS: 'hr_access',
  HR_LEAVE_APPLY: 'hr_leave_apply',
  // Worked out from Leave settings, never ticked: holding an approval office
  // (or a pending step assigned to you), and holding an HR officer assignment
  // for a department or division. See services/hrAccess.js.
  HR_LEAVE_APPROVE: 'hr_leave_approve',
  HR_OFFICER: 'hr_officer',
  HR_ADMIN: 'hr_admin',
  ABA_ACCESS: 'aba_access',
  BANKING_ACCESS: 'banking_access',
  PAYROLL_ACCESS: 'payroll_access',
  TOOLS_ACCESS: 'tools_access',
  FOREX_TT_ACCESS: 'forex_tt_access',
  PUBLIC_HEALTH_ACCESS: 'public_health_access',
  // Policies & Procedures. Reading needs no tick: every signed-in account,
  // Leave-only staff logins included, reads what has been published.
  POLICY_EDIT: 'policy_edit',
  POLICY_PUBLISH: 'policy_publish',
};

// Grantable capabilities, grouped by app, so the admin UI renders itself from
// data instead of hardcoded checkboxes.
//
// `notify_*` keys are deliberately absent: they are a per-user preference
// carried by reviewers.notify_on_submission, not an access grant.
export const CAPABILITY_CATALOGUE = [
  {
    app: 'aba',
    label: 'ABA Payments',
    capabilities: [
      { key: PERMISSIONS.ABA_ACCESS, label: 'Open the ABA app' },
      { key: PERMISSIONS.SUBMIT_ABA, label: 'Prepare and submit batches' },
      { key: PERMISSIONS.REVIEW_ABA, label: 'Review and reject batches' },
    ],
  },
  {
    app: 'forex-tt',
    label: 'FOREX TT',
    capabilities: [
      { key: PERMISSIONS.FOREX_TT_ACCESS, label: 'Open the FOREX TT app' },
      { key: PERMISSIONS.SUBMIT_FOREX_TT, label: 'Raise TT requests' },
      { key: PERMISSIONS.REVIEW_FOREX_TT, label: 'Process and approve TT requests' },
    ],
  },
  {
    app: 'banking',
    label: 'Banking',
    capabilities: [{ key: PERMISSIONS.BANKING_ACCESS, label: 'Open the Banking app' }],
  },
  {
    app: 'payroll',
    label: 'Payroll',
    capabilities: [{ key: PERMISSIONS.PAYROLL_ACCESS, label: 'Open the Payroll app' }],
  },
  {
    app: 'public-health',
    label: 'Fit for Duty',
    capabilities: [
      { key: PERMISSIONS.PUBLIC_HEALTH_ACCESS, label: 'Open the Fit for Duty app' },
      { key: PERMISSIONS.PUBLIC_HEALTH_MANAGE, label: 'Manage participants, programmes, levels and pay runs' },
      { key: PERMISSIONS.PUBLIC_HEALTH_ASSESS, label: 'Take attendance (no bank details or pay runs)' },
      { key: PERMISSIONS.PUBLIC_HEALTH_REGISTER, label: 'Register and update participants' },
      { key: PERMISSIONS.PUBLIC_HEALTH_VIEW, label: 'View only (no changes, no bank details)' },
      { key: PERMISSIONS.PUBLIC_HEALTH_VERIFY, label: 'Verify health screening' },
      { key: PERMISSIONS.PUBLIC_HEALTH_REVIEW, label: 'Review Fit for Duty payment batches' },
      { key: PERMISSIONS.PUBLIC_HEALTH_LOGINS, label: 'Manage Fit for Duty logins' },
    ],
  },
  {
    app: 'hr',
    label: 'Leave',
    capabilities: [
      { key: PERMISSIONS.HR_ACCESS, label: 'Open the Leave app' },
      { key: PERMISSIONS.HR_LEAVE_APPLY, label: 'Apply for leave' },
      { key: PERMISSIONS.HR_ADMIN, label: 'Central HR administration across government' },
    ],
  },
  {
    app: 'policies',
    label: 'Policies & Procedures',
    capabilities: [
      { key: PERMISSIONS.POLICY_EDIT, label: 'Write and edit drafts' },
      { key: PERMISSIONS.POLICY_PUBLISH, label: 'Approve and publish' },
    ],
  },
  {
    app: 'admin',
    label: 'Administration',
    // Full administration is not a tick: it comes from the Administrator role
    // alone, so the account page and every check that needs it agree on who
    // the administrators are. See reviewerSummary.
    capabilities: [
      { key: PERMISSIONS.TOOLS_ACCESS, label: 'Open the Tools app' },
    ],
  },
];

// Former Leave ticks, kept only so the start-up migrations can recognise and
// retire them. Nothing grants or checks them.
export const RETIRED_LEAVE_GRANTS = {
  HR_STAFF_MANAGE: 'hr_staff_manage',
  HR_BALANCE_MANAGE: 'hr_balance_manage',
  HR_REPORT_READ: 'hr_report_read',
  HR_EVIDENCE_READ: 'hr_evidence_read',
};

export const ALL_CAPABILITIES = CAPABILITY_CATALOGUE.flatMap((g) => g.capabilities.map((c) => c.key));

// What a leave-only (employee) account may hold: the Leave app, short of
// central HR administration across government. The single rule for writes,
// reads and the account page.
export const isLeaveOnlyKey = (key) => key.startsWith('hr_') && key !== PERMISSIONS.HR_ADMIN;
export const LEAVE_ONLY_CAPABILITIES = ALL_CAPABILITIES.filter(isLeaveOnlyKey);

// Per-account notification preferences. These are the only keys the
// reviewers.permissions column may still hold; it no longer grants access.
export const PREFERENCE_KEYS = [PERMISSIONS.NOTIFY_ABA_SUBMISSIONS, PERMISSIONS.NOTIFY_FOREX_TT_SUBMISSIONS];

// Apps a person can request on the public signup form, and what approving that
// request grants. Requesting access is per-app; the admin still sets the role.
export const SIGNUP_APPS = [
  { id: 'aba', label: 'ABA Payments', grants: [PERMISSIONS.ABA_ACCESS, PERMISSIONS.SUBMIT_ABA] },
  { id: 'forex-tt', label: 'FOREX TT', grants: [PERMISSIONS.FOREX_TT_ACCESS, PERMISSIONS.SUBMIT_FOREX_TT] },
  { id: 'banking', label: 'Banking', grants: [PERMISSIONS.BANKING_ACCESS] },
  { id: 'payroll', label: 'Payroll', grants: [PERMISSIONS.PAYROLL_ACCESS] },
  { id: 'public-health', label: 'Fit for Duty', grants: [PERMISSIONS.PUBLIC_HEALTH_ACCESS] },
  { id: 'hr', label: 'Leave', grants: [PERMISSIONS.HR_ACCESS, PERMISSIONS.HR_LEAVE_APPLY] },
];

export const SIGNUP_APP_IDS = SIGNUP_APPS.map((a) => a.id);

export function capabilitiesForApps(appIds = []) {
  const wanted = new Set();
  for (const id of appIds) {
    const app = SIGNUP_APPS.find((a) => a.id === id);
    for (const grant of app?.grants ?? []) wanted.add(grant);
  }
  return [...wanted];
}

// The starting capabilities for an account given a role. Written as explicit
// grants when an account is created or a signup approved; a role never grants
// anything at request time, so each one stays visible and removable.
export const ROLE_CAPABILITIES = {
  user: [PERMISSIONS.ABA_ACCESS, PERMISSIONS.FOREX_TT_ACCESS],
  banking: [PERMISSIONS.BANKING_ACCESS],
  payroll: [PERMISSIONS.PAYROLL_ACCESS],
  public_health: [PERMISSIONS.PUBLIC_HEALTH_ACCESS, PERMISSIONS.PUBLIC_HEALTH_MANAGE],
  reviewer: [
    PERMISSIONS.ABA_ACCESS,
    PERMISSIONS.FOREX_TT_ACCESS,
    PERMISSIONS.REVIEW_ABA,
    PERMISSIONS.REVIEW_FOREX_TT,
    PERMISSIONS.PUBLIC_HEALTH_REVIEW,
  ],
  admin: ALL_CAPABILITIES,
};

// Public Health (Fit for Duty) tier codes. LV0 = demoted, no payment.
export { PUBLIC_HEALTH_TIERS } from './lib/fitForDutyRules.js';

// Leave application state machine
export const HR_LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

// FOREX TT state machine
export const FOREX_TT_STATUSES = [
  'draft', 'submitted', 'claimed', 'processing', 'needs_changes', 'approved', 'cancelled'
];

// Batch workflow pipelines. Departmental ABA is filed as 'submitted' and stays
// there unless a reviewer rejects it; public health batches are authoritative
// and always gated.
export const BATCH_WORKFLOW_TYPES = ['aba', 'public_health'];

// Reviewer-driven stage transitions for each workflow. Departmental ABA has no
// approval step; it can be rejected from either 'submitted' (new batches) or
// 'approved' (legacy batches filed before rejection was introduced).
export function workflowStageTransitions(workflowType) {
  const type = workflowType && BATCH_WORKFLOW_TYPES.includes(workflowType) ? workflowType : 'aba';
  if (type === 'public_health') {
    return {
      submitted: ['approved', 'rejected'],
      rejected: ['approved'],
      approved: ['rejected'],
    };
  }
  return {
    submitted: ['rejected'],
    approved: ['rejected'],
    rejected: [],
  };
}
