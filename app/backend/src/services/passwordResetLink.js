/**
 * The one way a password reset link is issued: by Forgot password, or by an
 * administrator who chooses to email one. Only the link is emailed, never a
 * password; the person sets their own at `/auth/reset-password`.
 */
import crypto from 'crypto';
import { pool } from '../db.js';
import { FRONTEND_BASE_URL, REPLY_TO, WORKFLOW_GUIDE_TEXT } from '../config.js';
import { sendMail } from './mailService.js';

const LINK_LIFETIME_MS = 60 * 60 * 1000;

const sha256Hex = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/**
 * Replaces any earlier link for the account and emails the new one.
 * Resolves to { sent: true } or { sent: false, reason }, where reason is the
 * mail service's ('testing_mode', 'smtp_not_configured', ...) or 'send_failed'.
 */
export async function emailResetLink({ id, email, display_name }, { byAdministrator = false } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO password_reset_tokens (reviewer_id, token, expires_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (reviewer_id) DO UPDATE SET
       token = EXCLUDED.token,
       expires_at = EXCLUDED.expires_at,
       created_at = NOW()`,
    // Stored hashed: a copy of the table cannot be used to reset anyone.
    [id, sha256Hex(token), new Date(Date.now() + LINK_LIFETIME_MS)]
  );

  const text = `Hello ${display_name || 'User'},

${byAdministrator
    ? 'An administrator has sent you a link to set a new password for your Naoero Treasury account.'
    : 'You requested a password reset for your Naoero Treasury account.'}

Click the link below to reset your password:
${FRONTEND_BASE_URL}#reset-password=${token}

This link will expire in 1 hour.

${byAdministrator
    ? 'If you did not expect this, contact an administrator.'
    : 'If you did not request this reset, please ignore this email.'}

${WORKFLOW_GUIDE_TEXT}
`;
  try {
    const result = await sendMail({ to: email, replyTo: REPLY_TO, subject: 'Reset your Naoero Treasury account password', text });
    return result?.skipped ? { sent: false, reason: result.reason } : { sent: true };
  } catch (err) {
    console.error('Failed to send password reset email', err);
    return { sent: false, reason: 'send_failed' };
  }
}
