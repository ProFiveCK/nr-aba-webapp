/**
 * Fit for Duty logins, for the programme's own administrator ("Manage Fit for
 * Duty logins"), without full administration.
 *
 * Only logins that hold Fit for Duty ticks and nothing else are listed or
 * changed here, and only those ticks can be given. Treasury review and this
 * tick itself are left to an Administrator, so a logins administrator can
 * never reach another app, an Administrator, another logins administrator or
 * their own login.
 */
import express from 'express';
import bcrypt from 'bcryptjs';
import { body, param, handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import { withTransaction } from '../lib/transaction.js';
import { ServiceError, badRequest, notFound } from '../lib/serviceError.js';
import { CAPABILITY_CATALOGUE, PASS_HASH_ROUNDS, PERMISSIONS } from '../config.js';
import { generateTempPassword, loadCapabilitiesFor, setCapabilities } from '../services/authService.js';
import { actorFrom, recordAudit } from '../services/auditService.js';
import { clearLoginAttempts } from '../services/loginAttempts.js';
import { LOGINS_ADMIN } from '../services/publicHealthAccess.js';
import { lowerEmail } from '../utils/helpers.js';

const router = express.Router();

/** What a logins administrator may give, besides opening the app, which every login here has. */
const GIVEN = [
  PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS, PERMISSIONS.PUBLIC_HEALTH_REGISTER,
  PERMISSIONS.PUBLIC_HEALTH_VIEW, PERMISSIONS.PUBLIC_HEALTH_VERIFY,
];
const ALLOWED = new Set([PERMISSIONS.PUBLIC_HEALTH_ACCESS, ...GIVEN]);
const TICKS = CAPABILITY_CATALOGUE.flatMap((group) => group.capabilities).filter((c) => GIVEN.includes(c.key));

const LOGIN_SQL = `
  SELECT id, email, display_name, status, must_change_password, last_login_at, created_at
    FROM reviewers
   WHERE role = 'public_health' AND COALESCE(account_type, 'staff') <> 'employee'`;

/** The logins that hold Fit for Duty ticks and nothing else, with their ticks. */
async function fitForDutyLogins(db, id = null) {
  const { rows } = await db.query(
    `${LOGIN_SQL} AND ($1::uuid IS NULL OR id = $1) ORDER BY lower(COALESCE(display_name, email))${id ? ' FOR UPDATE' : ''}`, [id]);
  const held = await loadCapabilitiesFor(rows.map((row) => row.id));
  return rows
    .map((row, i) => ({ ...row, capabilities: held[i].filter((key) => key !== PERMISSIONS.PUBLIC_HEALTH_ACCESS).sort() }))
    .filter((row, i) => held[i].every((key) => ALLOWED.has(key)));
}

async function oneLogin(db, id) {
  const [login] = await fitForDutyLogins(db, id);
  if (!login) throw notFound('Only Fit for Duty logins can be changed here.');
  return login;
}

const ticksValidator = (required) => [
  (required ? body('capabilities') : body('capabilities').optional()).isArray({ min: 1 }).withMessage('Choose what they can do.'),
  body('capabilities.*').isIn(GIVEN).withMessage('That access cannot be given here.'),
];

router.get('/logins', LOGINS_ADMIN, async (_req, res) => {
  res.json({ logins: await fitForDutyLogins(pool), ticks: TICKS });
});

router.post(
  '/logins',
  LOGINS_ADMIN,
  [
    body('email').isString().trim().isEmail().withMessage('Enter an email address.').isLength({ max: 254 }),
    body('display_name').isString().trim().notEmpty().withMessage('Enter their name.').isLength({ max: 200 }),
    ...ticksValidator(true),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const password = generateTempPassword();
    const hash = await bcrypt.hash(password, PASS_HASH_ROUNDS);
    const capabilities = [PERMISSIONS.PUBLIC_HEALTH_ACCESS, ...new Set(req.body.capabilities)];
    const actor = actorFrom(req);
    const id = await withTransaction(pool, async (client) => {
      let created;
      try {
        ({ rows: [created] } = await client.query(
          `INSERT INTO reviewers (email, display_name, role, status, password_hash, must_change_password, division_code, notify_on_submission, permissions)
           VALUES ($1, $2, 'public_health', 'active', $3, TRUE, '00', FALSE, '{}'::jsonb) RETURNING id, email, role, status`,
          [lowerEmail(req.body.email), req.body.display_name.trim(), hash]));
      } catch (err) {
        if (err.code === '23505') throw new ServiceError(409, 'There is already a login with this email.');
        throw err;
      }
      const granted = await setCapabilities(created.id, capabilities, req.user.id, client);
      await recordAudit({
        client, actor, action: 'reviewer.create', entityType: 'reviewer', entityId: created.id,
        after: { email: created.email, role: created.role, status: created.status, capabilities: granted },
        metadata: { temporary_password: true, via: 'fit_for_duty_logins' },
      });
      return created.id;
    });
    res.status(201).json({ login: await oneLogin(pool, id), temporary_password: password });
  }
);

// Their access and whether the login is active.
router.patch(
  '/logins/:id',
  LOGINS_ADMIN,
  [param('id').isUUID(), ...ticksValidator(false), body('status').optional().isIn(['active', 'inactive'])],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    if (req.body.capabilities === undefined && req.body.status === undefined) throw badRequest('Nothing to change.');
    const actor = actorFrom(req);
    await withTransaction(pool, async (client) => {
      const before = await oneLogin(client, req.params.id);
      if (req.body.status !== undefined && req.body.status !== before.status) {
        await client.query('UPDATE reviewers SET status = $1, updated_at = NOW() WHERE id = $2', [req.body.status, before.id]);
        if (req.body.status === 'inactive') await client.query('DELETE FROM reviewer_sessions WHERE reviewer_id = $1', [before.id]);
        await recordAudit({
          client, actor, action: 'reviewer.update', entityType: 'reviewer', entityId: before.id,
          before: { status: before.status }, after: { status: req.body.status }, metadata: { via: 'fit_for_duty_logins' },
        });
      }
      if (req.body.capabilities !== undefined) {
        const after = (await setCapabilities(before.id, [PERMISSIONS.PUBLIC_HEALTH_ACCESS, ...req.body.capabilities], req.user.id, client))
          .filter((key) => key !== PERMISSIONS.PUBLIC_HEALTH_ACCESS).sort();
        if (JSON.stringify(after) !== JSON.stringify(before.capabilities)) {
          await recordAudit({
            client, actor, action: 'reviewer.capabilities.set', entityType: 'reviewer', entityId: before.id,
            before: { capabilities: before.capabilities }, after: { capabilities: after }, metadata: { via: 'fit_for_duty_logins' },
          });
        }
      }
    });
    res.json(await oneLogin(pool, req.params.id));
  }
);

// A new temporary password, shown once; they choose their own at next sign-in.
router.post('/logins/:id/reset-password', LOGINS_ADMIN, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const password = generateTempPassword();
  const hash = await bcrypt.hash(password, PASS_HASH_ROUNDS);
  const login = await withTransaction(pool, async (client) => {
    const found = await oneLogin(client, req.params.id);
    await client.query('UPDATE reviewers SET password_hash = $1, must_change_password = TRUE, updated_at = NOW() WHERE id = $2', [hash, found.id]);
    await client.query('DELETE FROM reviewer_sessions WHERE reviewer_id = $1', [found.id]);
    await recordAudit({
      client, actor: actorFrom(req), action: 'reviewer.password_reset', entityType: 'reviewer', entityId: found.id,
      metadata: { email: found.email, temporary_password: true, via: 'fit_for_duty_logins' },
    });
    return found;
  });
  await clearLoginAttempts(login.email);
  await clearLoginAttempts(`account:${login.id}`);
  res.json({ login: await oneLogin(pool, login.id), temporary_password: password });
});

export default router;
