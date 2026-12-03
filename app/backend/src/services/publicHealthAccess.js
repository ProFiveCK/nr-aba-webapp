/**
 * Who may do what in Fit for Duty, in one place for every Fit for Duty route.
 * The route guards keep names for what each route does; the levels say who.
 * The ticks are on the account page (config.js); the screens show the same
 * split (client features/public-health/format.ts, useFitForDutyAccess).
 */
import { PERMISSIONS } from '../config.js';
import { requirePermission } from './authService.js';

const { PUBLIC_HEALTH_VIEW: VIEW, PUBLIC_HEALTH_EDIT: EDIT, PUBLIC_HEALTH_MANAGE: ADMIN } = PERMISSIONS;

// Three levels, each including the one before: View, Edit, Admin.
const ANYONE = [VIEW, EDIT, ADMIN];
const EDITORS = [EDIT, ADMIN];

/** Admin: levels, status, absences, payment holds, pay runs, programmes, the calendar and settings. */
export const MANAGE = requirePermission(ADMIN);
/** Take attendance: open sessions, scan, keep registers. */
export const STAFF = requirePermission(EDITORS);
/** Register participants and update their details. */
export const ENROL = requirePermission(EDITORS);
/** Record screening. */
export const VERIFY = requirePermission(EDITORS);
/** See participants and their records. */
export const READ = requirePermission(ANYONE);
/** See the dashboard, programmes and sessions. */
export const SEE = requirePermission(ANYONE);
/** See pay runs. */
export const SEE_PAY = requirePermission(ANYONE);
/** Create and change the programme's View and Edit logins. */
export const LOGINS_ADMIN = requirePermission(ADMIN);

const holds = (user, key) => user?.permissions?.[key] === true;
/** Admins act on levels, status, absences and pay. */
export const isOfficer = (user) => holds(user, ADMIN);
/** Bank details are for Edit and Admin, who enter them. */
export const seesBankDetails = (user) => EDITORS.some((key) => holds(user, key));
/** Allowances, holds and payments: everyone with Fit for Duty access, as pay runs are. */
export const seesPay = (user) => ANYONE.some((key) => holds(user, key));
