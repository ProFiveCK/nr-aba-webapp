import rateLimit from 'express-rate-limit';

// Applied only after authentication: staff behind a shared government gateway
// each receive their own budget, without trusting a client-supplied ID or JWT.
export function createEmployeeApiLimiter(limit = 300) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    keyGenerator: (req) => req.user.id,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many requests for this account. Please try again later.' },
  });
}

export const employeeApiLimiter = createEmployeeApiLimiter();

// Apps budgeted per account instead of per address: HR, used by every
// employee, and Fit for Duty, whose staff scan cards at the door, often on
// the office Wi-Fi. server.js leaves them out of the per-address limit.
const ACCOUNT_BUDGET_APPS = ['hr', 'public-health'];

/** Whether a request path (with or without the leading /api) is budgeted per account. */
export function usesAccountBudget(path) {
  const rest = String(path || '').replace(/^\/api(?=\/)/, '');
  return ACCOUNT_BUDGET_APPS.some((app) => rest === `/${app}` || rest.startsWith(`/${app}/`));
}
