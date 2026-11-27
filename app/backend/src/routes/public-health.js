import express from 'express';
import { body, param } from '../middleware/validation.js';
import { handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import { withTransaction } from '../lib/transaction.js';
import { requirePermission } from '../services/authService.js';
import { encryptSecret, decryptSecret } from '../services/encryption.js';
import { recordAudit } from '../services/auditService.js';
import { PERMISSIONS, PUBLIC_HEALTH_TIERS } from '../config.js';
import { collectUpdates, buildUpdateAssignments } from '../lib/sqlUpdate.js';
import { ServiceError, notFound } from '../lib/serviceError.js';
import {
  attendedNothing, bankDetailsComplete, departmentLabel, levelRank, newCardCode, paidByDefault, participantCode, payWindow, tally,
} from '../lib/fitForDutyRules.js';
import {
  attendanceBy, heldSessions, loadOwnRecord, loadParticipantRecord, loadParticipantSummaries, loadProgrammeSettings,
} from '../services/publicHealthRecords.js';
import attendanceRouter from './public-health-attendance.js';

const router = express.Router();
const STAFF = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS);

// The participant master record: every field a create, import or edit may
// set, validated and cleaned the same way for all three.
const PARTICIPANT_FIELDS = [
  'full_name', 'bank_bsb', 'bank_account_name', 'village', 'external_ref',
  'date_of_birth', 'sex', 'phone', 'workplace', 'emergency_contact', 'enrolled_on', 'consent_on',
  'department_profile_id', 'employee_id',
];
const DATE_FIELDS = new Set(['date_of_birth', 'enrolled_on', 'consent_on']);

const participantValidators = (creating) => [
  creating
    ? body('full_name').isString().trim().notEmpty().withMessage('Enter the participant\'s full name.')
    : body('full_name').optional().isString().trim().notEmpty().withMessage('The full name cannot be blank.'),
  body('bank_bsb').optional({ nullable: true, checkFalsy: true }).matches(/^\d{3}-?\d{3}$/).withMessage('The BSB must be 6 digits, as 000-000.'),
  body('bank_account').optional({ nullable: true }).isString(),
  body('bank_account_name').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('village').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('external_ref').optional({ nullable: true }).isString().isLength({ max: 60 }),
  body('date_of_birth').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }).withMessage('The date of birth must be a date.'),
  body('sex').optional({ nullable: true, checkFalsy: true }).isIn(['female', 'male']).withMessage('Sex must be female or male.'),
  body('phone').optional({ nullable: true }).isString().isLength({ max: 40 }),
  body('workplace').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('emergency_contact').optional({ nullable: true }).isString().isLength({ max: 200 }),
  body('enrolled_on').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }).withMessage('The enrolment date must be a date.'),
  body('consent_on').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }).withMessage('The consent date must be a date.'),
  body('status').optional().isIn(['active', 'inactive']).withMessage('Status must be active or inactive.'),
  body('department_profile_id').optional({ nullable: true, checkFalsy: true }).isUUID().withMessage('Choose a department from the list.'),
  body('employee_id').optional({ nullable: true, checkFalsy: true }).isUUID().withMessage('Choose an employee from the list.'),
];

/** The fields `source` carries, trimmed, with blanks stored as null and BSBs as 000-000. */
function participantFields(source, fields = PARTICIPANT_FIELDS) {
  const picked = collectUpdates(source, fields);
  for (const [key, value] of Object.entries(picked)) {
    const text = value === null ? '' : String(value).trim();
    picked[key] = text || null;
    if (key === 'bank_bsb' && text) picked[key] = text.replace(/^(\d{3})-?(\d{3})$/, '$1-$2');
    if (DATE_FIELDS.has(key) && text) picked[key] = text.slice(0, 10);
  }
  return picked;
}

/** Plain answers for the clashes a participant record can hit. */
const duplicateReference = (err) => {
  if (err.code === '23505' && err.constraint === 'idx_ph_participants_employee') {
    return new ServiceError(409, 'This employee is already linked to another participant.');
  }
  if (err.code === '23505') return new ServiceError(409, 'Another participant already has this external reference.');
  if (err.code === '23503' && /department_profile/.test(err.constraint || '')) return new ServiceError(400, 'Choose a department from the list.');
  if (err.code === '23503' && /employee/.test(err.constraint || '')) return new ServiceError(400, 'Choose an employee from the list.');
  return err;
};

/** The employee's own department, from Department Heads, when they have one. */
async function employeeDepartment(db, employeeId) {
  const { rows: [row] } = await db.query(
    `SELECT dp.id FROM hr_employees e
       JOIN department_profiles dp ON dp.department_code = e.department_code
      WHERE e.id = $1
      ORDER BY (dp.division_code = COALESCE(NULLIF(e.division_code, ''), '00')) DESC, dp.division_code
      LIMIT 1`,
    [employeeId]
  );
  return row?.id ?? null;
}

/**
 * Inserts a participant with a new card code. A clash with an existing code
 * is vanishingly rare, so it simply tries again with another.
 */
async function insertParticipant(client, fields) {
  for (let attempt = 0; ; attempt += 1) {
    const all = { ...fields, card_code: newCardCode() };
    const columns = Object.keys(all);
    try {
      await client.query('SAVEPOINT new_participant');
      const { rows } = await client.query(
        `INSERT INTO public_health_participants (${columns.join(', ')}, card_issued_on)
         VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}, (NOW() AT TIME ZONE 'Pacific/Nauru')::date)
         RETURNING *`,
        Object.values(all)
      );
      await client.query('RELEASE SAVEPOINT new_participant');
      return rows[0];
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT new_participant');
      if (err.constraint === 'idx_ph_participants_card' && attempt < 5) continue;
      throw duplicateReference(err);
    }
  }
}

/** Each active participant's level, allowance and attendance in a pay run's window. */
async function payRunPeople(client, paidDate) {
  const { from, to } = payWindow(paidDate);
  const sessions = await heldSessions(client, from, to);
  const attended = await attendanceBy(client, sessions.map((s) => s.id));
  const { rows } = await client.query(
    `SELECT p.id, COALESCE(l.level, 'LV1') AS level, COALESCE(t.monthly_amount, 0) AS amount
       FROM public_health_participants p
       LEFT JOIN LATERAL (
         SELECT level
           FROM public_health_participant_levels
          WHERE participant_id = p.id
            AND effective_to IS NULL
          ORDER BY effective_from DESC
          LIMIT 1
       ) l ON TRUE
       LEFT JOIN public_health_tiers t ON t.code = COALESCE(l.level, 'LV1')
      WHERE p.status = 'active'`
  );
  return rows.map((row) => ({ ...row, attendance: tally(sessions, attended.get(row.id) || new Set(), from, to) }));
}

/**
 * Writes a pay run's schedule: every active participant at their current
 * level and that level's amount, paid unless they are at LV0 or came to none
 * of the sessions held in the 14 days before the pay date. Creating a pay run
 * and updating a draft both come here, so the two always agree.
 *
 * `overrides` holds the officer's own ticks and unticks, by participant id;
 * they stand while they still differ from what the rule would choose.
 */
async function writeEntries(client, period, overrides = new Map()) {
  await client.query('DELETE FROM public_health_period_entries WHERE period_id = $1', [period.id]);
  const rows = (await payRunPeople(client, period.paid_date)).map((person) => {
    const auto = paidByDefault(person.level, person.attendance);
    const chosen = overrides.has(person.id) ? overrides.get(person.id) : auto;
    const active = person.level !== 'LV0' && chosen;
    return [person.id, person.level, active, person.amount, active !== auto, person.attendance.held, person.attendance.attended];
  });
  const column = (i) => rows.map((row) => row[i]);
  const { rowCount } = await client.query(
    `INSERT INTO public_health_period_entries
       (period_id, participant_id, level, active, amount, is_manual_override, sessions_held, sessions_attended)
     SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::boolean[], $5::numeric[], $6::boolean[], $7::int[], $8::int[])`,
    [period.id, column(0), column(1), column(2), column(3), column(4), column(5), column(6)]
  );
  return rowCount;
}

/**
 * Pay runs with the review of their latest ABA batch. The batch records the
 * pay run it was generated from (metadata.period_id), so the review result is
 * read from the batch, never copied onto the pay run where the two could
 * disagree.
 */
const PERIOD_SQL = `
  SELECT p.*,
         (SELECT COUNT(*) FROM public_health_period_entries e WHERE e.period_id = p.id) AS entry_count,
         (SELECT COUNT(*) FROM public_health_period_entries e WHERE e.period_id = p.id AND e.active) AS active_count,
         b.code AS batch_code, b.stage AS review_stage, b.stage_updated_at AS reviewed_at, b.review_comments
    FROM public_health_pay_periods p
    LEFT JOIN LATERAL (
      SELECT ba.code, ba.stage, ba.stage_updated_at,
             (SELECT r.comments FROM batch_reviews r WHERE r.batch_id = ba.batch_id
               ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS review_comments
        FROM batch_archives ba
       WHERE ba.workflow_type = 'public_health'
         AND ba.deleted_at IS NULL
         AND ba.transactions->>'period_id' = p.id::text
       ORDER BY ba.created_at DESC
       LIMIT 1
    ) b ON TRUE`;

async function getPeriod(id, db = pool) {
  const { rows } = await db.query(`${PERIOD_SQL} WHERE p.id = $1`, [id]);
  return rows[0] || null;
}

// ===== Tiers =====
router.get('/tiers', requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE), async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM public_health_tiers ORDER BY sort_order');
    res.json(rows);
  } catch (err) {
    console.error('Failed to load public health tiers', err);
    res.status(500).json({ message: 'Failed to load tiers.' });
  }
});

router.put(
  '/tiers/:code',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('code').isIn(PUBLIC_HEALTH_TIERS), body('monthly_amount').isFloat({ min: 0 })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      const { rows } = await pool.query(
        `UPDATE public_health_tiers
            SET monthly_amount = $1,
                label = COALESCE($2, label),
                updated_at = NOW()
          WHERE code = $3
          RETURNING *`,
        [req.body.monthly_amount, req.body.label ?? null, req.params.code]
      );
      if (!rows.length) {
        res.status(404).json({ message: 'Tier not found.' });
        return;
      }
      await recordAudit({
        actor: req.user,
        action: 'public_health.tier.updated',
        entityType: 'public_health_tier',
        entityId: req.params.code,
        after: rows[0],
      });
      res.json(rows[0]);
    } catch (err) {
      console.error('Failed to update public health tier', err);
      res.status(500).json({ message: 'Failed to update tier.' });
    }
  }
);

// ===== Programme settings =====
router.get('/settings', requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE), async (_req, res) => {
  res.json(await loadProgrammeSettings());
});

router.put(
  '/settings',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [
    body('department_code').optional({ nullable: true, checkFalsy: true }).matches(/^\d{2}$/).withMessage('The department code is two digits.'),
    body('phase_weeks').optional().isInt({ min: 1, max: 104 }).withMessage('A phase is 1 to 104 weeks.'),
    body('attendance_percent').optional().isInt({ min: 1, max: 100 }).withMessage('Attendance needed is 1 to 100%.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const before = await loadProgrammeSettings();
    const updates = collectUpdates(req.body, ['department_code', 'phase_weeks', 'attendance_percent']);
    if ('department_code' in updates) updates.department_code = updates.department_code ? String(updates.department_code).trim() : null;
    for (const key of ['phase_weeks', 'attendance_percent']) if (key in updates) updates[key] = Number(updates[key]);
    if (Object.keys(updates).length) {
      const { clause, values } = buildUpdateAssignments({ ...updates, updated_by: req.user.id }, 0);
      await pool.query(`UPDATE public_health_settings SET ${clause}, updated_at = NOW() WHERE id = TRUE`, values);
    }
    const after = await loadProgrammeSettings();
    await recordAudit({
      actor: req.user,
      action: 'public_health.settings.updated',
      entityType: 'public_health_settings',
      entityId: 'programme',
      before: Object.fromEntries(Object.keys(updates).map((key) => [key, before[key]])),
      after: Object.fromEntries(Object.keys(updates).map((key) => [key, after[key]])),
    });
    res.json(after);
  }
);

// ===== Participants =====
// Everyone on the programme, with where they stand. Attendance staff get the
// same list without bank details.
router.get('/participants', STAFF, async (req, res) => {
  res.json(await loadParticipantSummaries(pool, { user: req.user }));
});

router.post(
  '/participants',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [...participantValidators(true), body('level').optional().isIn(PUBLIC_HEALTH_TIERS).withMessage('Choose a level.')],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const bankAccount = req.body.bank_account ? String(req.body.bank_account).trim() : null;
    const level = req.body.level || 'LV1';
    // A participant without a level row would be paid as nothing, so the two
    // inserts stand or fall together.
    const participant = await withTransaction(pool, async (client) => {
      const fields = participantFields(req.body);
      if (fields.employee_id && !fields.department_profile_id) fields.department_profile_id = await employeeDepartment(client, fields.employee_id);
      const created = await insertParticipant(client, {
        ...fields, bank_account_enc: encryptSecret(bankAccount), created_by: req.user.id,
      });
      await client.query(
        `INSERT INTO public_health_participant_levels (participant_id, level, reason, created_by)
         VALUES ($1, $2, 'initial', $3)`,
        [created.id, level, req.user.id]
      );
      return created;
    });
    const { bank_account_enc: _enc, card_code: _card, ...audited } = participant;
    await recordAudit({
      actor: req.user,
      action: 'public_health.participant.created',
      entityType: 'public_health_participant',
      entityId: participant.id,
      after: { ...audited, level, bank_account: bankAccount },
    });
    res.status(201).json(await loadParticipantRecord(pool, participant.id, req.user));
  }
);

router.post(
  '/participants/import',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [body('participants').isArray({ min: 1 })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      // All or nothing: a half-applied import cannot simply be re-run, because
      // rows without an external reference would be created a second time.
      const { created, skipped } = await withTransaction(pool, async (client) => {
        let created = 0;
        let skipped = 0;
        for (const item of req.body.participants) {
          const fullName = String(item?.full_name || '').trim();
          if (!fullName) {
            skipped += 1;
            continue;
          }
          const externalRef = item?.external_ref ? String(item.external_ref).trim() : null;
          if (externalRef) {
            const { rows: existing } = await client.query(
              'SELECT id FROM public_health_participants WHERE external_ref = $1',
              [externalRef]
            );
            if (existing.length) {
              skipped += 1;
              continue;
            }
          }
          const departmentCode = String(item?.department_code ?? '').trim();
          const { rows: [department] } = /^\d{2}$/.test(departmentCode) ? await client.query(
            "SELECT id FROM department_profiles WHERE department_code = $1 ORDER BY (division_code = '00') DESC, division_code LIMIT 1",
            [departmentCode]
          ) : { rows: [] };
          const added = await insertParticipant(client, {
            ...participantFields(item, ['full_name', 'bank_bsb', 'bank_account_name', 'village', 'external_ref', 'phone', 'workplace']),
            department_profile_id: department?.id ?? null,
            bank_account_enc: encryptSecret(item?.bank_account ? String(item.bank_account).trim() : null),
            created_by: req.user.id,
          });
          await client.query(
            `INSERT INTO public_health_participant_levels (participant_id, level, reason, created_by)
             VALUES ($1, 'LV1', 'import', $2)`,
            [added.id, req.user.id]
          );
          created += 1;
        }
        return { created, skipped };
      });
      await recordAudit({
        actor: req.user,
        action: 'public_health.participants.imported',
        entityType: 'public_health_participant',
        metadata: { created, skipped },
      });
      res.status(201).json({ created, skipped });
    } catch (err) {
      console.error('Failed to import public health participants', err);
      res.status(500).json({ message: 'Failed to import participants.' });
    }
  }
);

router.patch(
  '/participants/:id',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID(), ...participantValidators(false)],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { rows: [existing] } = await pool.query('SELECT * FROM public_health_participants WHERE id = $1', [req.params.id]);
    if (!existing) throw notFound('Participant not found.');
    const updates = { ...participantFields(req.body), ...collectUpdates(req.body, ['status']) };
    if (updates.employee_id && !('department_profile_id' in updates) && !existing.department_profile_id) {
      const department = await employeeDepartment(pool, updates.employee_id);
      if (department) updates.department_profile_id = department;
    }
    // Encryption gives a new ciphertext every time, so compare the plain
    // account number: an unchanged one is not rewritten or audited as changed.
    const bankAccount = req.body.bank_account ? String(req.body.bank_account).trim() : null;
    if (req.body.bank_account !== undefined && bankAccount !== (decryptSecret(existing.bank_account_enc) || null)) {
      updates.bank_account_enc = encryptSecret(bankAccount);
    }
    if (!Object.keys(updates).length) {
      res.json(await loadParticipantRecord(pool, existing.id, req.user));
      return;
    }
    const { clause, values } = buildUpdateAssignments(updates, 1);
    await pool.query(
      `UPDATE public_health_participants SET ${clause}, updated_at = NOW() WHERE id = $1`,
      [existing.id, ...values]
    ).catch((err) => { throw duplicateReference(err); });
    const changed = Object.keys(updates).filter((key) => key !== 'bank_account_enc' && String(existing[key]) !== String(updates[key]));
    await recordAudit({
      actor: req.user,
      action: 'public_health.participant.updated',
      entityType: 'public_health_participant',
      entityId: req.params.id,
      before: Object.fromEntries(changed.map((key) => [key, existing[key]])),
      after: {
        ...Object.fromEntries(changed.map((key) => [key, updates[key]])),
        ...('bank_account_enc' in updates ? { bank_account: 'changed' } : {}),
      },
    });
    res.json(await loadParticipantRecord(pool, existing.id, req.user));
  }
);

router.delete(
  '/participants/:id',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      const { rowCount } = await pool.query(
        `UPDATE public_health_participants SET status = 'inactive', updated_at = NOW() WHERE id = $1`,
        [req.params.id]
      );
      if (!rowCount) {
        res.status(404).json({ message: 'Participant not found.' });
        return;
      }
      await recordAudit({
        actor: req.user,
        action: 'public_health.participant.deactivated',
        entityType: 'public_health_participant',
        entityId: req.params.id,
      });
      res.status(204).end();
    } catch (err) {
      console.error('Failed to deactivate public health participant', err);
      res.status(500).json({ message: 'Failed to deactivate participant.' });
    }
  }
);

router.patch(
  '/participants/:id/level',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID(), body('level').isIn(PUBLIC_HEALTH_TIERS), body('reason').isString().trim().notEmpty()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      const changed = await withTransaction(pool, async (client) => {
        // The participant row is the lock: two changes for one person queue up
        // instead of both closing the open level and each opening another.
        const { rows } = await client.query(
          'SELECT * FROM public_health_participants WHERE id = $1 FOR UPDATE',
          [req.params.id]
        );
        if (!rows.length) return null;
        const participant = rows[0];
        const { rows: currentRows } = await client.query(
          `SELECT level
             FROM public_health_participant_levels
            WHERE participant_id = $1
              AND effective_to IS NULL
            ORDER BY effective_from DESC
            LIMIT 1`,
          [participant.id]
        );
        const currentLevel = currentRows[0]?.level || 'LV1';
        const newLevel = req.body.level;
        const reasonText = String(req.body.reason).trim();
        const direction = levelRank(newLevel) > levelRank(currentLevel)
          ? 'promotion'
          : levelRank(newLevel) < levelRank(currentLevel)
            ? 'demotion'
            : 'manual';
        // Closing the old level and opening the new one must not be separable:
        // a participant with no open level is paid as nothing.
        await client.query(
          `UPDATE public_health_participant_levels
              SET effective_to = NOW()
            WHERE participant_id = $1
              AND effective_to IS NULL`,
          [participant.id]
        );
        await client.query(
          `INSERT INTO public_health_participant_levels (participant_id, level, reason, notes, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [participant.id, newLevel, direction, reasonText, req.user.id]
        );
        return { participant, currentLevel, newLevel, reasonText };
      });
      if (!changed) {
        res.status(404).json({ message: 'Participant not found.' });
        return;
      }
      const { participant, currentLevel, newLevel, reasonText } = changed;
      await recordAudit({
        actor: req.user,
        action: 'public_health.participant.level_changed',
        entityType: 'public_health_participant',
        entityId: participant.id,
        before: { level: currentLevel },
        after: { level: newLevel, reason: reasonText },
      });
      res.json(await loadParticipantRecord(pool, participant.id, req.user));
    } catch (err) {
      console.error('Failed to change public health participant level', err);
      res.status(500).json({ message: 'Failed to change level.' });
    }
  }
);

// ===== Pay periods =====
router.get('/pay-periods', requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE), async (_req, res) => {
  const { rows } = await pool.query(`${PERIOD_SQL} ORDER BY p.created_at DESC`);
  res.json(rows);
});

router.post(
  '/pay-periods',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [body('paid_date').isISO8601()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      // A period with no entries is an empty pay run, so both inserts commit together.
      const period = await withTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public_health_pay_periods (paid_date, created_by)
           VALUES ($1, $2)
           RETURNING *`,
          [req.body.paid_date, req.user.id]
        );
        await writeEntries(client, rows[0]);
        return rows[0];
      });
      await recordAudit({
        actor: req.user,
        action: 'public_health.period.created',
        entityType: 'public_health_pay_period',
        entityId: period.id,
        after: period,
      });
      res.status(201).json(period);
    } catch (err) {
      console.error('Failed to create public health pay period', err);
      res.status(500).json({ message: 'Failed to create pay period.' });
    }
  }
);

// Brings a draft up to date with current levels, amounts, attendance and
// participants, keeping the officer's own ticks and unticks.
router.post(
  '/pay-periods/:id/refresh',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const outcome = await withTransaction(pool, async (client) => {
      const { rows: [period] } = await client.query('SELECT * FROM public_health_pay_periods WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!period) throw notFound('Pay period not found.');
      if (period.status !== 'draft') throw new ServiceError(400, 'Only a draft pay run can be updated.');
      const totals = async () => (await client.query(
        `SELECT count(*) FILTER (WHERE active AND amount > 0)::int AS paid, COALESCE(sum(amount) FILTER (WHERE active), 0) AS total
           FROM public_health_period_entries WHERE period_id = $1`, [period.id])).rows[0];
      const before = await totals();
      const { rows: chosen } = await client.query(
        'SELECT participant_id, active FROM public_health_period_entries WHERE period_id = $1 AND is_manual_override', [period.id]);
      await writeEntries(client, period, new Map(chosen.map((r) => [r.participant_id, r.active])));
      await client.query('UPDATE public_health_pay_periods SET updated_at = NOW() WHERE id = $1', [period.id]);
      return { period, before, after: await totals() };
    });
    await recordAudit({
      actor: req.user,
      action: 'public_health.period.refreshed',
      entityType: 'public_health_pay_period',
      entityId: outcome.period.id,
      before: outcome.before,
      after: outcome.after,
    });
    res.json({ paid: outcome.after.paid, total: Number(outcome.after.total) });
  }
);

router.get(
  '/pay-periods/:id',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      const period = await getPeriod(req.params.id);
      if (!period) {
        res.status(404).json({ message: 'Pay period not found.' });
        return;
      }
      const { rows: entries } = await pool.query(
        `SELECT e.id, e.participant_id, e.level, e.active, e.amount, e.is_manual_override,
                e.sessions_held, e.sessions_attended,
                p.full_name, p.participant_no, p.bank_bsb, p.bank_account_enc, p.bank_account_name, p.village
           FROM public_health_period_entries e
           JOIN public_health_participants p ON p.id = e.participant_id
          WHERE e.period_id = $1
          ORDER BY p.full_name`,
        [period.id]
      );
      res.json({
        ...period,
        entries: entries.map((e) => {
          const { bank_account_enc, participant_no: number, ...rest } = e;
          const bankAccount = decryptSecret(bank_account_enc);
          return {
            ...rest,
            participant_code: participantCode(number),
            bank_account: bankAccount,
            bank_ready: bankDetailsComplete(e.bank_bsb, bankAccount),
            no_attendance: e.sessions_held !== null && attendedNothing({ held: e.sessions_held, attended: e.sessions_attended }),
          };
        }),
      });
    } catch (err) {
      console.error('Failed to load public health pay period', err);
      res.status(500).json({ message: 'Failed to load pay period.' });
    }
  }
);

router.put(
  '/pay-periods/:id/entries',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID(), body('entries').isArray()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      const entries = req.body.entries || [];
      const outcome = await withTransaction(pool, async (client) => {
        // Locked so the draft check still holds when the entries are written:
        // a period submitted meanwhile must not be edited under the reviewer.
        const { rows } = await client.query(
          'SELECT * FROM public_health_pay_periods WHERE id = $1 FOR UPDATE',
          [req.params.id]
        );
        if (!rows.length) return { missing: true };
        if (rows[0].status !== 'draft') return { notDraft: true };
        let updated = 0;
        for (const e of entries) {
          const { rows: [entry] } = await client.query(
            `SELECT level, sessions_held, sessions_attended FROM public_health_period_entries
              WHERE period_id = $1 AND participant_id = $2`,
            [rows[0].id, e?.participant_id]
          );
          if (!entry) continue;
          // LV0 (demoted, no payment) is never activatable — forced inactive.
          const active = entry.level !== 'LV0' && e?.active === true;
          const auto = paidByDefault(entry.level, { held: entry.sessions_held ?? 0, attended: entry.sessions_attended ?? 0 });
          const { rowCount } = await client.query(
            `UPDATE public_health_period_entries
                SET active = $1, is_manual_override = $2, updated_at = NOW()
              WHERE period_id = $3 AND participant_id = $4`,
            [active, active !== auto, rows[0].id, e.participant_id]
          );
          updated += rowCount;
        }
        return { period: rows[0], updated };
      });
      if (outcome.missing) {
        res.status(404).json({ message: 'Pay period not found.' });
        return;
      }
      if (outcome.notDraft) {
        res.status(400).json({ message: 'Only draft periods can be edited.' });
        return;
      }
      const { period, updated } = outcome;
      await recordAudit({
        actor: req.user,
        action: 'public_health.period.entries_updated',
        entityType: 'public_health_pay_period',
        entityId: period.id,
        metadata: { updated },
      });
      res.json({ updated });
    } catch (err) {
      console.error('Failed to update public health period entries', err);
      res.status(500).json({ message: 'Failed to update entries.' });
    }
  }
);

router.patch(
  '/pay-periods/:id/status',
  requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE),
  [param('id').isUUID(), body('status').isIn(['draft', 'submitted'])],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const target = req.body.status;
    const before = await withTransaction(pool, async (client) => {
      const { rows: [locked] } = await client.query('SELECT id FROM public_health_pay_periods WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!locked) throw notFound('Pay period not found.');
      const period = await getPeriod(locked.id, client);
      if (target === 'submitted' && period.status !== 'draft') {
        throw new ServiceError(400, 'Only a draft pay run can be submitted.');
      }
      // Reopening while a batch is awaiting review or approved would let the
      // same people be paid twice, so only a rejected ABA reopens a pay run.
      if (target === 'draft' && period.status !== 'draft' && period.review_stage && period.review_stage !== 'rejected') {
        throw new ServiceError(400, 'Only a pay run whose ABA was rejected can be reopened.');
      }
      await client.query('UPDATE public_health_pay_periods SET status = $1, updated_at = NOW() WHERE id = $2', [target, period.id]);
      return period;
    });
    await recordAudit({
      actor: req.user,
      action: target === 'draft' ? 'public_health.period.reopened' : 'public_health.period.status_changed',
      entityType: 'public_health_pay_period',
      entityId: before.id,
      before: { status: before.status, review_stage: before.review_stage, batch_code: before.batch_code },
      after: { status: target },
    });
    res.json(await getPeriod(before.id));
  }
);

// ===== Review (treasury) =====
router.get('/review', requirePermission(PERMISSIONS.PUBLIC_HEALTH_REVIEW), async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT batch_id, code, root_batch_id, department_code, file_name, pd_number,
              stage, stage_updated_at, submitted_email, created_at, transactions
         FROM batch_archives
        WHERE workflow_type = 'public_health'
          AND deleted_at IS NULL
        ORDER BY created_at DESC`
    );
    res.json(rows);
  } catch (err) {
    console.error('Failed to load public health review queue', err);
    res.status(500).json({ message: 'Failed to load review queue.' });
  }
});

// ===== Employees, to link a participant to their sign-in =====
// The officer finds the participant in the employee records; once linked, the
// participant signs in with that employee account to see their own record.
router.get('/employees', requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE), async (req, res) => {
  const term = String(req.query.q ?? '').trim();
  if (term.length < 2) {
    res.json([]);
    return;
  }
  const { rows } = await pool.query(
    `SELECT e.id, e.display_name, COALESCE(r.email, e.email) AS email, x.external_id AS payroll_id,
            e.department_code, e.division_code, dp.name AS department_name, dp.id AS department_profile_id,
            p.participant_no AS linked_participant_no,
            CASE WHEN r.status = 'active' AND r.onboarding_state = 'ready' THEN 'ready'
                 WHEN r.id IS NOT NULL THEN 'pending' ELSE 'none' END AS portal
       FROM hr_employees e
       LEFT JOIN reviewers r ON r.id = e.reviewer_id
       LEFT JOIN LATERAL (
         SELECT external_id FROM hr_employee_external_ids WHERE employee_id = e.id AND source = 'techone_payroll' LIMIT 1
       ) x ON TRUE
       LEFT JOIN department_profiles dp ON dp.department_code = e.department_code
            AND dp.division_code = COALESCE(NULLIF(e.division_code, ''), '00')
       LEFT JOIN public_health_participants p ON p.employee_id = e.id
      WHERE e.status = 'active'
        AND (position(lower($1) in lower(e.display_name)) > 0 OR lower(COALESCE(r.email, e.email, '')) = lower($1) OR x.external_id = $1)
      ORDER BY e.display_name
      LIMIT 20`,
    [term]
  );
  res.json(rows.map(({ department_code: code, division_code: division, department_name: name, linked_participant_no: linked, ...row }) => ({
    ...row,
    department_label: departmentLabel(code, division, name),
    linked_participant: participantCode(linked),
  })));
});

// A participant's own record, for the account linked to them. Employee-only
// logins reach this one path of the app (authService EMPLOYEE_AREAS).
router.get('/me', requirePermission(PERMISSIONS.PUBLIC_HEALTH_SELF), async (req, res) => {
  const record = await loadOwnRecord(pool, req.user.id);
  if (!record) throw notFound('No Fit for Duty record is linked to this account.');
  res.json(record);
});

// Attendance: programmes, sessions, scanning, cards and the single participant record.
router.use(attendanceRouter);

export default router;
