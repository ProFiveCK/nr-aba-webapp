import express from 'express';
import bcrypt from 'bcryptjs';
import { body, param, handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import {
  generateTempPassword,
  allowedPresetsForUnits,
  loadCapabilities,
  loadCapabilitiesFor,
  requireAuth,
  reviewerAllowedPresets,
  reviewerSummary,
  setCapabilities,
} from '../services/authService.js';
import { actorFrom, recordAudit } from '../services/auditService.js';
import { clearLoginAttempts } from '../services/loginAttempts.js';
import { changeAccountEmail } from '../services/accountEmail.js';
import { emailResetLink } from '../services/passwordResetLink.js';
import { withTransaction } from '../lib/transaction.js';
import { ServiceError } from '../lib/serviceError.js';
import {
  encryptSmtpPass,
  mailTransport,
  refreshTestingModeSetting,
  reloadMailTransport,
  sendMail,
  sendReviewerWelcomeEmail,
} from '../services/mailService.js';
import { lowerEmail } from '../utils/helpers.js';
import {
  ACCOUNT_ROLES,
  ACCOUNT_STATUSES,
  ALL_CAPABILITIES,
  BANK_PRESET_KEYS,
  CAPABILITY_CATALOGUE,
  FRONTEND_BASE_URL,
  PASS_HASH_ROUNDS,
  PASSWORD_MIN_LENGTH,
  PREFERENCE_KEYS,
  REPLY_TO,
  ROLE_CAPABILITIES,
  LEAVE_ONLY_CAPABILITIES,
  SIGNUP_APP_IDS,
  SIGNUP_ROLES,
  SMTP_FROM,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_SECURE,
  SMTP_USER,
  WORKFLOW_GUIDE_TEXT,
  capabilitiesForApps,
} from '../config.js';

const router = express.Router();

// The reviewers.permissions column holds notification preferences only; access
// is granted through capabilities, which the account page shows and edits.
function preferencePatch(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ServiceError(400, 'permissions must be an object.');
  }
  for (const [key, setting] of Object.entries(value)) {
    if (!PREFERENCE_KEYS.includes(key)) {
      throw new ServiceError(400, `"${key}" is not a notification preference. Grant access with capabilities instead.`);
    }
    if (typeof setting !== 'boolean') throw new ServiceError(400, `"${key}" must be true or false.`);
  }
  return value;
}

// ===== Signup Request =====
// List pending signup requests (admin only)
router.get('/admin/signup-requests', requireAuth(['admin']), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT sr.id,
            sr.email,
            sr.name,
            sr.department_code,
            sr.requested_role,
            sr.status,
            sr.created_at,
            sr.reviewed_at,
            sr.reviewer_id,
            sr.review_comment,
            sr.email_verified_at,
            rv.display_name AS reviewer_name,
            rv.email       AS reviewer_email
       FROM signup_requests sr
       LEFT JOIN reviewers rv ON rv.id = sr.reviewer_id
      -- A request no one has confirmed from its mailbox is not shown: anyone
      -- can type a colleague's address into the sign-up form.
      WHERE sr.email_verified_at IS NOT NULL OR sr.status <> 'pending'
      ORDER BY sr.created_at DESC`
  );
  res.json(rows);
});

// Approve signup request (admin only). The admin may override the requested role
// by passing `role` in the body (e.g. correcting a wrong app selection).
router.post('/admin/signup-requests/:id/approve', requireAuth(['admin']), [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const requestId = req.params.id;
  const reviewerId = req.user.id;
  const { review_comment } = req.body || {};
  const requestedRoleOverride = req.body.role;

  // The account, its access and the request's new status are saved together
  // or not at all, so a failure cannot leave an account without its access or
  // a request approved twice. The welcome email goes only after that commit.
  let approved;
  try {
    approved = await withTransaction(pool, async (client) => {
      const { rows: [reqData] } = await client.query('SELECT * FROM signup_requests WHERE id = $1 FOR UPDATE', [requestId]);
      if (!reqData) throw new ServiceError(404, 'Signup request not found.');
      if (reqData.status !== 'pending') throw new ServiceError(400, 'Request already processed.');
      if (!reqData.email_verified_at) {
        throw new ServiceError(409, 'This person has not confirmed their email address yet.');
      }
      const requestedRole = requestedRoleOverride || reqData.requested_role || 'user';
      if (!SIGNUP_ROLES.includes(requestedRole) && requestedRole !== 'admin') {
        throw new ServiceError(400, 'Invalid role.');
      }
      // Apps the person asked for, unless the admin overrode the selection.
      const approvedApps = Array.isArray(req.body.apps)
        ? req.body.apps.filter((a) => SIGNUP_APP_IDS.includes(a))
        : (reqData.requested_apps || []);

      const { rows: [created] } = await client.query(
        `INSERT INTO reviewers (email, display_name, role, status, password_hash, must_change_password, department_code, permissions)
         VALUES ($1, $2, $3, 'active', $4, FALSE, $5, $6) RETURNING id`,
        [reqData.email, reqData.name, requestedRole, reqData.password_hash, reqData.department_code, '{}']
      );
      const capabilities = await setCapabilities(created.id, [
        ...(ROLE_CAPABILITIES[requestedRole] ?? []),
        ...capabilitiesForApps(approvedApps),
      ], reviewerId, client);
      await client.query(
        `UPDATE signup_requests SET status = 'approved', reviewed_at = NOW(), reviewer_id = $1, review_comment = $2, requested_role = $3 WHERE id = $4`,
        [reviewerId, review_comment || null, requestedRole, requestId]
      );
      await recordAudit({
        client,
        actor: actorFrom(req),
        action: 'signup.approve',
        entityType: 'reviewer',
        entityId: created.id,
        after: { email: reqData.email, role: requestedRole, capabilities },
        metadata: { signup_request_id: requestId, comment: review_comment || null },
      });
      return reqData;
    });
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    if (err.code === '23505') {
      return res.status(409).json({ message: 'Account with this email already exists.' });
    }
    console.error('Failed to approve signup request', err);
    return res.status(500).json({ message: 'Unable to approve signup request.' });
  }

  try {
    await sendMail({
      to: approved.email,
      subject: 'Your Naoero Treasury account is approved',
      text: `Hello ${approved.name},\n\nYour account request has been approved. You may now sign in at ${FRONTEND_BASE_URL} using your email and password.\n\n${WORKFLOW_GUIDE_TEXT}\n\nIf you have questions, reply to this email.`
    });
  } catch (err) {
    console.error('Account approved but the approval email could not be sent', err);
  }
  res.json({ message: 'Signup request approved and user notified.' });
});

// Reject signup request (admin only)
router.post('/admin/signup-requests/:id/reject', requireAuth(['admin']), async (req, res) => {
  const requestId = req.params.id;
  const reviewerId = req.user.id;
  const { review_comment } = req.body || {};
  const { rows } = await pool.query('SELECT * FROM signup_requests WHERE id = $1', [requestId]);
  if (!rows.length) return res.status(404).json({ message: 'Signup request not found.' });
  const reqData = rows[0];
  if (reqData.status !== 'pending') return res.status(400).json({ message: 'Request already processed.' });
  await pool.query(
    `UPDATE signup_requests SET status = 'rejected', reviewed_at = NOW(), reviewer_id = $1, review_comment = $2 WHERE id = $3`,
    [reviewerId, review_comment || null, requestId]
  );
  await recordAudit({
    actor: actorFrom(req),
    action: 'signup.reject',
    entityType: 'signup_request',
    entityId: requestId,
    before: { email: reqData.email, requested_role: reqData.requested_role },
    metadata: { comment: review_comment || null },
  });
  // Optionally notify user of rejection
  await sendMail({
    to: reqData.email,
    subject: 'Your Naoero Treasury account request was rejected',
    text: `Hello ${reqData.name},\n\nYour account request was not approved. Reason: ${review_comment || 'No reason provided.'}\n\nIf you have questions, reply to this email.`
  });
  res.json({ message: 'Signup request rejected.' });
});

// ===== Account management (admin) =====

// ===== Department Profiles =====
router.get('/department-profiles/active', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, department_code, division_code, name
         FROM department_profiles
        ORDER BY department_code, division_code`
    );
    res.json(rows.map((row) => ({
      ...row,
      division_code: row.division_code || '00',
    })));
  } catch (err) {
    console.error('Failed to load active department profiles', err);
    res.status(500).json({ message: 'Unable to load department profiles.' });
  }
});

router.get('/department-profiles', requireAuth(['admin']), async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, department_code, division_code, name, allowed_bank_presets, created_at, updated_at
         FROM department_profiles
        ORDER BY department_code, division_code`
    );
    res.json(rows.map((row) => ({
      ...row,
      division_code: row.division_code || '00',
      allowed_bank_presets: Array.isArray(row.allowed_bank_presets) ? row.allowed_bank_presets : [],
    })));
  } catch (err) {
    console.error('Failed to load department profiles', err);
    res.status(500).json({ message: 'Unable to load department profiles.' });
  }
});

router.post(
  '/department-profiles',
  requireAuth(['admin']),
  [
    body('department_code').isString().trim().matches(/^\d{2}$/),
    body('division_code').optional({ nullable: true }).isString().trim().matches(/^\d{2}$/),
    body('name').isString().trim().isLength({ min: 1, max: 200 }),
    body('allowed_bank_presets').isArray({ min: 1, max: BANK_PRESET_KEYS.length }),
    body('allowed_bank_presets.*').isString().isIn(BANK_PRESET_KEYS),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const departmentCode = String(req.body.department_code).trim();
    const divisionCode = String(req.body.division_code || '00').trim() || '00';
    const name = String(req.body.name).trim();
    const presets = Array.from(new Set(req.body.allowed_bank_presets.filter((k) => BANK_PRESET_KEYS.includes(k))));
    try {
      const { rows } = await pool.query(
        `INSERT INTO department_profiles (department_code, division_code, name, allowed_bank_presets)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (department_code, division_code)
         DO UPDATE SET name = EXCLUDED.name,
                       allowed_bank_presets = EXCLUDED.allowed_bank_presets,
                       updated_at = NOW()
         RETURNING id, department_code, division_code, name, allowed_bank_presets, created_at, updated_at`,
        [departmentCode, divisionCode, name, presets]
      );
      await recordAudit({
        actor: actorFrom(req),
        action: 'department_profile.save',
        entityType: 'department_profile',
        entityId: rows[0].id,
        after: rows[0],
      });
      res.status(201).json({ profile: rows[0] });
    } catch (err) {
      console.error('Failed to save department profile', err);
      res.status(500).json({ message: 'Unable to save department profile.' });
    }
  }
);

router.put(
  '/department-profiles/:id',
  requireAuth(['admin']),
  [
    param('id').isUUID(),
    body('department_code').optional().isString().trim().matches(/^\d{2}$/),
    body('division_code').optional({ nullable: true }).isString().trim().matches(/^\d{2}$/),
    body('name').optional().isString().trim().isLength({ min: 1, max: 200 }),
    body('allowed_bank_presets').optional().isArray({ min: 1, max: BANK_PRESET_KEYS.length }),
    body('allowed_bank_presets.*').optional().isString().isIn(BANK_PRESET_KEYS),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const id = req.params.id;
    const patch = {};
    if (req.body.department_code !== undefined) patch.department_code = String(req.body.department_code).trim();
    if (req.body.division_code !== undefined) patch.division_code = String(req.body.division_code || '00').trim() || '00';
    if (req.body.name !== undefined) patch.name = String(req.body.name).trim();
    if (req.body.allowed_bank_presets !== undefined) {
      patch.allowed_bank_presets = Array.from(new Set(req.body.allowed_bank_presets.filter((k) => BANK_PRESET_KEYS.includes(k))));
    }
    if (!Object.keys(patch).length) {
      res.status(400).json({ message: 'No fields to update.' });
      return;
    }
    const fields = [];
    const values = [];
    Object.entries(patch).forEach(([key, value]) => {
      values.push(value);
      fields.push(`${key} = $${values.length}`);
    });
    fields.push('updated_at = NOW()');
    values.push(id);
    try {
      const { rows } = await pool.query(
        `UPDATE department_profiles SET ${fields.join(', ')} WHERE id = $${values.length}
         RETURNING id, department_code, division_code, name, allowed_bank_presets, created_at, updated_at`,
        values
      );
      if (!rows.length) {
        res.status(404).json({ message: 'Department profile not found.' });
        return;
      }
      await recordAudit({
        actor: actorFrom(req),
        action: 'department_profile.update',
        entityType: 'department_profile',
        entityId: rows[0].id,
        after: rows[0],
      });
      res.json({ profile: rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        res.status(409).json({ message: 'A profile already exists for this department and division.' });
        return;
      }
      console.error('Failed to update department profile', err);
      res.status(500).json({ message: 'Unable to update department profile.' });
    }
  }
);

router.delete(
  '/department-profiles/:id',
  [requireAuth(['admin']), param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { rows: deleted } = await pool.query('DELETE FROM department_profiles WHERE id = $1 RETURNING *', [req.params.id]);
    if (!deleted.length) {
      res.status(404).json({ message: 'Department profile not found.' });
      return;
    }
    await recordAudit({
      actor: actorFrom(req),
      action: 'department_profile.delete',
      entityType: 'department_profile',
      entityId: deleted[0].id,
      before: deleted[0],
    });
    res.status(204).send();
  }
);

// Capabilities granted to the account itself, apart from those derived from its role,
// legacy permissions or scoped Leave access. The edit form must save only these back.
async function explicitCapabilities(ids) {
  if (!ids.length) return [];
  const { rows } = await pool.query(
    'SELECT reviewer_id, array_agg(capability ORDER BY capability) AS caps FROM reviewer_capabilities WHERE reviewer_id = ANY($1::uuid[]) GROUP BY reviewer_id',
    [ids]);
  const byId = new Map(rows.map((r) => [r.reviewer_id, r.caps]));
  return ids.map((id) => byId.get(id) || []);
}

// ===== Account management (admin) =====
// Capability catalogue, so the admin UI renders its checkboxes from data
// rather than hardcoding them for each new app.
router.get('/capability-catalogue', requireAuth(['admin']), (_req, res) => {
  res.json({ groups: CAPABILITY_CATALOGUE, role_capabilities: ROLE_CAPABILITIES, leave_only_capabilities: LEAVE_ONLY_CAPABILITIES });
});

router.get('/reviewers', requireAuth(['admin']), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id, email, display_name, role, status, must_change_password, last_login_at, created_at, updated_at,
            department_code, division_code, notify_on_submission, permissions, account_type
       FROM reviewers
      ORDER BY LOWER(COALESCE(NULLIF(display_name, ''), email)) ASC`
  );
  // A fixed number of queries however many accounts there are.
  const ids = rows.map((row) => row.id);
  const [explicit, capabilities, presets] = await Promise.all([
    explicitCapabilities(ids), loadCapabilitiesFor(ids), allowedPresetsForUnits(rows),
  ]);
  res.json(rows.map((row, i) => ({
    ...reviewerSummary(row, presets[i], capabilities[i]),
    explicit_capabilities: explicit[i],
  })));
});

router.post(
  '/reviewers',
  requireAuth(['admin']),
  [
    body('email').isEmail(),
    body('display_name').optional({ nullable: true }).isString().isLength({ min: 0, max: 200 }),
    body('role').optional().isIn(ACCOUNT_ROLES),
    body('status').optional().isIn(ACCOUNT_STATUSES),
    body('password').optional().isString().isLength({ min: PASSWORD_MIN_LENGTH, max: 128 })
      .withMessage(`Passwords must be at least ${PASSWORD_MIN_LENGTH} characters.`),
    body('department_code').optional({ nullable: true }).matches(/^\d{2}$/),
    body('division_code').optional({ nullable: true }).matches(/^\d{2}$/),
    body('notify_on_submission').optional().isBoolean(),
    body('send_email').optional().isBoolean(),
    body('capabilities').optional().isArray(),
    body('capabilities.*').isIn(ALL_CAPABILITIES)
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const email = lowerEmail(req.body.email);
    const displayName = req.body.display_name?.trim() || null;
    // The least access is the safe default; the page always sends a role.
    const role = req.body.role || 'user';
    const status = req.body.status || 'active';
    const departmentCode = req.body.department_code ? String(req.body.department_code).trim() : null;
    const divisionCodeRaw = req.body.division_code ? String(req.body.division_code).trim() : null;
    const divisionCode = divisionCodeRaw || '00';
    if (role === 'user' && !departmentCode) {
      res.status(400).json({ message: 'Department Head is required for user accounts.' });
      return;
    }
    let notifyOnSubmission;
    if (role === 'reviewer') {
      if (req.body.notify_on_submission === undefined || req.body.notify_on_submission === null) {
        notifyOnSubmission = true;
      } else {
        notifyOnSubmission = req.body.notify_on_submission === true;
      }
    } else if (role === 'admin') {
      notifyOnSubmission = req.body.notify_on_submission === true;
    } else {
      notifyOnSubmission = false;
    }
    let permissions = {};
    if (req.body.permissions !== undefined) {
      try {
        permissions = preferencePatch(req.body.permissions) || {};
      } catch (err) {
        res.status(err.status || 400).json({ message: err.message });
        return;
      }
    }
    let password = req.body.password || '';
    let generated = false;
    if (!password) {
      password = generateTempPassword();
      generated = true;
    }
    const passwordHash = await bcrypt.hash(password, PASS_HASH_ROUNDS);
    try {
      const { rows } = await pool.query(
        `INSERT INTO reviewers (email, display_name, role, status, password_hash, must_change_password, department_code, division_code, notify_on_submission, permissions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
         RETURNING id, email, display_name, role, status, must_change_password, last_login_at, created_at, updated_at,
                   department_code, division_code, notify_on_submission, permissions, account_type`,
        [email, displayName, role, status, passwordHash, true, departmentCode, divisionCode, notifyOnSubmission, permissions]
      );
      const reviewer = rows[0];
      await recordAudit({
        actor: actorFrom(req),
        action: 'reviewer.create',
        entityType: 'reviewer',
        entityId: reviewer.id,
        after: {
          email: reviewer.email, role: reviewer.role, status: reviewer.status,
          department_code: reviewer.department_code, permissions: reviewer.permissions,
        },
        metadata: { temporary_password: generated },
      });
      const sendEmail = req.body.send_email === true;
      if (sendEmail) {
        try {
          await sendReviewerWelcomeEmail(reviewer, password);
        } catch (err) {
          console.error('Failed to send reviewer welcome email', err);
        }
      }
      // Without an explicit choice the role's starting set is written down as
      // ordinary grants; a role adds nothing at request time.
      const granted = await setCapabilities(reviewer.id, req.body.capabilities ?? ROLE_CAPABILITIES[role] ?? [], req.user.id);
      await recordAudit({
        actor: actorFrom(req),
        action: 'reviewer.capabilities.set',
        entityType: 'reviewer',
        entityId: reviewer.id,
        after: { capabilities: granted },
      });
      const allowedPresets = await reviewerAllowedPresets(reviewer.id);
      res.status(201).json({ reviewer: reviewerSummary(reviewer, allowedPresets, await loadCapabilities(reviewer.id)), temporary_password: generated ? password : undefined });
    } catch (err) {
      if (err.code === '23505') {
        res.status(409).json({ message: 'Account with this email already exists.' });
        return;
      }
      console.error('Failed to create account', err);
      res.status(500).json({ message: 'Unable to create account.' });
    }
  }
);

router.put(
  '/reviewers/:id',
  requireAuth(['admin']),
  [
    param('id').isUUID(),
    body('display_name').optional({ nullable: true }).isString().isLength({ min: 0, max: 200 }),
    body('role').optional().isIn(ACCOUNT_ROLES),
    body('status').optional().isIn(ACCOUNT_STATUSES),
    body('department_code').optional({ nullable: true }).matches(/^\d{2}$/),
    body('division_code').optional({ nullable: true }).matches(/^\d{2}$/),
    body('notify_on_submission').optional().isBoolean(),
    body('permissions').optional().custom((value) => {
      preferencePatch(value);
      return true;
    }),
    body('capabilities').optional().isArray(),
    body('capabilities.*').isIn(ALL_CAPABILITIES)
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const reviewerId = req.params.id;
    const actor = actorFrom(req);
    const updated = await withTransaction(pool, async (client) => {
      const { rows: [existing] } = await client.query(
        `SELECT id, email, display_name, role, status, department_code, division_code, notify_on_submission, permissions, account_type
           FROM reviewers WHERE id = $1 FOR UPDATE`,
        [reviewerId]
      );
      if (!existing) throw new ServiceError(404, 'Account not found.');
      if (existing.account_type === 'employee' && req.body.role && req.body.role !== 'user') {
        throw new ServiceError(400, 'Employee-only accounts use explicit Leave grants. Keep the user role.');
      }
      const patch = {};
      if (req.body.display_name !== undefined) {
        patch.display_name = req.body.display_name === null ? null : (req.body.display_name?.trim() || null);
      }
      if (req.body.role !== undefined) patch.role = req.body.role;
      if (req.body.status !== undefined) patch.status = req.body.status;
      if (req.body.department_code !== undefined) {
        const dept = req.body.department_code ? String(req.body.department_code).trim() : null;
        patch.department_code = dept || null;
      }
      if (req.body.division_code !== undefined) {
        patch.division_code = req.body.division_code ? String(req.body.division_code).trim() : '00';
      }
      if (req.body.notify_on_submission !== undefined) {
        patch.notify_on_submission = req.body.notify_on_submission === true;
      }
      if (req.body.permissions !== undefined) {
        // Merged into what is stored, so a caller sends only the keys it means to change.
        // Replacing the map is how derived access used to get saved as if it were chosen.
        patch.permissions = req.body.permissions === null ? null : { ...(existing.permissions || {}), ...req.body.permissions };
      }

      const finalRole = patch.role ?? existing.role;
      const finalDept = Object.prototype.hasOwnProperty.call(patch, 'department_code')
        ? patch.department_code
        : existing.department_code;
      if (existing.account_type !== 'employee' && finalRole === 'user' && !finalDept) {
        throw new ServiceError(400, 'Department Head is required for user accounts.');
      }
      if (!['reviewer', 'admin'].includes(finalRole)) patch.notify_on_submission = false;

      // Delete already refuses to remove the last administrator; demoting or deactivating one
      // must too. The lock stops two administrators removing each other at the same moment.
      if (existing.role === 'admin' && existing.status === 'active'
        && ((patch.role !== undefined && patch.role !== 'admin') || patch.status === 'inactive')) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('reviewer-admins'))");
        const { rows: [others] } = await client.query(
          "SELECT count(*)::int AS n FROM reviewers WHERE role = 'admin' AND status = 'active' AND id <> $1", [reviewerId]);
        if (!others.n) throw new ServiceError(400, 'At least one admin account must remain.');
      }

      patch.division_code = Object.prototype.hasOwnProperty.call(patch, 'division_code')
        ? patch.division_code
        : (existing.division_code || '00');

      const fields = [];
      const values = [];
      Object.entries(patch).forEach(([key, value]) => {
        if (value === undefined) return;
        if (key === 'permissions') {
          values.push(value === null ? null : JSON.stringify(value));
          fields.push(`${key} = $${values.length}::jsonb`);
        } else {
          values.push(value);
          fields.push(`${key} = $${values.length}`);
        }
      });
      if (!fields.length && req.body.capabilities === undefined) throw new ServiceError(400, 'No fields to update.');

      if (fields.length) {
        fields.push('updated_at = NOW()');
        values.push(reviewerId);
        await client.query(`UPDATE reviewers SET ${fields.join(', ')} WHERE id = $${values.length}`, values);
        const changed = Object.keys(patch).filter((key) => JSON.stringify(patch[key]) !== JSON.stringify(existing[key]));
        if (changed.length) {
          await recordAudit({
            client, actor, action: 'reviewer.update', entityType: 'reviewer', entityId: reviewerId,
            before: Object.fromEntries(changed.map((key) => [key, existing[key]])),
            after: Object.fromEntries(changed.map((key) => [key, patch[key]])),
          });
        }
      }

      if (req.body.capabilities !== undefined) {
        const { rows: heldBefore } = await client.query(
          'SELECT capability FROM reviewer_capabilities WHERE reviewer_id = $1 ORDER BY capability', [reviewerId]);
        const before = heldBefore.map((r) => r.capability);
        const after = (await setCapabilities(reviewerId, req.body.capabilities, req.user.id, client)).sort();
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          await recordAudit({
            client, actor, action: 'reviewer.capabilities.set', entityType: 'reviewer', entityId: reviewerId,
            before: { capabilities: before }, after: { capabilities: after },
          });
        }
      }

      const { rows: [row] } = await client.query(
        `SELECT id, email, display_name, role, status, last_login_at, created_at, updated_at,
                must_change_password, department_code, division_code, notify_on_submission, permissions, account_type
           FROM reviewers WHERE id = $1`,
        [reviewerId]
      );
      return row;
    });

    const allowedPresets = await reviewerAllowedPresets(updated.id);
    const [explicit] = await explicitCapabilities([updated.id]);
    res.json({ reviewer: { ...reviewerSummary(updated, allowedPresets, await loadCapabilities(updated.id)), explicit_capabilities: explicit } });
  }
);

// Either a temporary password, shown once to the administrator to pass on, or
// a reset link emailed to the account's address. No password is emailed.
router.post(
  '/reviewers/:id/reset-password',
  requireAuth(['admin']),
  [
    param('id').isUUID(),
    body('method').optional().isIn(['temporary_password', 'email_link']),
    body('new_password').optional({ nullable: true }).isString().isLength({ min: PASSWORD_MIN_LENGTH, max: 128 })
      .withMessage(`Passwords must be at least ${PASSWORD_MIN_LENGTH} characters.`),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const reviewerId = req.params.id;
    const method = req.body.method || 'temporary_password';
    const { rows } = await pool.query(
      `SELECT id, email, display_name, role, status, must_change_password, last_login_at, created_at, updated_at,
              department_code, division_code, notify_on_submission, permissions, account_type
         FROM reviewers WHERE id = $1`,
      [reviewerId]
    );
    if (!rows.length) {
      res.status(404).json({ message: 'Account not found.' });
      return;
    }
    const reviewer = rows[0];

    // The link leaves the current password and sessions alone until it is used.
    if (method === 'email_link') {
      const refused = !reviewer.email ? 'This account has no email address.'
        : reviewer.status !== 'active' ? 'This account is inactive.' : null;
      if (refused) {
        res.status(409).json({ message: refused });
        return;
      }
      const { sent, reason } = await emailResetLink(reviewer, { byAdministrator: true });
      if (!sent) {
        res.status(503).json({ message: reason === 'testing_mode' ? 'Testing mode is on, so no email was sent.' : 'The email could not be sent.' });
        return;
      }
      await recordAudit({
        actor: actorFrom(req),
        action: 'reviewer.password_reset',
        entityType: 'reviewer',
        entityId: reviewerId,
        metadata: { email: reviewer.email, method },
      });
      res.json({ emailed_to: reviewer.email });
      return;
    }

    let password = req.body.new_password || '';
    let generated = false;
    if (!password) {
      password = generateTempPassword();
      generated = true;
    }
    const hash = await bcrypt.hash(password, PASS_HASH_ROUNDS);
    await pool.query('UPDATE reviewers SET password_hash = $1, must_change_password = TRUE, updated_at = NOW() WHERE id = $2', [hash, reviewerId]);
    await clearLoginAttempts(reviewer.email);
    // Login lockouts are keyed by account id, so an email-only clear left the account locked.
    await clearLoginAttempts(`account:${reviewerId}`);
    await pool.query('DELETE FROM reviewer_sessions WHERE reviewer_id = $1', [reviewerId]);
    reviewer.must_change_password = true;
    await recordAudit({
      actor: actorFrom(req),
      action: 'reviewer.password_reset',
      entityType: 'reviewer',
      entityId: reviewerId,
      metadata: { email: reviewer.email, method, temporary_password: generated },
    });
    const allowedPresets = await reviewerAllowedPresets(reviewer.id);
    res.json({ reviewer: reviewerSummary(reviewer, allowedPresets, await loadCapabilities(reviewer.id)), temporary_password: generated ? password : undefined });
  }
);

// The email is the login ID, so changing it is its own action with its own side
// effects (sessions, reset links, Google link, employee contact), not a field of PUT.
router.post(
  '/reviewers/:id/email',
  requireAuth(['admin']),
  [
    param('id').isUUID(),
    body('email').isString().trim().isEmail().isLength({ max: 254 }),
    body('reason').isString().trim().isLength({ min: 10, max: 1000 }),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    res.json(await changeAccountEmail(pool, {
      reviewerId: req.params.id, email: req.body.email, reason: req.body.reason, actor: actorFrom(req),
    }));
  }
);

router.delete(
  '/reviewers/:id',
  requireAuth(['admin']),
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const targetId = req.params.id;
    if (targetId === req.user.id) {
      res.status(400).json({ message: 'You cannot delete your own account.' });
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: targetRows } = await client.query(
        'SELECT id, email, display_name, role, status FROM reviewers WHERE id = $1 FOR UPDATE',
        [targetId]
      );
      if (!targetRows.length) {
        await client.query('ROLLBACK');
        res.status(404).json({ message: 'Account not found.' });
        return;
      }
      const target = targetRows[0];
      // Same rule and lock as demoting or deactivating: at least one active
      // administrator must remain, and two administrators cannot remove each
      // other at the same moment. Inactive administrators cannot sign in, so
      // they do not count.
      if (target.role === 'admin' && target.status === 'active') {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('reviewer-admins'))");
        const { rows: [others] } = await client.query(
          "SELECT count(*)::int AS n FROM reviewers WHERE role = 'admin' AND status = 'active' AND id <> $1", [targetId]);
        if (!others.n) {
          await client.query('ROLLBACK');
          res.status(400).json({ message: 'At least one admin account must remain.' });
          return;
        }
      }

      await client.query('UPDATE batch_archives SET submitted_by = NULL WHERE submitted_by = $1', [targetId]);
      await client.query('UPDATE batch_reviews SET actor_id = NULL WHERE actor_id = $1', [targetId]);
      await client.query('UPDATE signup_requests SET reviewer_id = NULL WHERE reviewer_id = $1', [targetId]);
      await client.query('DELETE FROM reviewers WHERE id = $1', [targetId]);
      await client.query('COMMIT');
      await recordAudit({
        actor: actorFrom(req),
        action: 'reviewer.delete',
        entityType: 'reviewer',
        entityId: targetId,
        before: target,
      });
      res.status(204).send();
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Failed to delete reviewer', err);
      res.status(500).json({ message: 'Unable to delete account.' });
    } finally {
      client.release();
    }
  }
);

router.get('/admin/testing-mode', requireAuth(['admin']), async (_req, res) => {
  try {
    const state = await refreshTestingModeSetting();
    res.json(state);
  } catch (err) {
    res.status(500).json({ message: 'Unable to load testing mode setting.' });
  }
});

router.post(
  '/admin/testing-mode',
  [requireAuth(['admin']), body('enabled').isBoolean()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const enabled = !!req.body.enabled;
    const actorId = req.user?.id || null;
    try {
      await pool.query(
        `INSERT INTO reviewer_settings (id, testing_mode, testing_mode_set_at, testing_mode_set_by, updated_at)
         VALUES (TRUE, $1, NOW(), $2, NOW())
         ON CONFLICT (id) DO UPDATE
           SET testing_mode = EXCLUDED.testing_mode,
               testing_mode_set_at = EXCLUDED.testing_mode_set_at,
               testing_mode_set_by = EXCLUDED.testing_mode_set_by,
               updated_at = NOW()`,
        [enabled, actorId]
      );
      await recordAudit({
        actor: actorFrom(req),
        action: 'settings.testing_mode',
        entityType: 'settings',
        entityId: 'testing_mode',
        after: { enabled },
      });
      const state = await refreshTestingModeSetting();
      res.json(state);
    } catch (err) {
      console.error('Failed to update testing mode setting', err);
      res.status(500).json({ message: 'Unable to update testing mode.' });
    }
  }
);

// ========== SMTP SETTINGS ENDPOINTS ==========

// Get current SMTP settings (password masked)
router.get('/admin/smtp-settings', requireAuth(['admin']), async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT smtp_host, smtp_port, smtp_secure, smtp_user, from_email, reply_to_email, support_email, updated_at
      FROM smtp_settings WHERE id = TRUE
    `);
    
    if (rows.length > 0) {
      res.json({ ...rows[0], configured: true, source: 'database' });
    } else {
      // Return environment variable defaults
      res.json({
        configured: !!SMTP_HOST,
        source: 'environment',
        smtp_host: SMTP_HOST || '',
        smtp_port: SMTP_PORT,
        smtp_secure: SMTP_SECURE,
        smtp_user: SMTP_USER || '',
        from_email: SMTP_FROM,
        reply_to_email: REPLY_TO || '',
        support_email: ''
      });
    }
  } catch (err) {
    console.error('Failed to load SMTP settings:', err);
    res.status(500).json({ message: 'Failed to load SMTP settings.' });
  }
});

// Update SMTP settings
router.post(
  '/admin/smtp-settings',
  [
    requireAuth(['admin']),
    body('smtp_host').isString().trim().notEmpty(),
    body('smtp_port').isInt({ min: 1, max: 65535 }),
    body('smtp_secure').isBoolean(),
    body('smtp_user').optional().isString().trim(),
    body('smtp_pass').optional().isString(),
    body('from_email').isEmail(),
    body('reply_to_email').optional().isEmail(),
    body('support_email').optional().isEmail()
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    
    try {
      const { smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass, from_email, reply_to_email, support_email } = req.body;
      const actorId = req.user?.id || null;
      
      // Encrypt the SMTP password at rest with AES-256-GCM (requires SMTP_ENC_KEY).
      // If SMTP_ENC_KEY is unset this degrades to legacy plaintext storage with a startup warning.
      const passEncrypted = smtp_pass ? encryptSmtpPass(smtp_pass) : null;
      
      await pool.query(`
        INSERT INTO smtp_settings (id, smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_encrypted, from_email, reply_to_email, support_email, updated_at, updated_by)
        VALUES (TRUE, $1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9)
        ON CONFLICT (id) DO UPDATE SET
          smtp_host = EXCLUDED.smtp_host,
          smtp_port = EXCLUDED.smtp_port,
          smtp_secure = EXCLUDED.smtp_secure,
          smtp_user = EXCLUDED.smtp_user,
          smtp_pass_encrypted = CASE WHEN $5 IS NULL THEN smtp_settings.smtp_pass_encrypted ELSE EXCLUDED.smtp_pass_encrypted END,
          from_email = EXCLUDED.from_email,
          reply_to_email = EXCLUDED.reply_to_email,
          support_email = EXCLUDED.support_email,
          updated_at = NOW(),
          updated_by = EXCLUDED.updated_by
      `, [smtp_host, smtp_port, smtp_secure, smtp_user, passEncrypted, from_email, reply_to_email, support_email, actorId]);
      
      await recordAudit({
        actor: actorFrom(req),
        action: 'settings.smtp',
        entityType: 'settings',
        entityId: 'smtp',
        after: { smtp_host, smtp_port, smtp_secure, smtp_user, from_email, reply_to_email, support_email },
        metadata: { password_changed: Boolean(smtp_pass) },
      });

      // Reload mail transport with new settings
      await reloadMailTransport();
      
      res.json({ message: 'SMTP settings updated successfully.' });
    } catch (err) {
      console.error('Failed to update SMTP settings:', err);
      res.status(500).json({ message: 'Failed to update SMTP settings.' });
    }
  }
);

// Test SMTP connection
router.post('/admin/smtp-settings/test', [
  requireAuth(['admin']),
  body('test_email').isEmail().normalizeEmail()
], async (req, res) => {
  if (!handleValidation(req, res)) return;
  try {
    if (!mailTransport) {
      res.status(400).json({ success: false, message: 'SMTP not configured.' });
      return;
    }
    
    // Verify connection
    await mailTransport.verify();
    
    const testEmail = req.body.test_email;
    await sendMail({
      to: testEmail,
      subject: 'Naoero Treasury Portal - SMTP Test',
      text: `This is a test email from the Naoero Treasury Portal.\n\nSent at: ${new Date().toISOString()}\n\nIf you receive this, your SMTP settings are working correctly.`
    });
    res.json({ success: true, message: `Test email sent to ${testEmail}` });
  } catch (err) {
    console.error('SMTP test failed:', err);
    res.status(400).json({ success: false, message: err.message || 'SMTP test failed.' });
  }
});

export default router;
