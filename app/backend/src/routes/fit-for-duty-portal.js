/**
 * The Fit for Duty participant portal: a participant signs in with their
 * participant ID (FFD-0012) and their own password, and sees their own
 * record, read only.
 *
 * Kept apart from staff sign-in on purpose. Participants are not staff
 * accounts, and the employee accounts the Leave app issues exist only for
 * Treasury. A portal session is an httpOnly cookie scoped to this path, so it
 * is never sent to the rest of the API, and it opens nothing but /me.
 *
 * An officer issues a temporary password (public-health.js, POST
 * /participants/:id/sign-in); the participant must replace it before they
 * see anything.
 */
import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import { body, handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import { ServiceError } from '../lib/serviceError.js';
import { recordAudit } from '../services/auditService.js';
import { PASS_HASH_ROUNDS, PASSWORD_MIN_LENGTH, isProd } from '../config.js';
import { normaliseTemporaryPassword, participantCode, readParticipantNumber } from '../lib/fitForDutyRules.js';
import { loadOwnRecord } from '../services/publicHealthRecords.js';

const router = express.Router();
const COOKIE = 'ffd_portal';
const COOKIE_PATH = '/api/fit-for-duty-portal';
const SESSION_HOURS = 12;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
// Checked when the ID is unknown, so a wrong ID takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync('not a participant password', PASS_HASH_ROUNDS);

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const cookieOptions = { httpOnly: true, secure: isProd, sameSite: 'strict', path: COOKIE_PATH };

// One address cannot try password after password across many IDs; the
// per-participant lock-out below stops guessing at any single one.
const signInLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { message: 'Too many sign-in attempts from your network. Try again later.' },
});

async function portalSession(req, res, next) {
  const token = req.cookies?.[COOKIE];
  const { rows: [session] } = token ? await pool.query(
    `SELECT s.participant_id, l.must_change, p.participant_no
       FROM public_health_portal_sessions s
       JOIN public_health_participants p ON p.id = s.participant_id AND p.status = 'active'
       JOIN public_health_portal_logins l ON l.participant_id = s.participant_id
      WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [hashToken(token)]
  ) : { rows: [] };
  if (!session) {
    res.clearCookie(COOKIE, cookieOptions);
    res.status(401).json({ message: 'Sign in to continue.' });
    return;
  }
  req.portal = { ...session, token };
  next();
}

router.post(
  '/login',
  signInLimiter,
  [body('participant_id').isString().isLength({ max: 40 }), body('password').isString().isLength({ min: 1, max: 200 })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const number = readParticipantNumber(req.body.participant_id);
    const { rows: [row] } = number ? await pool.query(
      `SELECT p.id, p.status, l.password_hash, l.must_change, l.locked_until
         FROM public_health_participants p
         JOIN public_health_portal_logins l ON l.participant_id = p.id
        WHERE p.participant_no = $1`,
      [number]
    ) : { rows: [] };
    const usable = row?.status === 'active';
    const typed = String(req.body.password);
    const ok = await bcrypt.compare(usable && row.must_change ? normaliseTemporaryPassword(typed) : typed, usable ? row.password_hash : DUMMY_HASH);
    if (usable && row.locked_until && new Date(row.locked_until) > new Date()) {
      throw new ServiceError(429, `Too many attempts. Try again in ${LOCK_MINUTES} minutes.`);
    }
    if (!usable || !ok) {
      if (usable) {
        await pool.query(
          `UPDATE public_health_portal_logins
              SET locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() + make_interval(mins => $3) ELSE locked_until END,
                  failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END
            WHERE participant_id = $1`,
          [row.id, MAX_FAILURES, LOCK_MINUTES]
        );
      }
      throw new ServiceError(401, 'Participant ID or password is incorrect.');
    }
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000);
    await pool.query(
      'UPDATE public_health_portal_logins SET failed_attempts = 0, locked_until = NULL, last_login_at = NOW() WHERE participant_id = $1',
      [row.id]
    );
    await pool.query(
      'INSERT INTO public_health_portal_sessions (token_hash, participant_id, expires_at) VALUES ($1, $2, $3)',
      [hashToken(token), row.id, expires]
    );
    res.cookie(COOKIE, token, { ...cookieOptions, expires });
    res.json({ must_change_password: row.must_change });
  }
);

router.post('/logout', async (req, res) => {
  const token = req.cookies?.[COOKIE];
  if (token) await pool.query('DELETE FROM public_health_portal_sessions WHERE token_hash = $1', [hashToken(token)]);
  res.clearCookie(COOKIE, cookieOptions);
  res.status(204).end();
});

// The participant's own password, replacing the temporary one or an old one.
router.post(
  '/password',
  portalSession,
  [
    body('current_password').isString().isLength({ min: 1, max: 200 }),
    body('new_password').isString().isLength({ min: PASSWORD_MIN_LENGTH }).withMessage(`Choose a password of at least ${PASSWORD_MIN_LENGTH} characters.`),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const chosen = String(req.body.new_password);
    if (Buffer.byteLength(chosen, 'utf8') > 72) throw new ServiceError(400, 'Choose a shorter password.');
    const { rows: [login] } = await pool.query(
      'SELECT password_hash, must_change FROM public_health_portal_logins WHERE participant_id = $1', [req.portal.participant_id]);
    const current = String(req.body.current_password);
    if (!(await bcrypt.compare(login.must_change ? normaliseTemporaryPassword(current) : current, login.password_hash))) {
      throw new ServiceError(400, 'Your current password is incorrect.');
    }
    if (await bcrypt.compare(chosen, login.password_hash)) throw new ServiceError(400, 'Choose a new password.');
    await pool.query(
      `UPDATE public_health_portal_logins SET password_hash = $2, must_change = FALSE, password_changed_at = NOW()
        WHERE participant_id = $1`,
      [req.portal.participant_id, await bcrypt.hash(chosen, PASS_HASH_ROUNDS)]
    );
    // Anyone else signed in with the old password is signed out.
    await pool.query('DELETE FROM public_health_portal_sessions WHERE participant_id = $1 AND token_hash <> $2',
      [req.portal.participant_id, hashToken(req.portal.token)]);
    await recordAudit({
      actor: { email: `${participantCode(req.portal.participant_no)} (participant)`, ip: req.ip },
      action: 'public_health.portal.password_changed',
      entityType: 'public_health_participant',
      entityId: req.portal.participant_id,
    });
    res.status(204).end();
  }
);

router.get('/me', portalSession, async (req, res) => {
  if (req.portal.must_change) {
    res.status(403).json({ code: 'PASSWORD_CHANGE_REQUIRED', message: 'Choose your own password to continue.' });
    return;
  }
  const record = await loadOwnRecord(pool, req.portal.participant_id);
  if (!record) {
    res.status(401).json({ message: 'Sign in to continue.' });
    return;
  }
  res.json(record);
});

export default router;
