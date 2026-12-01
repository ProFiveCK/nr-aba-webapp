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

/**
 * Apps budgeted per account instead of per address, with each account's
 * requests per 15 minutes: HR, used by every employee, and Fit for Duty,
 * whose staff scan cards at the door, often on the office Wi-Fi. One officer
 * may scan a whole Friday session from one login, one request a card, so its
 * budget covers several sessions of 640. server.js leaves these apps out of
 * the per-address limit.
 */
export const ACCOUNT_BUDGETS = { hr: 300, 'public-health': 3000 };

const limiters = Object.entries(ACCOUNT_BUDGETS).map(([app, limit]) => ({ app, limiter: createEmployeeApiLimiter(limit) }));

/** The per-account limiter for a request path (with or without the leading /api), or null. */
export function accountBudget(path) {
  const rest = String(path || '').replace(/^\/api(?=\/)/, '');
  return limiters.find(({ app }) => rest === `/${app}` || rest.startsWith(`/${app}/`))?.limiter ?? null;
}

/** Whether a request path (with or without the leading /api) is budgeted per account. */
export function usesAccountBudget(path) {
  return accountBudget(path) !== null;
}
