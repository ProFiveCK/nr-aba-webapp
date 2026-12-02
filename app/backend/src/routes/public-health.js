import express from 'express';
import { body, param } from '../middleware/validation.js';
import { handleValidation, validationResult } from '../middleware/validation.js';
import { pool } from '../db.js';
import { withTransaction } from '../lib/transaction.js';
import { requirePermission } from '../services/authService.js';
import { ENROL, MANAGE, READ, SEE_PAY, isOfficer, seesBankDetails } from '../services/publicHealthAccess.js';
import { encryptSecret, decryptSecret } from '../services/encryption.js';
import { recordAudit } from '../services/auditService.js';
import { PASS_HASH_ROUNDS, PERMISSIONS, PUBLIC_HEALTH_TIERS } from '../config.js';
import { collectUpdates, buildUpdateAssignments } from '../lib/sqlUpdate.js';
import { ServiceError, badRequest, notFound } from '../lib/serviceError.js';
import bcrypt from 'bcryptjs';
import {
  attendedNothing, bankDetailsComplete, clashingPayDates, departmentLabel, duplicatesOf, entryPays, financialYearEnd, levelRank, nameKey, newCardCode,
  newTemporaryPassword, paidByDefault, participantCode, payDatesLeft, payWindow, possibleDuplicates, scaleCounts, STARTING_LEVEL, tally,
} from '../lib/fitForDutyRules.js';
import {
  attendanceBy, heldSessions, latestBatchOf, loadParticipantRecord, loadParticipantSummaries, loadProgrammeSettings, TODAY_SQL,
} from '../services/publicHealthRecords.js';
import attendanceRouter from './public-health-attendance.js';
import dashboardRouter from './public-health-dashboard.js';
import screeningRouter from './public-health-screening.js';
import loginsRouter from './public-health-logins.js';
import monitoringRouter from './public-health-monitoring.js';

const router = express.Router();

// The participant master record: every field a create, import or edit may
// set, validated and cleaned the same way for all three.
const PARTICIPANT_FIELDS = [
  'full_name', 'bank_bsb', 'bank_account_name', 'village', 'external_ref',
  'date_of_birth', 'sex', 'phone', 'workplace', 'emergency_contact', 'enrolled_on', 'consent_on',
  'department_profile_id', 'email', 'job_title', 'emergency_contact_name', 'emergency_contact_phone',
];
const DATE_FIELDS = new Set(['date_of_birth', 'enrolled_on', 'consent_on']);

const participantValidators = (creating, prefix = '') => {
  const field = (key) => body(prefix + key);
  return [
    creating
      ? field('full_name').isString().bail().trim().notEmpty().withMessage('Enter the participant\'s full name.')
      : field('full_name').optional().isString().bail().trim().notEmpty().withMessage('The full name cannot be blank.'),
    field('bank_bsb').optional({ nullable: true, checkFalsy: true }).matches(/^\d{3}-?\d{3}$/).withMessage('The BSB must be 6 digits, as 000-000.'),
    field('bank_account').optional({ nullable: true }).isString(),
    field('bank_account_name').optional({ nullable: true }).isString().isLength({ max: 120 }),
    field('village').optional({ nullable: true }).isString().isLength({ max: 120 }),
    field('external_ref').optional({ nullable: true }).isString().isLength({ max: 60 }),
    field('date_of_birth').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }).withMessage('The date of birth must be a date.'),
    field('sex').optional({ nullable: true, checkFalsy: true }).isIn(['female', 'male']).withMessage('Sex must be female or male.'),
    field('phone').optional({ nullable: true }).isString().isLength({ max: 40 }),
    field('email').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 254 }).isEmail(),
    field('job_title').optional({ nullable: true }).isString().isLength({ max: 120 }),
    field('emergency_contact_name').optional({ nullable: true }).isString().isLength({ max: 120 }),
    field('emergency_contact_phone').optional({ nullable: true }).isString().isLength({ max: 40 }),
    field('workplace').optional({ nullable: true }).isString().isLength({ max: 120 }),
    field('emergency_contact').optional({ nullable: true }).isString().isLength({ max: 200 }),
    field('enrolled_on').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }).withMessage('The enrolment date must be a date.'),
    field('consent_on').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }).withMessage('The consent date must be a date.'),
    field('status').optional().isIn(['active', 'inactive']).withMessage('Status must be active or inactive.'),
    field('withdrawal_reason').optional({ nullable: true }).isString().isLength({ max: 200 }),
    field('department_profile_id').optional({ nullable: true, checkFalsy: true }).isUUID().withMessage('Choose a department from the list.'),
  ];
};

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
  if (err.code === '23505') return new ServiceError(409, 'Another participant already has this external reference.');
  if (err.code === '23503' && /department_profile/.test(err.constraint || '')) return new ServiceError(400, 'Choose a department from the list.');
  return err;
};

/**
 * Leaving keeps the day and why, for retention and withdrawal rates; coming
 * back clears them.
 */
async function statusFields(db, status, reason) {
  if (status === 'active') return { status, withdrawn_on: null, withdrawal_reason: null };
  const text = String(reason ?? '').trim();
  if (!text) throw badRequest('Give the reason they are leaving.');
  const { rows: [{ today }] } = await db.query(`SELECT ${TODAY_SQL} AS today`);
  return { status, withdrawn_on: today, withdrawal_reason: text };
}

/**
 * Writes the fields of `updates` that differ from `existing` and audits
 * them, inside the caller's transaction. An edit and a spreadsheet update
 * both come here. Returns whether anything changed.
 */
async function saveParticipantChanges(db, existing, updates, actor, metadata) {
  // Encryption gives a new ciphertext every time, so a changed account
  // number is only in `updates` when its plain text differs.
  const changed = Object.keys(updates).filter((key) => key === 'bank_account_enc' || String(existing[key]) !== String(updates[key]));
  if (!changed.length) return false;
  const { clause, values } = buildUpdateAssignments(Object.fromEntries(changed.map((key) => [key, updates[key]])), 1);
  await db.query(
    `UPDATE public_health_participants SET ${clause}, updated_at = NOW() WHERE id = $1`,
    [existing.id, ...values]
  ).catch((err) => { throw duplicateReference(err); });
  const shown = changed.filter((key) => key !== 'bank_account_enc');
  await recordAudit({
    client: db,
    actor,
    action: 'public_health.participant.updated',
    entityType: 'public_health_participant',
    entityId: existing.id,
    before: Object.fromEntries(shown.map((key) => [key, existing[key]])),
    after: {
      ...Object.fromEntries(shown.map((key) => [key, updates[key]])),
      ...(changed.includes('bank_account_enc') ? { bank_account: 'changed' } : {}),
    },
    metadata,
  });
  return true;
}

/** The first validation error as "Row 12: invalid phone.", for a list of `items` each with a sheet row. */
function rowValidationError(errors, items, list) {
  const { path } = errors.array()[0];
  const [, index, field] = new RegExp(`^${list}\\[(\\d+)\\](?:\\.(.*))?$`).exec(path) || [];
  const row = items[Number(index)]?.row;
  const label = field?.replaceAll('_', ' ') || 'participant';
  return Number.isInteger(row) ? `Row ${row}: invalid ${label}.` : `Invalid ${label}.`;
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

/** Each active participant's (or one's) level, allowance, payment hold and attendance in a pay run's window. */
async function payRunPeople(client, paidDate, participantId = null) {
  const { from, to } = payWindow(paidDate);
  const sessions = await heldSessions(client, from, to);
  const attended = await attendanceBy(client, sessions.map((s) => s.id), participantId);
  const { rows } = await client.query(
    `SELECT p.id, COALESCE(l.level, 'LV1') AS level, COALESCE(t.monthly_amount, 0) AS amount, p.payment_hold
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
      WHERE p.status = 'active' AND ($1::uuid IS NULL OR p.id = $1)
      ORDER BY p.id
      FOR KEY SHARE OF p`,
    [participantId]
  );
  return rows.map((row) => ({ ...row, attendance: tally(sessions, attended.get(row.id) || new Set(), from, to) }));
}

/** What a pay run row pays, in SQL: as entryPays in fitForDutyRules.js. */
const PAYS_SQL = '(CASE WHEN active THEN amount ELSE 0 END + repayment)';

/**
 * Writes a pay run's schedule, or one participant's row of it: every active
 * participant at their current level and that level's amount, paid unless
 * they are at LV0, their payment is held, or they came to none of the
 * sessions held in the 14 days before the pay date. Payments the bank
 * returned from earlier runs, not yet repaid in another, are repaid here
 * unless the payment is held. Creating a pay run, updating a draft, and a
 * hold or returned payment reaching a draft all come here, so they always
 * agree.
 *
 * The officer's own ticks and unticks stand while they still differ from
 * what the rule would choose.
 */
async function writeEntries(client, period, participantId = null) {
  const scope = [period.id, participantId];
  const mine = 'period_id = $1 AND ($2::uuid IS NULL OR participant_id = $2)';
  const { rows: chosen } = await client.query(
    `SELECT participant_id, active FROM public_health_period_entries WHERE ${mine} AND is_manual_override`, scope);
  const overrides = new Map(chosen.map((r) => [r.participant_id, r.active]));
  await client.query(`DELETE FROM public_health_period_entries WHERE ${mine}`, scope);
  await client.query(
    'UPDATE public_health_period_entries SET repaid_in = NULL WHERE repaid_in = $1 AND ($2::uuid IS NULL OR participant_id = $2)', scope);
  const { rows: returned } = await client.query(
    `SELECT participant_id, sum(${PAYS_SQL}) AS owed
       FROM public_health_period_entries
      WHERE returned_on IS NOT NULL AND repaid_in IS NULL AND ($2::uuid IS NULL OR participant_id = $2) AND period_id <> $1
      GROUP BY participant_id`, scope);
  const owed = new Map(returned.map((r) => [r.participant_id, Number(r.owed)]));
  const rows = (await payRunPeople(client, period.paid_date, participantId)).map((person) => {
    const held = person.payment_hold || null;
    const auto = paidByDefault(person.level, person.attendance, held);
    const active = person.level !== 'LV0' && !held && (overrides.has(person.id) ? overrides.get(person.id) : auto);
    const repayment = held ? 0 : owed.get(person.id) || 0;
    return [person.id, person.level, active, person.amount, active !== auto, person.attendance.held, person.attendance.attended, held, repayment];
  });
  const column = (i) => rows.map((row) => row[i]);
  const { rowCount } = await client.query(
    `INSERT INTO public_health_period_entries
       (period_id, participant_id, level, active, amount, is_manual_override, sessions_held, sessions_attended, hold_reason, repayment)
     SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::boolean[], $5::numeric[], $6::boolean[], $7::int[], $8::int[], $9::text[], $10::numeric[])`,
    [period.id, column(0), column(1), column(2), column(3), column(4), column(5), column(6), column(7), column(8)]
  );
  await client.query(
    `UPDATE public_health_period_entries SET repaid_in = $1
      WHERE returned_on IS NOT NULL AND repaid_in IS NULL AND period_id <> $1 AND participant_id = ANY($2::uuid[])`,
    [period.id, rows.filter((row) => row[8] > 0).map((row) => row[0])]
  );
  return rowCount;
}

/** One participant's row in each draft pay run they are in, brought up to date after a hold or a returned payment. */
async function refreshDrafts(client, participantId) {
  const { rows } = await client.query(
    `SELECT p.* FROM public_health_pay_periods p
      WHERE p.status = 'draft'
        AND EXISTS (SELECT 1 FROM public_health_period_entries e WHERE e.period_id = p.id AND e.participant_id = $1)
      ORDER BY p.paid_date
        FOR UPDATE`,
    [participantId]
  );
  for (const period of rows) await writeEntries(client, period, participantId);
}

// A reopened run can be a draft but still have ABA history. That includes
// archived and soft-deleted submissions, which remain part of the audit trail.
const PERIOD_CAN_DELETE_SQL = `
  p.status = 'draft' AND p.aba_batch_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM combined_batch_archives ba
     WHERE ba.workflow_type = 'public_health' AND lower(ba.transactions->>'period_id') = p.id::text
  )`;

/** Pay runs with the review of their latest ABA batch. */
const PERIOD_SQL = `
  SELECT p.*, (${PERIOD_CAN_DELETE_SQL}) AS can_delete,
         (SELECT COUNT(*) FROM public_health_period_entries e WHERE e.period_id = p.id) AS entry_count,
         (SELECT COUNT(*) FROM public_health_period_entries e WHERE e.period_id = p.id AND e.active) AS active_count,
         b.code AS batch_code, b.stage AS review_stage, b.stage_updated_at AS reviewed_at,
         (SELECT r.comments FROM batch_reviews r WHERE r.batch_id = b.batch_id
           ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS review_comments
    FROM public_health_pay_periods p
    LEFT JOIN LATERAL (${latestBatchOf('p')}) b ON TRUE`;

/** A date as people write it: 4 December 2026. */
const longDate = (date) => new Date(`${date}T00:00:00Z`)
  .toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

async function getPeriod(id, db = pool) {
  const { rows } = await db.query(`${PERIOD_SQL} WHERE p.id = $1`, [id]);
  return rows[0] || null;
}

// ===== Tiers =====
router.get('/tiers', SEE_PAY, async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM public_health_tiers ORDER BY sort_order');
    res.json(rows);
  } catch (err) {
    console.error('Failed to load public health tiers', err);
    res.status(500).json({ message: 'Failed to load tiers.' });
  }
});

// A level's allowance, and the phase length and attendance share that make
// someone at it ready for the next. LV0 is never paid.
router.put(
  '/tiers/:code',
  MANAGE,
  [
    param('code').isIn(PUBLIC_HEALTH_TIERS),
    body('monthly_amount').optional().isFloat({ min: 0 }).withMessage('The allowance cannot be negative.'),
    body('phase_weeks').optional().isInt({ min: 1, max: 104 }).withMessage('A phase is 1 to 104 weeks.'),
    body('attendance_percent').optional().isInt({ min: 1, max: 100 }).withMessage('Attendance needed is 1 to 100%.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const updates = collectUpdates(req.body, ['monthly_amount', 'phase_weeks', 'attendance_percent']);
    for (const key of Object.keys(updates)) updates[key] = Number(updates[key]);
    if (req.params.code === 'LV0' && updates.monthly_amount) throw new ServiceError(400, 'LV0 is not paid.');
    const { rows: [before] } = await pool.query('SELECT * FROM public_health_tiers WHERE code = $1', [req.params.code]);
    if (!before) throw notFound('Level not found.');
    if (!Object.keys(updates).length) {
      res.json(before);
      return;
    }
    const { clause, values } = buildUpdateAssignments(updates, 1);
    const { rows: [after] } = await pool.query(
      `UPDATE public_health_tiers SET ${clause}, updated_at = NOW() WHERE code = $1 RETURNING *`, [req.params.code, ...values]);
    await recordAudit({
      actor: req.user,
      action: 'public_health.tier.updated',
      entityType: 'public_health_tier',
      entityId: req.params.code,
      before: Object.fromEntries(Object.keys(updates).map((key) => [key, before[key]])),
      after: Object.fromEntries(Object.keys(updates).map((key) => [key, after[key]])),
    });
    res.json(after);
  }
);

// ===== Programme settings =====
router.get('/settings', MANAGE, async (_req, res) => {
  res.json(await loadProgrammeSettings());
});

router.put(
  '/settings',
  MANAGE,
  [
    body('department_code').optional({ nullable: true, checkFalsy: true }).matches(/^\d{2}$/).withMessage('The department code is two digits.'),
    body('funding_account_reference').optional({ nullable: true }).isString().bail().trim()
      .matches(/^[ -~]{0,18}$/).withMessage('The funding account reference must use up to 18 standard characters.'),
    body('participant_target').optional().isInt({ min: 1, max: 100000 }).withMessage('Expected participants is 1 to 100000.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const before = await loadProgrammeSettings();
    const updates = collectUpdates(req.body, ['department_code', 'funding_account_reference', 'participant_target']);
    if ('department_code' in updates) updates.department_code = updates.department_code ? String(updates.department_code).trim() : null;
    if ('funding_account_reference' in updates) updates.funding_account_reference ||= null;
    if ('participant_target' in updates) updates.participant_target = Number(updates.participant_target);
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
// Everyone on the programme, with where they stand. Only officers and data
// entry see bank details.
router.get('/participants', READ, async (req, res) => {
  res.json(await loadParticipantSummaries(pool, { user: req.user }));
});

// ===== Possible duplicates =====

/** Everyone, with the details duplicates are matched on (bank account decrypted). */
async function matchableParticipants() {
  const { rows } = await pool.query(
    'SELECT id, participant_no, full_name, status, date_of_birth, phone, bank_bsb, bank_account_enc FROM public_health_participants ORDER BY participant_no');
  return rows.map(({ bank_account_enc: enc, ...row }) => ({ ...row, bank_account: decryptSecret(enc) }));
}
const listed = ({ id, participant_no: no, full_name: name, status }) => ({ id, participant_code: participantCode(no), full_name: name, status });

// Who a registration being typed may duplicate. A warning only: the officer decides.
router.post(
  '/participants/matches',
  ENROL,
  [...participantValidators(true), body('bank_account').optional({ nullable: true }).isString()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const everyone = await matchableParticipants();
    const byId = new Map(everyone.map((p) => [p.id, p]));
    const matches = duplicatesOf({ ...participantFields(req.body), bank_account: req.body.bank_account }, everyone);
    res.json(matches.map(({ id, reason }) => ({ ...listed(byId.get(id)), reason })));
  }
);

// Groups of participants who look like the same person, less those an officer said are not.
router.get('/participants/duplicates', MANAGE, async (_req, res) => {
  const everyone = await matchableParticipants();
  const byId = new Map(everyone.map((p) => [p.id, p]));
  const { rows } = await pool.query('SELECT group_key FROM public_health_duplicate_dismissals');
  const dismissed = new Set(rows.map((row) => row.group_key));
  res.json(possibleDuplicates(everyone)
    .filter((group) => !dismissed.has(group.key))
    .map(({ key, reason, ids }) => ({ key, reason, participants: ids.map((id) => listed(byId.get(id))) })));
});

router.post(
  '/participants/duplicates/dismiss',
  MANAGE,
  [body('key').isString().bail().isLength({ min: 1, max: 4000 })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const group = possibleDuplicates(await matchableParticipants()).find((g) => g.key === req.body.key);
    if (!group) throw notFound('Those participants no longer match.');
    await pool.query(
      `INSERT INTO public_health_duplicate_dismissals (group_key, dismissed_by) VALUES ($1, $2)
       ON CONFLICT (group_key) DO NOTHING`,
      [group.key, req.user.id]
    );
    await recordAudit({
      actor: req.user, action: 'public_health.participants.not_duplicates', entityType: 'public_health_participant',
      metadata: { reason: group.reason, participant_ids: group.ids },
    });
    res.status(204).end();
  }
);

// A new participant starts at LV0, unpaid, and moves up once verified.
router.post(
  '/participants',
  ENROL,
  participantValidators(true),
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const bankAccount = req.body.bank_account ? String(req.body.bank_account).trim() : null;
    const level = STARTING_LEVEL;
    // A participant without a level row would be paid as nothing, so the two
    // inserts stand or fall together.
    const participant = await withTransaction(pool, async (client) => {
      const fields = participantFields(req.body);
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
  ENROL,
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
             VALUES ($1, $2, 'import', $3)`,
            [added.id, STARTING_LEVEL, req.user.id]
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

// Excel identity checks (nameKey with the date of birth) also catch records
// registered before an external reference was available. A name with no
// existing DOB needs an officer to check it.
router.post(
  '/participants/excel-import',
  ENROL,
  body('participants').isArray({ min: 1, max: 300 }).withMessage('Choose between 1 and 300 participants.'),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ message: errors.array()[0].msg });
    next();
  },
  [
    body('participants.*').isObject(),
    ...participantValidators(true, 'participants.*.'),
    body('participants.*.row').isInt({ min: 2, max: 1048576 }).toInt(),
    body('participants.*.full_name').isLength({ max: 200 }),
    body('participants.*.date_of_birth').isString().matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/),
    body('participants.*.enrolled_on').isString().matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/),
    body('participants.*.department_profile_id').isString().bail().isUUID(),
    body('participants.*.bank_account').optional({ nullable: true }).isString().matches(/^\d{5,9}$/),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ message: rowValidationError(errors, req.body.participants, 'participants') });

    const items = req.body.participants;
    const { rows: [{ today }] } = await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date AS today");
    for (const item of items) {
      if (!nameKey(item.full_name) || item.date_of_birth > item.enrolled_on || item.enrolled_on > today) {
        throw new ServiceError(422, `Row ${item.row}: check the name and registration dates.`);
      }
      if (Boolean(item.bank_bsb) !== Boolean(item.bank_account)) {
        throw new ServiceError(422, `Row ${item.row}: enter both the BSB and account number.`);
      }
    }

    const result = await withTransaction(pool, async (client) => {
      // Wait for existing participant writes and serialize the identity check
      // with other workbook imports.
      await client.query('LOCK TABLE public_health_participants IN SHARE ROW EXCLUSIVE MODE');
      const { rows: existing } = await client.query('SELECT full_name, date_of_birth FROM public_health_participants');
      const identities = new Map();
      for (const person of existing) {
        const name = nameKey(person.full_name);
        if (!identities.has(name)) identities.set(name, new Set());
        identities.get(name).add(person.date_of_birth);
      }
      const { rows: departments } = await client.query('SELECT id FROM department_profiles WHERE id = ANY($1::uuid[])',
        [items.map((item) => item.department_profile_id)]);
      const departmentIds = new Set(departments.map(({ id }) => id));
      let created = 0;
      const skippedRows = [];
      for (const item of items) {
        const name = nameKey(item.full_name);
        const dates = identities.get(name) || new Set();
        if (dates.has(null) || dates.has(item.date_of_birth)) {
          skippedRows.push(item.row);
          continue;
        }
        if (!departmentIds.has(item.department_profile_id)) {
          throw new ServiceError(422, `Row ${item.row}: choose a department from the list.`);
        }
        const { external_ref: _reference, ...fields } = participantFields(item);
        const added = await insertParticipant(client, {
          ...fields, status: 'active', consent_on: today,
          bank_account_enc: encryptSecret(item.bank_account || null), created_by: req.user.id,
        });
        await client.query(
          `INSERT INTO public_health_participant_levels (participant_id, level, reason, created_by)
           VALUES ($1, $2, 'import', $3)`,
          [added.id, STARTING_LEVEL, req.user.id]
        );
        dates.add(item.date_of_birth);
        identities.set(name, dates);
        created += 1;
      }

      if (created) await recordAudit({
        client,
        actor: req.user,
        action: 'public_health.participants.imported',
        entityType: 'public_health_participant',
        metadata: { source: 'excel', created, inactive: 0, skipped: skippedRows.length },
      });
      return { created, inactive: 0, skippedRows };
    });

    res.status(201).json(result);
  }
);

router.post(
  '/participants/bulk-activate',
  MANAGE,
  [
    body('participant_ids').isArray({ min: 1, max: 300 }).withMessage('Select between 1 and 300 participants.'),
    body('participant_ids.*').isString().bail().isUUID(),
  ],
  async (req, res) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(422).json({ message: 'Select between 1 and 300 valid participants.' });
    }
    const ids = [...new Set(req.body.participant_ids.map((id) => id.toLowerCase()))];
    const activated = await withTransaction(pool, async (client) => {
      // Excel registration and its batch audit used the same transaction
      // timestamp. For older imports, that identifies their actual import day.
      const { rows } = await client.query(
        `UPDATE public_health_participants p
            SET status = 'active', updated_at = NOW(), withdrawn_on = NULL, withdrawal_reason = NULL,
                consent_on = COALESCE(p.consent_on, (
                  SELECT (a.created_at AT TIME ZONE 'Pacific/Nauru')::date
                    FROM audit_log a
                   WHERE a.actor_id = p.created_by AND a.created_at = p.created_at
                     AND a.action = 'public_health.participants.imported'
                     AND a.metadata->>'source' = 'excel'
                   LIMIT 1
                ))
          WHERE p.id = ANY($1::uuid[]) AND p.status = 'inactive'
          RETURNING p.id`,
        [ids]
      );
      if (rows.length) await recordAudit({
        client,
        actor: req.user,
        action: 'public_health.participants.bulk_activated',
        entityType: 'public_health_participant',
        before: { status: 'inactive' },
        after: { status: 'active' },
        metadata: { participant_ids: rows.map(({ id }) => id) },
      });
      return rows.length;
    });

    res.json({ activated, skipped: ids.length - activated });
  }
);

router.patch(
  '/participants/:id',
  ENROL,
  [param('id').isUUID(), ...participantValidators(false)],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    if (req.body.status !== undefined && !isOfficer(req.user)) throw new ServiceError(403, 'Only an officer can change whether a participant is active.');
    await withTransaction(pool, async (client) => {
      const { rows: [existing] } = await client.query('SELECT * FROM public_health_participants WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!existing) throw notFound('Participant not found.');
      const updates = participantFields(req.body);
      if (req.body.status !== undefined && req.body.status !== existing.status) {
        Object.assign(updates, await statusFields(client, req.body.status, req.body.withdrawal_reason));
      }
      // Compare the plain account number: an unchanged one is not rewritten or audited as changed.
      const bankAccount = req.body.bank_account ? String(req.body.bank_account).trim() : null;
      if (req.body.bank_account !== undefined && bankAccount !== (decryptSecret(existing.bank_account_enc) || null)) {
        updates.bank_account_enc = encryptSecret(bankAccount);
      }
      await saveParticipantChanges(client, existing, updates, req.user);
    });
    res.json(await loadParticipantRecord(pool, req.params.id, req.user));
  }
);

router.delete(
  '/participants/:id',
  MANAGE,
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    try {
      const { rowCount } = await pool.query(
        `UPDATE public_health_participants
            SET status = 'inactive', updated_at = NOW(), withdrawn_on = CASE WHEN status = 'inactive' THEN withdrawn_on ELSE ${TODAY_SQL} END
          WHERE id = $1`,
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

router.delete(
  '/participants/:id/registration',
  MANAGE,
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    await withTransaction(pool, async (client) => {
      // A new attendance or pay-run entry must take a foreign-key lock on
      // this row. Check for committed entries after acquiring the lock.
      const { rows: [participant] } = await client.query(
        'SELECT id, participant_no FROM public_health_participants WHERE id = $1 FOR UPDATE', [req.params.id]
      );
      if (!participant) throw notFound('Participant not found.');

      const { rows: [links] } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM public_health_attendance WHERE participant_id = $1) AS has_attendance,
                EXISTS (SELECT 1 FROM public_health_period_entries WHERE participant_id = $1) AS has_pay_run`,
        [participant.id]
      );
      if (links.has_attendance || links.has_pay_run) {
        const reason = links.has_attendance && links.has_pay_run
          ? 'attendance and pay-run records'
          : links.has_attendance ? 'attendance records' : 'a pay-run entry';
        throw new ServiceError(409, `This participant has ${reason}. Deactivate them to keep their history.`);
      }

      await client.query('DELETE FROM public_health_participants WHERE id = $1', [participant.id]);
      await recordAudit({
        client,
        actor: req.user,
        action: 'public_health.participant.deleted',
        entityType: 'public_health_participant',
        entityId: participant.id,
        metadata: { participant_code: participantCode(participant.participant_no) },
      });
    });
    res.status(204).end();
  }
);

router.patch(
  '/participants/:id/level',
  MANAGE,
  [param('id').isUUID(), body('level').isIn(PUBLIC_HEALTH_TIERS), body('reason').isString().trim().notEmpty()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const changed = await withTransaction(pool, async (client) => {
      // The participant row is the lock: two changes for one person queue up
      // instead of both closing the open level and each opening another.
      const { rows } = await client.query(
        'SELECT * FROM public_health_participants WHERE id = $1 FOR UPDATE',
        [req.params.id]
      );
      if (!rows.length) throw notFound('Participant not found.');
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
      if (currentLevel === 'LV0' && newLevel !== 'LV0') {
        const [summary] = await loadParticipantSummaries(client, { participantId: participant.id });
        if (summary.verification_missing.length) {
          throw new ServiceError(409, `Not verified yet. Missing: ${summary.verification_missing.join(', ')}.`);
        }
      }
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
  }
);

// Everyone selected who is ready moves up to their next level: verified
// people at LV0 to LV1, and those who met a phase to the level above. The
// reason kept is the one their record gives; anyone not ready stays put.
router.post(
  '/participants/move-up',
  MANAGE,
  [
    body('participant_ids').isArray({ min: 1, max: 300 }),
    body('participant_ids.*').isString().bail().isUUID(),
  ],
  async (req, res) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(422).json({ message: 'Select between 1 and 300 valid participants.' });
    }
    const ids = [...new Set(req.body.participant_ids.map((id) => id.toLowerCase()))];
    const moves = await withTransaction(pool, async (client) => {
      const { rows: locked } = await client.query(
        "SELECT id FROM public_health_participants WHERE id = ANY($1::uuid[]) AND status = 'active' ORDER BY id FOR UPDATE", [ids]);
      const chosen = new Set(locked.map(({ id }) => id));
      const ready = (await loadParticipantSummaries(client)).filter((p) => chosen.has(p.id) && p.ready_level).map((p) => {
        const met = p.completed_phases.find((phase) => phase.met);
        const notes = p.current_level === 'LV0' || !met ? 'Verified' : `Attended ${met.attended} of ${met.held} sessions in phase ${met.number}`;
        return { id: p.id, from: p.current_level, to: p.ready_level, notes };
      });
      if (!ready.length) return [];
      await client.query(
        'UPDATE public_health_participant_levels SET effective_to = NOW() WHERE participant_id = ANY($1::uuid[]) AND effective_to IS NULL',
        [ready.map((m) => m.id)]);
      await client.query(
        `INSERT INTO public_health_participant_levels (participant_id, level, reason, notes, created_by)
         SELECT m.id, m.level, 'promotion', m.notes, $4
           FROM unnest($1::uuid[], $2::text[], $3::text[]) AS m(id, level, notes)`,
        [ready.map((m) => m.id), ready.map((m) => m.to), ready.map((m) => m.notes), req.user.id]
      );
      await recordAudit({
        client,
        actor: req.user,
        action: 'public_health.participants.moved_up',
        entityType: 'public_health_participant',
        metadata: { moves: ready.map(({ id, from, to }) => ({ id, from, to })) },
      });
      return ready;
    });
    res.json({ moved: moves.length, skipped: ids.length - moves.length });
  }
);

// What a spreadsheet update may change. Bank details change one participant
// at a time, on the record, never from a file.
const SHEET_FIELDS = [
  'date_of_birth', 'sex', 'phone', 'email', 'village', 'job_title', 'department_profile_id',
  'emergency_contact_name', 'emergency_contact_phone',
];

// Updates existing participants from a spreadsheet, all rows or none. A
// blank cell leaves the value as it is.
router.post(
  '/participants/bulk-update',
  ENROL,
  body('updates').isArray({ min: 1, max: 1000 }).withMessage('Upload between 1 and 1000 rows.'),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ message: errors.array()[0].msg });
    next();
  },
  [
    body('updates.*').isObject(),
    body('updates.*.row').isInt({ min: 2, max: 1048576 }).toInt(),
    body('updates.*.id').isString().bail().isUUID(),
    ...participantValidators(false, 'updates.*.'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ message: rowValidationError(errors, req.body.updates, 'updates') });
    const items = req.body.updates;
    const updated = await withTransaction(pool, async (client) => {
      let count = 0;
      for (const item of items) {
        const { rows: [existing] } = await client.query('SELECT * FROM public_health_participants WHERE id = $1 FOR UPDATE', [item.id]);
        if (!existing) throw notFound(`Row ${item.row}: participant not found.`);
        const updates = Object.fromEntries(Object.entries(participantFields(item, SHEET_FIELDS)).filter(([, value]) => value !== null));
        try {
          if (await saveParticipantChanges(client, existing, updates, req.user, { source: 'spreadsheet' })) count += 1;
        } catch (err) {
          throw err instanceof ServiceError ? new ServiceError(err.status, `Row ${item.row}: ${err.message}`) : err;
        }
      }
      return count;
    });
    res.json({ updated, unchanged: items.length - updated });
  }
);

// ===== Projected cost =====
// What allowances will cost each fortnight and to the end of the financial
// year: at today's level mix, and with that mix scaled to the expected
// number of participants.
router.get('/projection', SEE_PAY, async (_req, res) => {
  const [{ rows: levels }, { rows: [dates] }, settings] = await Promise.all([
    pool.query(
      `SELECT t.code, t.monthly_amount AS allowance, count(p.id)::int AS participants
         FROM public_health_tiers t
         LEFT JOIN (
           SELECT p.id, COALESCE(l.level, 'LV1') AS level
             FROM public_health_participants p
             LEFT JOIN LATERAL (
               SELECT level FROM public_health_participant_levels
                WHERE participant_id = p.id AND effective_to IS NULL
                ORDER BY effective_from DESC LIMIT 1
             ) l ON TRUE
            WHERE p.status = 'active'
         ) p ON p.level = t.code
        GROUP BY t.code, t.monthly_amount, t.sort_order
        ORDER BY t.sort_order`
    ),
    pool.query(`SELECT max(paid_date) AS latest, ${TODAY_SQL} AS today FROM public_health_pay_periods`),
    loadProgrammeSettings(),
  ]);
  const target = settings.participant_target;
  const atTarget = scaleCounts(levels.map((l) => l.participants), target);
  res.json({
    target,
    year_end: financialYearEnd(dates.today),
    pay_dates_left: payDatesLeft(dates.latest, dates.today).length,
    levels: levels.map((l, i) => ({ code: l.code, allowance: Number(l.allowance), participants: l.participants, at_target: atTarget[i] })),
  });
});

// ===== Pay periods =====
router.get('/pay-periods', SEE_PAY, async (_req, res) => {
  const { rows } = await pool.query(`${PERIOD_SQL} ORDER BY p.created_at DESC`);
  res.json(rows);
});

router.post(
  '/pay-periods',
  MANAGE,
  [body('paid_date').isString().bail().matches(/^\d{4}-\d{2}-\d{2}$/).bail().isISO8601({ strict: true }).withMessage('Choose a pay date.')],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const paidDate = req.body.paid_date;
    // A period with no entries is an empty pay run, so both inserts commit together.
    const period = await withTransaction(pool, async (client) => {
      // Two pay runs for the same days would pay them twice. The lock makes a
      // second officer creating one at the same moment wait and then see it.
      await client.query('LOCK TABLE public_health_pay_periods IN SHARE ROW EXCLUSIVE MODE');
      const { from, to } = clashingPayDates(paidDate);
      const { rows: [clash] } = await client.query(
        'SELECT paid_date FROM public_health_pay_periods WHERE paid_date BETWEEN $1 AND $2 ORDER BY paid_date LIMIT 1',
        [from, to]
      );
      if (clash) {
        throw new ServiceError(409, `The pay run for ${longDate(clash.paid_date)} already pays for some of these days. Choose a pay date at least 14 days from it.`);
      }
      const { rows } = await client.query(
        `INSERT INTO public_health_pay_periods (paid_date, created_by)
         VALUES ($1, $2)
         RETURNING *`,
        [paidDate, req.user.id]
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
  }
);

router.post(
  '/pay-periods/bulk-delete',
  MANAGE,
  [body('period_ids').isArray({ min: 1, max: 300 }), body('period_ids.*').isString().bail().isUUID()],
  async (req, res) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(422).json({ message: 'Select between 1 and 300 valid draft pay runs.' });
    }
    const ids = [...new Set(req.body.period_ids.map((id) => id.toLowerCase()))];
    await withTransaction(pool, async (client) => {
      // ABA submission also locks its pay run. Check for history in a fresh
      // statement after locking, so an ABA committed during the wait is seen.
      const locked = await client.query(
        'SELECT id FROM public_health_pay_periods WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]
      );
      if (locked.rowCount !== ids.length) throw new ServiceError(409, 'A selected pay run is unavailable. Refresh the list and try again.');
      const { rows: periods } = await client.query(
        `SELECT p.id, p.paid_date, (${PERIOD_CAN_DELETE_SQL}) AS can_delete
           FROM public_health_pay_periods p WHERE p.id = ANY($1::uuid[])`, [ids]
      );
      if (periods.some((period) => !period.can_delete)) {
        throw new ServiceError(409, 'Only draft pay runs without an ABA submission can be deleted.');
      }
      await client.query('DELETE FROM public_health_pay_periods WHERE id = ANY($1::uuid[])', [ids]);
      for (const period of periods) {
        await recordAudit({
          client,
          actor: req.user,
          action: 'public_health.period.deleted',
          entityType: 'public_health_pay_period',
          entityId: period.id,
          before: { status: 'draft', paid_date: period.paid_date },
        });
      }
    });
    res.json({ deleted: ids.length });
  }
);

// Brings a draft up to date with current levels, amounts, attendance and
// participants, keeping the officer's own ticks and unticks.
router.post(
  '/pay-periods/:id/refresh',
  MANAGE,
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const outcome = await withTransaction(pool, async (client) => {
      const { rows: [period] } = await client.query('SELECT * FROM public_health_pay_periods WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!period) throw notFound('Pay period not found.');
      if (period.status !== 'draft') throw new ServiceError(400, 'Only a draft pay run can be updated.');
      const totals = async () => (await client.query(
        `SELECT count(*) FILTER (WHERE ${PAYS_SQL} > 0)::int AS paid, COALESCE(sum(${PAYS_SQL}), 0) AS total
           FROM public_health_period_entries WHERE period_id = $1`, [period.id])).rows[0];
      const before = await totals();
      await writeEntries(client, period);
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
  SEE_PAY,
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
                e.sessions_held, e.sessions_attended, e.hold_reason, e.repayment, e.returned_on, e.returned_reason,
                rp.paid_date AS repaid_on,
                p.full_name, p.participant_no, p.bank_bsb, p.bank_account_enc, p.bank_account_name, p.village,
                dp.department_code, dp.division_code, dp.name AS department_name
           FROM public_health_period_entries e
           JOIN public_health_participants p ON p.id = e.participant_id
           LEFT JOIN department_profiles dp ON dp.id = p.department_profile_id
           LEFT JOIN public_health_pay_periods rp ON rp.id = e.repaid_in
          WHERE e.period_id = $1
          ORDER BY p.full_name`,
        [period.id]
      );
      const { rows: [previous] } = await pool.query(
        'SELECT id, paid_date FROM public_health_pay_periods WHERE paid_date < $1 ORDER BY paid_date DESC LIMIT 1', [period.paid_date]);
      // View-only managers see who is paid, not where the money goes.
      const withBank = seesBankDetails(req.user);
      res.json({
        ...period,
        previous: previous || null,
        changes: previous ? await changesSince(previous.id, period.id) : [],
        entries: entries.map((e) => {
          const {
            bank_account_enc, participant_no: number, bank_bsb: bsb, bank_account_name: accountName,
            department_code: department, division_code: division, department_name: departmentName, ...rest
          } = e;
          const bankAccount = decryptSecret(bank_account_enc);
          return {
            ...rest,
            repayment: Number(e.repayment),
            pays: entryPays(e),
            participant_code: participantCode(number),
            department_label: departmentLabel(department, division, departmentName),
            ...(withBank ? { bank_bsb: bsb, bank_account_name: accountName, bank_account: bankAccount } : {}),
            bank_ready: bankDetailsComplete(bsb, bankAccount),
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

/**
 * Who a pay run pays differently from the one before: newly paid, no longer
 * paid, or paid at another level or amount.
 */
async function changesSince(previousId, periodId) {
  const { rows } = await pool.query(
    `WITH now AS (SELECT participant_id, level, ${PAYS_SQL} AS pays FROM public_health_period_entries WHERE period_id = $1),
          before AS (SELECT participant_id, level, ${PAYS_SQL} AS pays FROM public_health_period_entries WHERE period_id = $2)
     SELECT p.id AS participant_id, p.full_name, p.participant_no,
            before.level AS before_level, COALESCE(before.pays, 0) AS before_amount,
            now.level AS after_level, COALESCE(now.pays, 0) AS after_amount
       FROM now FULL JOIN before USING (participant_id)
       JOIN public_health_participants p ON p.id = participant_id
      WHERE COALESCE(now.pays, 0) <> COALESCE(before.pays, 0)
         OR (COALESCE(now.pays, 0) > 0 AND now.level IS DISTINCT FROM before.level)
      ORDER BY p.full_name`,
    [periodId, previousId]
  );
  return rows.map(({ participant_no: number, before_amount: before, after_amount: after, ...row }) => ({
    ...row, participant_code: participantCode(number), before_amount: Number(before), after_amount: Number(after),
  }));
}

router.put(
  '/pay-periods/:id/entries',
  MANAGE,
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
            `SELECT level, sessions_held, sessions_attended, hold_reason FROM public_health_period_entries
              WHERE period_id = $1 AND participant_id = $2`,
            [rows[0].id, e?.participant_id]
          );
          if (!entry) continue;
          // LV0 and a held payment are never paid.
          const active = entry.level !== 'LV0' && !entry.hold_reason && e?.active === true;
          const auto = paidByDefault(entry.level, { held: entry.sessions_held ?? 0, attended: entry.sessions_attended ?? 0 }, entry.hold_reason);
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
  MANAGE,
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

// ===== Returned payments =====
// A payment the bank sent back, recorded on an approved pay run's row. It is
// repaid in the next draft pay run, unless the participant's payment is held.
const returnedParams = [param('id').isUUID(), param('participantId').isUUID()];

router.put(
  '/pay-periods/:id/returned/:participantId',
  MANAGE,
  [...returnedParams, body('reason').isString().bail().trim().notEmpty().withMessage('Enter why it was returned.').isLength({ max: 200 })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const reason = req.body.reason.trim();
    await withTransaction(pool, async (client) => {
      const { rows: [locked] } = await client.query('SELECT id FROM public_health_pay_periods WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!locked) throw notFound('Pay period not found.');
      const period = await getPeriod(locked.id, client);
      if (period.review_stage !== 'approved') throw new ServiceError(409, 'Only a payment in an approved pay run can be returned.');
      const { rows: [entry] } = await client.query(
        `UPDATE public_health_period_entries
            SET returned_on = ${TODAY_SQL}, returned_reason = $3, returned_by = $4, updated_at = NOW()
          WHERE period_id = $1 AND participant_id = $2 AND returned_on IS NULL AND ${PAYS_SQL} > 0
          RETURNING participant_id, ${PAYS_SQL} AS pays`,
        [period.id, req.params.participantId, reason, req.user.id]
      );
      if (!entry) throw new ServiceError(409, 'This pay run has no payment to them to return.');
      await refreshDrafts(client, entry.participant_id);
      await recordAudit({
        client,
        actor: req.user,
        action: 'public_health.payment.returned',
        entityType: 'public_health_participant',
        entityId: entry.participant_id,
        after: { period_id: period.id, paid_date: period.paid_date, amount: Number(entry.pays), reason },
      });
    });
    res.json({ returned: true });
  }
);

// A returned payment recorded by mistake, while it has not been repaid in a submitted pay run.
router.delete('/pay-periods/:id/returned/:participantId', MANAGE, returnedParams, async (req, res) => {
  if (!handleValidation(req, res)) return;
  await withTransaction(pool, async (client) => {
    const { rows: [entry] } = await client.query(
      `SELECT e.participant_id, e.returned_reason, rp.status AS repaid_status, rp.paid_date AS repaid_on
         FROM public_health_period_entries e
         LEFT JOIN public_health_pay_periods rp ON rp.id = e.repaid_in
        WHERE e.period_id = $1 AND e.participant_id = $2 AND e.returned_on IS NOT NULL
          FOR UPDATE OF e`,
      [req.params.id, req.params.participantId]
    );
    if (!entry) throw notFound('No returned payment is recorded here.');
    if (entry.repaid_status && entry.repaid_status !== 'draft') {
      throw new ServiceError(409, `It was repaid in the pay run for ${longDate(entry.repaid_on)}.`);
    }
    await client.query(
      `UPDATE public_health_period_entries
          SET returned_on = NULL, returned_reason = NULL, returned_by = NULL, repaid_in = NULL, updated_at = NOW()
        WHERE period_id = $1 AND participant_id = $2`,
      [req.params.id, entry.participant_id]
    );
    await refreshDrafts(client, entry.participant_id);
    await recordAudit({
      client,
      actor: req.user,
      action: 'public_health.payment.return_removed',
      entityType: 'public_health_participant',
      entityId: entry.participant_id,
      before: { period_id: req.params.id, reason: entry.returned_reason },
    });
  });
  res.json({ returned: false });
});

// ===== Payment holds =====
// A held payment leaves the participant out of pay runs, drafts included,
// until it is released.
router.put(
  '/participants/:id/payment-hold',
  MANAGE,
  [param('id').isUUID(), body('reason').isString().bail().trim().notEmpty().withMessage('Enter why the payment is held.').isLength({ max: 200 })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const reason = req.body.reason.trim();
    await withTransaction(pool, async (client) => {
      const { rows: [participant] } = await client.query(
        `UPDATE public_health_participants
            SET payment_hold = $2, payment_held_on = ${TODAY_SQL}, payment_held_by = $3, updated_at = NOW()
          WHERE id = $1 RETURNING id`,
        [req.params.id, reason, req.user.id]
      );
      if (!participant) throw notFound('Participant not found.');
      await refreshDrafts(client, participant.id);
      await recordAudit({
        client, actor: req.user, action: 'public_health.payment.held', entityType: 'public_health_participant', entityId: participant.id, after: { reason },
      });
    });
    res.json(await loadParticipantRecord(pool, req.params.id, req.user));
  }
);

router.delete('/participants/:id/payment-hold', MANAGE, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  await withTransaction(pool, async (client) => {
    const { rows: [participant] } = await client.query(
      'SELECT id, payment_hold FROM public_health_participants WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!participant) throw notFound('Participant not found.');
    if (!participant.payment_hold) return;
    await client.query(
      'UPDATE public_health_participants SET payment_hold = NULL, payment_held_on = NULL, payment_held_by = NULL, updated_at = NOW() WHERE id = $1',
      [participant.id]
    );
    await refreshDrafts(client, participant.id);
    await recordAudit({
      client, actor: req.user, action: 'public_health.payment.released', entityType: 'public_health_participant', entityId: participant.id,
      before: { reason: participant.payment_hold },
    });
  });
  res.json(await loadParticipantRecord(pool, req.params.id, req.user));
});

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

// ===== Portal sign-in =====
// Issues a participant's temporary portal password, or replaces it when they
// have forgotten theirs. It is shown to the officer once, never stored in the
// clear; the participant chooses their own at first sign-in. Any open portal
// session ends, and a lock-out from failed attempts is cleared.
router.post(
  '/participants/:id/sign-in',
  MANAGE,
  [param('id').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const temporary = newTemporaryPassword();
    const hash = await bcrypt.hash(temporary, PASS_HASH_ROUNDS);
    const outcome = await withTransaction(pool, async (client) => {
      const { rows: [participant] } = await client.query(
        'SELECT id, participant_no, status FROM public_health_participants WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!participant) throw notFound('Participant not found.');
      if (participant.status !== 'active') throw new ServiceError(400, 'Reactivate the participant first.');
      const { rows: [before] } = await client.query('SELECT participant_id FROM public_health_portal_logins WHERE participant_id = $1', [participant.id]);
      await client.query(
        `INSERT INTO public_health_portal_logins (participant_id, password_hash, must_change, issued_by)
         VALUES ($1, $2, TRUE, $3)
         ON CONFLICT (participant_id) DO UPDATE
           SET password_hash = EXCLUDED.password_hash, must_change = TRUE, failed_attempts = 0, locked_until = NULL,
               issued_at = NOW(), issued_by = EXCLUDED.issued_by`,
        [participant.id, hash, req.user.id]
      );
      await client.query('DELETE FROM public_health_portal_sessions WHERE participant_id = $1', [participant.id]);
      return { participant, reset: Boolean(before) };
    });
    await recordAudit({
      actor: req.user,
      action: outcome.reset ? 'public_health.portal.reset' : 'public_health.portal.issued',
      entityType: 'public_health_participant',
      entityId: outcome.participant.id,
    });
    res.json({ participant_code: participantCode(outcome.participant.participant_no), temporary_password: temporary });
  }
);

// Attendance: programmes, sessions, scanning, cards and the single participant record.
router.use(attendanceRouter, dashboardRouter, screeningRouter, loginsRouter, monitoringRouter);

export default router;
