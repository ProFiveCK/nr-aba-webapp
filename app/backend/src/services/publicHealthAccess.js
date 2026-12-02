/**
 * Who may do what in Fit for Duty, in one place for every Fit for Duty route.
 * The ticks are on the account page (config.js); the screens show the same
 * split (client features/public-health/format.ts, useFitForDutyAccess).
 */
import { PERMISSIONS } from '../config.js';
import { requirePermission } from './authService.js';

const {
  PUBLIC_HEALTH_MANAGE: OFFICER, PUBLIC_HEALTH_ASSESS: ATTENDANCE, PUBLIC_HEALTH_REGISTER: DATA_ENTRY,
  PUBLIC_HEALTH_VERIFY: VERIFIER, PUBLIC_HEALTH_VIEW: VIEWER, PUBLIC_HEALTH_LOGINS: LOGINS,
} = PERMISSIONS;

/** Officers: participants, programmes, levels, pay runs and settings. */
export const MANAGE = requirePermission(OFFICER);
/** Take attendance: open sessions, scan, keep registers. */
export const STAFF = requirePermission(OFFICER, ATTENDANCE);
/** Register participants and update their details. */
export const ENROL = requirePermission(OFFICER, DATA_ENTRY);
/** Record screening. */
export const VERIFY = requirePermission(VERIFIER);
/** See participants and their records. */
export const READ = requirePermission(OFFICER, ATTENDANCE, DATA_ENTRY, VERIFIER, VIEWER);
/** See the dashboard, programmes and sessions. */
export const SEE = requirePermission(OFFICER, ATTENDANCE, VIEWER);
/** See pay runs. */
export const SEE_PAY = requirePermission(OFFICER, VIEWER);
/** Create and change Fit for Duty logins. */
export const LOGINS_ADMIN = requirePermission(LOGINS);

const holds = (user, key) => user?.permissions?.[key] === true;
/** Officers act on levels, status, absences and pay. */
export const isOfficer = (user) => holds(user, OFFICER);
/** Bank details are for officers and data entry, who enter them. */
export const seesBankDetails = (user) => holds(user, OFFICER) || holds(user, DATA_ENTRY);
/** Allowances, holds and payments are for officers and view only, as pay runs are. */
export const seesPay = (user) => holds(user, OFFICER) || holds(user, VIEWER);
