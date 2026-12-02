/**
 * Fit for Duty attendance: programmes, the sessions they hold, who came (and
 * left, where a programme needs check-out), the participant cards scanned at
 * the door, approved absences, and the single participant record.
 *
 * Mounted inside the public-health router. Attendance staff (assess) scan
 * cards and keep registers; officers (manage) also set up programmes and
 * reissue cards. Bank details never pass through here.
 */
import express from 'express';
import { body, param, query, handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import { withTransaction } from '../lib/transaction.js';
import { collectUpdates, buildUpdateAssignments } from '../lib/sqlUpdate.js';
import { ServiceError, badRequest, notFound } from '../lib/serviceError.js';
import { requirePermission } from '../services/authService.js';
import { recordAudit } from '../services/auditService.js';
import { PERMISSIONS } from '../config.js';
import { cardLabel, departmentLabel, newCardCode, participantCode, readCardCode } from '../lib/fitForDutyRules.js';
import { loadParticipantRecord, loadParticipantSummaries } from '../services/publicHealthRecords.js';

const router = express.Router();
const STAFF = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS);
const MANAGE = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE);
// Screening verifiers read the participant record, and nothing else here.
const READ = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS, PERMISSIONS.PUBLIC_HEALTH_VERIFY);
const TODAY_SQL = "(NOW() AT TIME ZONE 'Pacific/Nauru')::date";

const cleanText = (value) => {
  if (value === undefined) return undefined;
  const text = value === null ? '' : String(value).trim();
  return text || null;
};

// ===== Programmes =====

const PROGRAMME_SQL = `
  SELECT pr.*, COALESCE(st.sessions_held, 0) AS sessions_held, st.last_held_on, COALESCE(st.attendances, 0) AS attendances
    FROM public_health_programmes pr
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS sessions_held, max(s.held_on) AS last_held_on, sum(c.n)::int AS attendances
        FROM public_health_sessions s
        JOIN LATERAL (SELECT count(*)::int AS n FROM public_health_attendance a WHERE a.session_id = s.id) c ON c.n > 0
       WHERE s.programme_id = pr.id
    ) st ON TRUE`;

async function getProgramme(id, db = pool) {
  const { rows: [row] } = await db.query(`${PROGRAMME_SQL} WHERE pr.id = $1`, [id]);
  return row || null;
}

const duplicateName = (err) => {
  if (err.code === '23505') return new ServiceError(409, 'There is already a programme with this name.');
  return err;
};

const programmeValidators = (creating) => [
  creating
    ? body('name').isString().trim().notEmpty().isLength({ max: 80 }).withMessage('Give the programme a name.')
    : body('name').optional().isString().trim().notEmpty().isLength({ max: 80 }).withMessage('Give the programme a name.'),
  body('schedule').optional({ nullable: true }).isString().isLength({ max: 80 }),
  body('location').optional({ nullable: true }).isString().isLength({ max: 80 }),
  body('points').optional().isInt({ min: 1, max: 10 }).withMessage('Points are 1 to 10.'),
  body('checkout').optional().isBoolean(),
  body('active').optional().isBoolean(),
];

function programmeFields(source) {
  const fields = collectUpdates(source, ['name', 'schedule', 'location', 'points', 'checkout', 'active']);
  for (const key of ['name', 'schedule', 'location']) if (key in fields) fields[key] = cleanText(fields[key]);
  if ('points' in fields) fields.points = Number(fields.points);
  for (const key of ['checkout', 'active']) if (key in fields) fields[key] = fields[key] === true || fields[key] === 'true';
  return fields;
}

router.get('/programmes', STAFF, async (_req, res) => {
  const { rows } = await pool.query(`${PROGRAMME_SQL} ORDER BY pr.active DESC, lower(pr.name)`);
  res.json(rows);
});

router.get('/programmes/:id', STAFF, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const programme = await getProgramme(req.params.id);
  if (!programme) throw notFound('Programme not found.');
  res.json(programme);
});

router.post('/programmes', MANAGE, programmeValidators(true), async (req, res) => {
  if (!handleValidation(req, res)) return;
  const fields = { ...programmeFields(req.body), created_by: req.user.id };
  delete fields.active;
  const columns = Object.keys(fields);
  const { rows: [created] } = await pool.query(
    `INSERT INTO public_health_programmes (${columns.join(', ')})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(fields)
  ).catch((err) => { throw duplicateName(err); });
  const programme = await getProgramme(created.id);
  await recordAudit({
    actor: req.user, action: 'public_health.programme.created', entityType: 'public_health_programme', entityId: programme.id,
    after: programmeFields(programme),
  });
  res.status(201).json(programme);
});

router.patch('/programmes/:id', MANAGE, [param('id').isUUID(), ...programmeValidators(false)], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const before = await getProgramme(req.params.id);
  if (!before) throw notFound('Programme not found.');
  const updates = programmeFields(req.body);
  if (Object.keys(updates).length) {
    const { clause, values } = buildUpdateAssignments(updates, 1);
    await pool.query(`UPDATE public_health_programmes SET ${clause}, updated_at = NOW() WHERE id = $1`, [before.id, ...values])
      .catch((err) => { throw duplicateName(err); });
  }
  const after = await getProgramme(before.id);
  await recordAudit({
    actor: req.user, action: 'public_health.programme.updated', entityType: 'public_health_programme', entityId: before.id,
    before: Object.fromEntries(Object.keys(updates).map((key) => [key, before[key]])),
    after: Object.fromEntries(Object.keys(updates).map((key) => [key, after[key]])),
  });
  res.json(after);
});

// ===== Sessions =====

// Who can be checked in, as a register needs them for finding people by name
// and knowing a card without a signal: active participants, nothing about
// their attendance or pay. Light enough for every phone at the door.
router.get('/check-in/participants', STAFF, async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, p.participant_no, p.full_name, p.village, p.external_ref, p.workplace, p.phone, p.card_code, p.status,
            dp.department_code, dp.division_code, dp.name AS department_name,
            COALESCE((SELECT level FROM public_health_participant_levels l
                       WHERE l.participant_id = p.id AND l.effective_to IS NULL
                       ORDER BY l.effective_from DESC LIMIT 1), 'LV1') AS current_level
       FROM public_health_participants p
       LEFT JOIN department_profiles dp ON dp.id = p.department_profile_id
      WHERE p.status = 'active'
      ORDER BY p.full_name`
  );
  res.json(rows.map(({ card_code: code, department_code: department, division_code: division, department_name: name, ...row }) => ({
    ...row,
    participant_code: participantCode(row.participant_no),
    card: cardLabel(code),
    department_label: departmentLabel(department, division, name),
  })));
});

const COUNTS_SQL = (session) => `
  (SELECT count(*)::int FROM public_health_attendance a WHERE a.session_id = ${session}) AS attended,
  (SELECT count(a.checked_out_at)::int FROM public_health_attendance a WHERE a.session_id = ${session}) AS checked_out`;

const SESSION_SQL = `
  SELECT s.id, s.programme_id, s.held_on, s.points, s.checkout, s.created_at,
         pr.name AS programme, pr.location, pr.schedule,
         r.display_name AS opened_by, ${COUNTS_SQL('s.id')}
    FROM public_health_sessions s
    JOIN public_health_programmes pr ON pr.id = s.programme_id
    LEFT JOIN reviewers r ON r.id = s.created_by`;

/**
 * A session's register, latest first; with `since`, only the people who came
 * or left from then on; with `participantId`, only that person.
 */
async function registerRows(db, sessionId, { since = null, participantId = null } = {}) {
  const { rows } = await db.query(
    `SELECT a.participant_id, a.method, a.recorded_at, r.display_name AS recorded_by, a.checked_out_at,
            p.full_name, p.participant_no, p.external_ref, p.village, p.status,
            COALESCE((SELECT level FROM public_health_participant_levels l
                       WHERE l.participant_id = p.id AND l.effective_to IS NULL
                       ORDER BY l.effective_from DESC LIMIT 1), 'LV1') AS current_level
       FROM public_health_attendance a
       JOIN public_health_participants p ON p.id = a.participant_id
       LEFT JOIN reviewers r ON r.id = a.recorded_by
      WHERE a.session_id = $1
        AND ($2::timestamptz IS NULL OR a.recorded_at >= $2 OR a.checked_out_at >= $2)
        AND ($3::uuid IS NULL OR a.participant_id = $3)
      ORDER BY a.recorded_at DESC`,
    [sessionId, since, participantId]
  );
  return rows.map(({ participant_no: number, ...row }) => ({ ...row, participant_code: participantCode(number) }));
}

async function getSession(id, db = pool) {
  const { rows: [session] } = await db.query(`${SESSION_SQL} WHERE s.id = $1`, [id]);
  if (!session) return null;
  return { ...session, attendance: await registerRows(db, id) };
}

router.get(
  '/sessions',
  STAFF,
  [query('programme_id').optional().isUUID(), query('from').optional().isISO8601({ strict: true }), query('to').optional().isISO8601({ strict: true })],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { rows } = await pool.query(
      `${SESSION_SQL}
        WHERE ($1::uuid IS NULL OR s.programme_id = $1)
          AND ($2::date IS NULL OR s.held_on >= $2)
          AND ($3::date IS NULL OR s.held_on <= $3)
        ORDER BY s.held_on DESC, pr.name`,
      [req.query.programme_id || null, req.query.from || null, req.query.to || null]
    );
    res.json(rows);
  }
);

// Opens a programme's session for a day, or returns the one already open, so
// two phones at the same door share one register.
router.post(
  '/sessions',
  STAFF,
  [body('programme_id').isUUID().withMessage('Choose a programme.'), body('held_on').optional().isISO8601({ strict: true }).withMessage('Choose a date.')],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const id = await withTransaction(pool, async (client) => {
      const { rows: [programme] } = await client.query(
        `SELECT id, points, checkout, active, ${TODAY_SQL} AS today FROM public_health_programmes WHERE id = $1`, [req.body.programme_id]);
      if (!programme) throw notFound('Programme not found.');
      const heldOn = req.body.held_on ? String(req.body.held_on).slice(0, 10) : programme.today;
      if (heldOn > programme.today) throw badRequest('A session cannot be in the future.');
      const { rows: [existing] } = await client.query(
        'SELECT id FROM public_health_sessions WHERE programme_id = $1 AND held_on = $2', [programme.id, heldOn]);
      if (existing) return existing.id;
      if (!programme.active) throw badRequest('This programme is no longer running.');
      const { rows: [created] } = await client.query(
        `INSERT INTO public_health_sessions (programme_id, held_on, points, checkout, created_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (programme_id, held_on) DO UPDATE SET programme_id = EXCLUDED.programme_id
         RETURNING id`,
        [programme.id, heldOn, programme.points, programme.checkout, req.user.id]
      );
      return created.id;
    });
    res.status(201).json(await getSession(id));
  }
);

router.get('/sessions/:id', STAFF, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const session = await getSession(req.params.id);
  if (!session) throw notFound('Session not found.');
  res.json(session);
});

// What changed on a register since `since`, for every device at the door to
// keep its count and list current without fetching the whole register. The
// counts let a device spot what this misses (someone taken off, or a scan
// sent later from a phone that was offline) and fetch the whole register.
router.get(
  '/sessions/:id/changes',
  STAFF,
  [param('id').isUUID(), query('since').isISO8601().withMessage('Give a time.')],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { rows: [counts] } = await pool.query(`SELECT NOW() AS now, ${COUNTS_SQL('s.id')} FROM public_health_sessions s WHERE s.id = $1`, [req.params.id]);
    if (!counts) throw notFound('Session not found.');
    res.json({ ...counts, attendance: await registerRows(pool, req.params.id, { since: req.query.since }) });
  }
);

// Only an empty session can go: one with attendance is part of people's pay.
router.delete('/sessions/:id', STAFF, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  await withTransaction(pool, async (client) => {
    const { rows: [session] } = await client.query('SELECT id FROM public_health_sessions WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!session) throw notFound('Session not found.');
    const { rows: [{ n }] } = await client.query('SELECT count(*)::int AS n FROM public_health_attendance WHERE session_id = $1', [session.id]);
    if (n) throw badRequest('Remove everyone from the register before deleting the session.');
    await client.query('DELETE FROM public_health_sessions WHERE id = $1', [session.id]);
  });
  res.status(204).end();
});

/** What a scan shows at the door: who it was and how their phase stands. */
function scanPayload(summary) {
  const { id, full_name, participant_code, department_label, village, current_level, card, phase, ready_level } = summary;
  return { id, full_name, participant_code, department_label, village, current_level, card, phase, ready_level };
}

function auditAttendance(actor, session, participantId, method, { client, source, action = 'public_health.attendance.recorded' } = {}) {
  return recordAudit({
    client, actor, action,
    entityType: 'public_health_participant', entityId: participantId,
    after: { session_id: session.id, programme: session.programme, held_on: session.held_on, method },
    metadata: source ? { source } : undefined,
  });
}

// Records one person at a session, from their card or by name. At a session
// with check-out, the next scan checks them out. Scanning again is not an error: the reply says where they
// stand. A scan kept on a phone while it was offline comes with the time it
// was made (`scanned_at`), used when it falls on the session's day.
// The reply carries only this person's line and the counts, not the register.
router.post(
  '/sessions/:id/attendance',
  STAFF,
  [
    param('id').isUUID(),
    body('card').optional().isString().isLength({ max: 60 }),
    body('participant_id').optional().isUUID(),
    body('scanned_at').optional().isISO8601().withMessage('Give the time of the scan.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const byCard = req.body.card !== undefined;
    const method = byCard ? 'scan' : 'name';
    if (!byCard && !req.body.participant_id) throw badRequest('Scan a card or choose a participant.');
    const outcome = await withTransaction(pool, async (client) => {
      const { rows: [session] } = await client.query(
        `SELECT s.id, s.held_on, s.checkout, pr.name AS programme,
                COALESCE(CASE WHEN $2::timestamptz BETWEEN (s.held_on::timestamp AT TIME ZONE 'Pacific/Nauru') AND NOW()
                              THEN $2::timestamptz END, NOW()) AS at
           FROM public_health_sessions s
           JOIN public_health_programmes pr ON pr.id = s.programme_id WHERE s.id = $1`, [req.params.id, req.body.scanned_at ?? null]);
      if (!session) throw notFound('Session not found.');
      let participant;
      if (byCard) {
        const code = readCardCode(req.body.card);
        if (!code) throw badRequest('This is not a Fit for Duty card.');
        ({ rows: [participant] } = await client.query('SELECT id, full_name, status FROM public_health_participants WHERE card_code = $1 FOR KEY SHARE', [code]));
        if (!participant) throw notFound('Card not recognised. It may have been replaced.');
      } else {
        ({ rows: [participant] } = await client.query('SELECT id, full_name, status FROM public_health_participants WHERE id = $1 FOR KEY SHARE', [req.body.participant_id]));
        if (!participant) throw notFound('Participant not found.');
      }
      if (participant.status !== 'active') throw badRequest(`${participant.full_name} is inactive.`);
      const { rows: [mark] } = await client.query(
        `INSERT INTO public_health_attendance (session_id, participant_id, method, recorded_by, recorded_at)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (session_id, participant_id) DO NOTHING
         RETURNING recorded_at`,
        [session.id, participant.id, method, req.user.id, session.at]
      );
      if (mark) return { session, participant, result: 'recorded' };
      const { rows: [earlier] } = await client.query(
        'SELECT recorded_at, checked_out_at FROM public_health_attendance WHERE session_id = $1 AND participant_id = $2 FOR UPDATE',
        [session.id, participant.id]
      );
      if (!session.checkout || earlier.checked_out_at) return { session, participant, result: 'already', earlier };
      await client.query(
        'UPDATE public_health_attendance SET checked_out_at = $3, checked_out_by = $4 WHERE session_id = $1 AND participant_id = $2',
        [session.id, participant.id, session.at, req.user.id]
      );
      return { session, participant, result: 'checked_out', earlier };
    });
    const { session, participant, result } = outcome;
    const source = req.body.scanned_at ? 'offline' : undefined;
    if (result === 'recorded') await auditAttendance(req.user, session, participant.id, method, { source });
    if (result === 'checked_out') await auditAttendance(req.user, session, participant.id, method, { source, action: 'public_health.attendance.checked_out' });
    const [[summary], [entry], { rows: [counts] }] = await Promise.all([
      loadParticipantSummaries(pool, { participantId: participant.id }),
      registerRows(pool, session.id, { participantId: participant.id }),
      pool.query(`SELECT ${COUNTS_SQL('$1::uuid')}`, [session.id]),
    ]);
    res.status(result === 'recorded' ? 201 : 200).json({
      result,
      recorded_at: outcome.earlier?.recorded_at ?? null,
      participant: scanPayload(summary),
      entry: entry ?? null,
      ...counts,
    });
  }
);

router.post(
  '/sessions/:id/attendance/bulk',
  STAFF,
  [
    param('id').isUUID(),
    body('participant_ids').isArray({ min: 1, max: 300 }).withMessage('Select between 1 and 300 participants.'),
    body('participant_ids.*').isString().bail().isUUID(),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const ids = [...new Set(req.body.participant_ids.map((id) => id.toLowerCase()))];
    const outcome = await withTransaction(pool, async (client) => {
      const { rows: [session] } = await client.query(
        `SELECT s.id, s.held_on, pr.name AS programme FROM public_health_sessions s
           JOIN public_health_programmes pr ON pr.id = s.programme_id WHERE s.id = $1 FOR KEY SHARE OF s`,
        [req.params.id]
      );
      if (!session) throw notFound('Session not found.');
      const { rows: eligible } = await client.query(
        "SELECT id FROM public_health_participants WHERE id = ANY($1::uuid[]) AND status = 'active' ORDER BY id FOR SHARE",
        [ids]
      );
      const { rows: added } = await client.query(
        `INSERT INTO public_health_attendance (session_id, participant_id, method, recorded_by)
           SELECT $1, participant_id, 'name', $3 FROM unnest($2::uuid[]) AS chosen(participant_id) ORDER BY participant_id
         ON CONFLICT (session_id, participant_id) DO NOTHING RETURNING participant_id`,
        [session.id, eligible.map(({ id }) => id), req.user.id]
      );
      for (const { participant_id } of added) await auditAttendance(req.user, session, participant_id, 'name', { client, source: 'paper_register' });
      return { recorded: added.length, already: eligible.length - added.length, unavailable: ids.length - eligible.length };
    });
    res.status(outcome.recorded ? 201 : 200).json({ ...outcome, session: await getSession(req.params.id) });
  }
);

router.delete(
  '/sessions/:id/attendance/:participantId',
  STAFF,
  [param('id').isUUID(), param('participantId').isUUID()],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { rows: [removed] } = await pool.query(
      `DELETE FROM public_health_attendance a USING public_health_sessions s, public_health_programmes pr
        WHERE a.session_id = $1 AND a.participant_id = $2 AND s.id = a.session_id AND pr.id = s.programme_id
        RETURNING s.held_on, pr.name AS programme, a.method, a.recorded_at`,
      [req.params.id, req.params.participantId]
    );
    if (!removed) throw notFound('That person is not on this register.');
    await recordAudit({
      actor: req.user, action: 'public_health.attendance.removed', entityType: 'public_health_participant', entityId: req.params.participantId,
      before: { session_id: req.params.id, ...removed },
    });
    res.json(await getSession(req.params.id));
  }
);

// ===== Participant record and card =====

router.get('/participants/:id', READ, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const record = await loadParticipantRecord(pool, req.params.id, req.user);
  if (!record) throw notFound('Participant not found.');
  res.json(record);
});

// ===== Approved absences and medical exemptions =====

const ABSENCE_KINDS = ['absence', 'medical'];

router.post(
  '/participants/:id/absences',
  MANAGE,
  [
    param('id').isUUID(),
    body('kind').isIn(ABSENCE_KINDS).withMessage('Choose approved absence or medical exemption.'),
    body('starts_on').isISO8601({ strict: true }).withMessage('Choose the first day.'),
    body('ends_on').isISO8601({ strict: true }).withMessage('Choose the last day.'),
    body('reason').isString().trim().notEmpty().isLength({ max: 200 }).withMessage('Give a reason, up to 200 characters.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const fields = { kind: req.body.kind, starts_on: req.body.starts_on.slice(0, 10), ends_on: req.body.ends_on.slice(0, 10), reason: req.body.reason };
    if (fields.ends_on < fields.starts_on) throw badRequest('The last day is before the first.');
    await withTransaction(pool, async (client) => {
      const { rows: [participant] } = await client.query('SELECT id FROM public_health_participants WHERE id = $1 FOR KEY SHARE', [req.params.id]);
      if (!participant) throw notFound('Participant not found.');
      const { rows: [absence] } = await client.query(
        `INSERT INTO public_health_absences (participant_id, kind, starts_on, ends_on, reason, approved_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [participant.id, fields.kind, fields.starts_on, fields.ends_on, fields.reason, req.user.id]
      );
      await recordAudit({
        client, actor: req.user, action: 'public_health.absence.recorded', entityType: 'public_health_participant', entityId: participant.id,
        after: { absence_id: absence.id, ...fields },
      });
    });
    res.status(201).json(await loadParticipantRecord(pool, req.params.id, req.user));
  }
);

router.delete('/participants/:id/absences/:absenceId', MANAGE, [param('id').isUUID(), param('absenceId').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  await withTransaction(pool, async (client) => {
    const { rows: [removed] } = await client.query(
      'DELETE FROM public_health_absences WHERE id = $1 AND participant_id = $2 RETURNING id, kind, starts_on, ends_on, reason',
      [req.params.absenceId, req.params.id]
    );
    if (!removed) throw notFound('Absence not found.');
    const { id, ...fields } = removed;
    await recordAudit({
      client, actor: req.user, action: 'public_health.absence.removed', entityType: 'public_health_participant', entityId: req.params.id,
      before: { absence_id: id, ...fields },
    });
  });
  res.json(await loadParticipantRecord(pool, req.params.id, req.user));
});

// A lost card is replaced with a new code; the old card stops working.
router.post('/participants/:id/card', MANAGE, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { before, after } = await withTransaction(pool, async (client) => {
    const { rows: [existing] } = await client.query('SELECT id, card_code FROM public_health_participants WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!existing) throw notFound('Participant not found.');
    for (let attempt = 0; ; attempt += 1) {
      const code = newCardCode();
      try {
        await client.query('SAVEPOINT new_card');
        await client.query(
          `UPDATE public_health_participants SET card_code = $1, card_issued_on = ${TODAY_SQL}, updated_at = NOW() WHERE id = $2`,
          [code, existing.id]
        );
        await client.query('RELEASE SAVEPOINT new_card');
        return { before: existing.card_code, after: code };
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT new_card');
        if (err.constraint !== 'idx_ph_participants_card' || attempt >= 5) throw err;
      }
    }
  });
  await recordAudit({
    actor: req.user, action: 'public_health.card.reissued', entityType: 'public_health_participant', entityId: req.params.id,
    before: { card: cardLabel(before) }, after: { card: cardLabel(after) },
  });
  res.json(await loadParticipantRecord(pool, req.params.id, req.user));
});

export default router;
