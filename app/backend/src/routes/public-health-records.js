/**
 * Fit for Duty health records: the measures catalogue, check-ins and goals.
 *
 * Mounted inside the public-health router. Health records are open to the
 * officer (manage) and the specialist (assess); the catalogue is the
 * officer's to change. Bank details never pass through here.
 */
import express from 'express';
import { body, param, handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import { withTransaction } from '../lib/transaction.js';
import { collectUpdates, buildUpdateAssignments } from '../lib/sqlUpdate.js';
import { ServiceError, badRequest, notFound } from '../lib/serviceError.js';
import { requirePermission } from '../services/authService.js';
import { recordAudit } from '../services/auditService.js';
import { PERMISSIONS } from '../config.js';
import { defaultComparator, levelRank, meetsTarget } from '../lib/fitForDutyRules.js';
import {
  kpiPayload, latestValue, loadKpis, loadParticipantRecord, loadParticipantSummaries, refreshCalculatedValues,
} from '../services/publicHealthRecords.js';

const router = express.Router();
const HEALTH = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS);
const MANAGE = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE);
const TODAY_SQL = "(NOW() AT TIME ZONE 'Pacific/Nauru')::date";

const optionalText = (field, max) => body(field).optional({ nullable: true }).isString().isLength({ max })
  .withMessage(`${field.replace(/_/g, ' ')} must be at most ${max} characters.`);
const optionalNumber = (field) => body(field).optional({ nullable: true }).isFloat()
  .withMessage(`${field.replace(/_/g, ' ')} must be a number.`);
const optionalDate = (field) => body(field).optional({ nullable: true }).isISO8601({ strict: true })
  .withMessage(`${field.replace(/_/g, ' ')} must be a date.`);

const cleanText = (value) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const text = String(value).trim();
  return text || null;
};
const cleanNumber = (value) => (value === undefined ? undefined : value === null || value === '' ? null : Number(value));

async function today(db = pool) {
  return (await db.query(`SELECT ${TODAY_SQL} AS d`)).rows[0].d;
}

function formatValue(kpi, value) {
  return `${Number(value).toFixed(kpi.decimals)}${kpi.unit ? ` ${kpi.unit}` : ''}`;
}

// ===== Measures (KPI catalogue) =====

router.get('/kpis', HEALTH, async (_req, res) => {
  res.json(await loadKpis());
});

const KPI_FIELDS = ['label', 'unit', 'decimals', 'direction', 'healthy_min', 'healthy_max', 'min_value', 'max_value', 'description', 'active', 'sort_order'];
const kpiValidators = (creating) => [
  creating
    ? body('label').isString().trim().notEmpty().withMessage('Give the measure a name.')
    : body('label').optional().isString().trim().notEmpty().withMessage('Give the measure a name.'),
  optionalText('unit', 20),
  body('decimals').optional().isInt({ min: 0, max: 3 }).withMessage('Decimal places must be 0 to 3.'),
  body('direction').optional().isIn(['lower', 'higher', 'none']).withMessage('Choose which way is better.'),
  optionalNumber('healthy_min'),
  optionalNumber('healthy_max'),
  optionalNumber('min_value'),
  optionalNumber('max_value'),
  optionalText('description', 1000),
  body('active').optional().isBoolean(),
  body('sort_order').optional().isInt(),
];

function normaliseKpi(fields) {
  const out = { ...fields };
  for (const key of ['unit', 'description']) if (key in out) out[key] = cleanText(out[key]);
  for (const key of ['healthy_min', 'healthy_max', 'min_value', 'max_value']) if (key in out) out[key] = cleanNumber(out[key]);
  if ('label' in out) out.label = String(out.label).trim();
  return out;
}

function checkRanges(kpi) {
  if (kpi.healthy_min !== null && kpi.healthy_max !== null && Number(kpi.healthy_min) > Number(kpi.healthy_max)) {
    throw badRequest('The healthy range starts above where it ends.');
  }
  if (kpi.min_value !== null && kpi.max_value !== null && Number(kpi.min_value) > Number(kpi.max_value)) {
    throw badRequest('The accepted range starts above where it ends.');
  }
}

router.post(
  '/kpis',
  MANAGE,
  [body('code').isString().matches(/^[a-z][a-z0-9_]{1,39}$/).withMessage('The code is 2 to 40 lower-case letters, digits or underscores, starting with a letter.'), ...kpiValidators(true)],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const fields = normaliseKpi(collectUpdates(req.body, KPI_FIELDS));
    const kpi = { healthy_min: null, healthy_max: null, min_value: null, max_value: null, ...fields };
    checkRanges(kpi);
    const columns = ['code', ...Object.keys(fields)];
    const values = [req.body.code, ...Object.values(fields)];
    try {
      const { rows: [created] } = await pool.query(
        `INSERT INTO public_health_kpis (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        values
      );
      await recordAudit({ actor: req.user, action: 'public_health.kpi.created', entityType: 'public_health_kpi', entityId: created.id, after: created });
      res.status(201).json(kpiPayload(created));
    } catch (err) {
      if (err.code === '23505') throw new ServiceError(409, `There is already a measure with the code "${req.body.code}".`);
      throw err;
    }
  }
);

router.put('/kpis/:id', MANAGE, [param('id').isUUID(), ...kpiValidators(false)], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { rows: [existing] } = await pool.query('SELECT * FROM public_health_kpis WHERE id = $1', [req.params.id]);
  if (!existing) throw notFound('Measure not found.');
  const updates = normaliseKpi(collectUpdates(req.body, KPI_FIELDS));
  checkRanges({ ...existing, ...updates });
  if (!Object.keys(updates).length) {
    res.json(kpiPayload(existing));
    return;
  }
  const { clause, values } = buildUpdateAssignments(updates, 1);
  const { rows: [updated] } = await pool.query(
    `UPDATE public_health_kpis SET ${clause}, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [req.params.id, ...values]
  );
  await recordAudit({ actor: req.user, action: 'public_health.kpi.updated', entityType: 'public_health_kpi', entityId: updated.id, before: existing, after: updated });
  res.json(kpiPayload(updated));
});

// ===== One participant's record =====

router.get('/participants/:id', HEALTH, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const record = await loadParticipantRecord(pool, req.params.id, req.user);
  if (!record) throw notFound('Participant not found.');
  res.json(record);
});

// ===== Check-ins =====

const assessmentValidators = (creating) => [
  creating
    ? body('assessed_on').isISO8601({ strict: true }).withMessage('Enter the check-in date.')
    : optionalDate('assessed_on'),
  optionalText('assessor', 120),
  optionalText('notes', 4000),
  optionalDate('next_due_on'),
  body('values').optional().isObject().withMessage('Measurements must be sent as a list of values.'),
];

/**
 * Writes the measurements a request carries. A measure the request names is
 * set (or cleared, with null or ''); one it leaves out is untouched, so a
 * retired measure's old value survives an edit made without it on screen.
 * Calculated measures are never written directly. Returns what was written.
 */
async function writeValues(db, assessmentId, values = {}) {
  const kpis = new Map((await loadKpis(db)).map((kpi) => [kpi.code, kpi]));
  const written = {};
  for (const [code, raw] of Object.entries(values || {})) {
    const kpi = kpis.get(code);
    if (!kpi) throw badRequest(`There is no measure called "${code}".`);
    if (kpi.calculation) continue;
    if (raw === null || raw === '' || raw === undefined) {
      await db.query('DELETE FROM public_health_assessment_values WHERE assessment_id = $1 AND kpi_id = $2', [assessmentId, kpi.id]);
      written[code] = null;
      continue;
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) throw badRequest(`${kpi.label} must be a number.`);
    if ((kpi.min_value !== null && value < kpi.min_value) || (kpi.max_value !== null && value > kpi.max_value)) {
      throw badRequest(`${kpi.label} of ${formatValue(kpi, value)} is outside the accepted range `
        + `(${kpi.min_value ?? '…'} to ${kpi.max_value ?? '…'}${kpi.unit ? ` ${kpi.unit}` : ''}). Check the value.`);
    }
    await db.query(
      `INSERT INTO public_health_assessment_values (assessment_id, kpi_id, value) VALUES ($1, $2, $3)
       ON CONFLICT (assessment_id, kpi_id) DO UPDATE SET value = EXCLUDED.value`,
      [assessmentId, kpi.id, value]
    );
    written[code] = value;
  }
  await refreshCalculatedValues(db, assessmentId);
  return written;
}

async function checkDates(db, assessedOn, nextDueOn) {
  if (assessedOn && String(assessedOn) > String(await today(db))) throw badRequest('A check-in cannot be dated in the future.');
  if (assessedOn && nextDueOn && String(nextDueOn) < String(assessedOn)) throw badRequest('The next check-in must be on or after this one.');
}

async function measurementCount(db, assessmentId) {
  return (await db.query('SELECT count(*)::int AS n FROM public_health_assessment_values WHERE assessment_id = $1', [assessmentId])).rows[0].n;
}

router.post('/participants/:id/assessments', HEALTH, [param('id').isUUID(), ...assessmentValidators(true)], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const assessment = await withTransaction(pool, async (client) => {
    const { rows: [participant] } = await client.query('SELECT id FROM public_health_participants WHERE id = $1', [req.params.id]);
    if (!participant) throw notFound('Participant not found.');
    await checkDates(client, req.body.assessed_on, req.body.next_due_on);
    const { rows: [created] } = await client.query(
      `INSERT INTO public_health_assessments (participant_id, assessed_on, assessor, notes, next_due_on, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *`,
      [participant.id, req.body.assessed_on, cleanText(req.body.assessor) ?? null, cleanText(req.body.notes) ?? null, req.body.next_due_on || null, req.user.id]
    );
    const values = await writeValues(client, created.id, req.body.values);
    if (!(await measurementCount(client, created.id))) throw badRequest('Enter at least one measurement.');
    return { ...created, values };
  });
  await recordAudit({
    actor: req.user, action: 'public_health.assessment.recorded', entityType: 'public_health_participant', entityId: req.params.id,
    after: { assessment_id: assessment.id, assessed_on: assessment.assessed_on, values: assessment.values },
  });
  res.status(201).json(await loadParticipantRecord(pool, req.params.id, req.user));
});

router.put('/assessments/:id', HEALTH, [param('id').isUUID(), ...assessmentValidators(false)], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { before, participantId, values } = await withTransaction(pool, async (client) => {
    const { rows: [existing] } = await client.query('SELECT * FROM public_health_assessments WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!existing) throw notFound('Check-in not found.');
    const updates = collectUpdates(req.body, ['assessed_on', 'assessor', 'notes', 'next_due_on']);
    for (const key of ['assessor', 'notes']) if (key in updates) updates[key] = cleanText(updates[key]);
    if ('next_due_on' in updates) updates.next_due_on = updates.next_due_on || null;
    await checkDates(client, updates.assessed_on ?? existing.assessed_on, 'next_due_on' in updates ? updates.next_due_on : existing.next_due_on);
    const { clause, values: params } = buildUpdateAssignments({ ...updates, updated_by: req.user.id }, 1);
    await client.query(`UPDATE public_health_assessments SET ${clause}, updated_at = NOW() WHERE id = $1`, [existing.id, ...params]);
    const written = await writeValues(client, existing.id, req.body.values);
    if (!(await measurementCount(client, existing.id))) throw badRequest('A check-in needs at least one measurement. Delete it instead.');
    // A new height changes BMI on later check-ins that borrowed it.
    if ('height' in written || 'assessed_on' in updates) {
      const { rows: later } = await client.query(
        'SELECT id FROM public_health_assessments WHERE participant_id = $1 AND id <> $2', [existing.participant_id, existing.id]);
      for (const row of later) await refreshCalculatedValues(client, row.id);
    }
    return { before: existing, participantId: existing.participant_id, values: written };
  });
  await recordAudit({
    actor: req.user, action: 'public_health.assessment.updated', entityType: 'public_health_participant', entityId: participantId,
    before: { assessment_id: before.id, assessed_on: before.assessed_on, notes: before.notes },
    after: { assessment_id: before.id, ...collectUpdates(req.body, ['assessed_on', 'assessor', 'notes', 'next_due_on']), values },
  });
  res.json(await loadParticipantRecord(pool, participantId, req.user));
});

router.delete('/assessments/:id', HEALTH, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const removed = await withTransaction(pool, async (client) => {
    const { rows: [existing] } = await client.query('SELECT * FROM public_health_assessments WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!existing) throw notFound('Check-in not found.');
    const { rows: values } = await client.query(
      `SELECT k.code, v.value FROM public_health_assessment_values v JOIN public_health_kpis k ON k.id = v.kpi_id WHERE v.assessment_id = $1`,
      [existing.id]
    );
    await client.query('DELETE FROM public_health_assessments WHERE id = $1', [existing.id]);
    const { rows: others } = await client.query('SELECT id FROM public_health_assessments WHERE participant_id = $1', [existing.participant_id]);
    for (const row of others) await refreshCalculatedValues(client, row.id);
    return { ...existing, values: Object.fromEntries(values.map((v) => [v.code, Number(v.value)])) };
  });
  await recordAudit({
    actor: req.user, action: 'public_health.assessment.deleted', entityType: 'public_health_participant', entityId: removed.participant_id,
    before: { assessment_id: removed.id, assessed_on: removed.assessed_on, assessor: removed.assessor, notes: removed.notes, values: removed.values },
  });
  res.json(await loadParticipantRecord(pool, removed.participant_id, req.user));
});

// ===== Goals =====

router.post(
  '/participants/:id/goals',
  HEALTH,
  [
    param('id').isUUID(),
    body('kpi_code').isString().notEmpty().withMessage('Choose a measure.'),
    body('target_level').isIn(['LV1', 'LV2', 'LV3']).withMessage('Choose the level this goal leads to.'),
    body('target_value').isFloat().withMessage('Enter a target value.'),
    body('comparator').optional({ nullable: true }).isIn(['at_most', 'at_least']),
    optionalDate('due_on'),
    optionalText('notes', 2000),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const goal = await withTransaction(pool, async (client) => {
      // One goal at a time per participant, so two checks of the level cannot interleave.
      const { rows: [participant] } = await client.query('SELECT id, full_name FROM public_health_participants WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!participant) throw notFound('Participant not found.');
      const { rows: [kpi] } = await client.query('SELECT * FROM public_health_kpis WHERE code = $1', [req.body.kpi_code]);
      if (!kpi) throw badRequest('That measure does not exist.');
      const comparator = req.body.comparator || defaultComparator(kpi.direction);
      if (!comparator) throw badRequest(`${kpi.label} is recorded only, with no better direction. Say whether the target is a most or a least.`);
      const [summary] = await loadParticipantSummaries(client, { participantId: participant.id });
      if (levelRank(req.body.target_level) <= levelRank(summary.current_level)) {
        throw badRequest(`${participant.full_name} is already at ${summary.current_level}. Set goals toward a higher level.`);
      }
      const baseline = await latestValue(client, participant.id, kpi.code);
      const target = Number(req.body.target_value);
      if (baseline && meetsTarget(comparator, baseline.value, target)) {
        throw badRequest(`The latest ${kpi.label.toLowerCase()} (${formatValue(kpi, baseline.value)} on ${baseline.assessed_on}) already meets this target. Set a target beyond it.`);
      }
      const { rows: [created] } = await client.query(
        `INSERT INTO public_health_goals (participant_id, kpi_id, target_level, comparator, target_value, baseline_value, due_on, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [participant.id, kpi.id, req.body.target_level, comparator, target, baseline?.value ?? null, req.body.due_on || null, cleanText(req.body.notes) ?? null, req.user.id]
      );
      return created;
    });
    await recordAudit({ actor: req.user, action: 'public_health.goal.set', entityType: 'public_health_participant', entityId: req.params.id, after: goal });
    res.status(201).json(await loadParticipantRecord(pool, req.params.id, req.user));
  }
);

router.patch(
  '/goals/:id',
  HEALTH,
  [
    param('id').isUUID(),
    optionalNumber('target_value'),
    optionalDate('due_on'),
    optionalText('notes', 2000),
    body('status').optional().isIn(['withdrawn']).withMessage('A goal can only be withdrawn here; it is achieved by moving up a level.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { before, after } = await withTransaction(pool, async (client) => {
      const { rows: [existing] } = await client.query('SELECT * FROM public_health_goals WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!existing) throw notFound('Goal not found.');
      if (existing.status !== 'open') throw badRequest('This goal is closed and can no longer be changed.');
      const updates = collectUpdates(req.body, ['target_value', 'due_on', 'notes', 'status']);
      if ('target_value' in updates) {
        if (updates.target_value === null || updates.target_value === '') throw badRequest('Enter a target value.');
        updates.target_value = Number(updates.target_value);
      }
      if ('notes' in updates) updates.notes = cleanText(updates.notes);
      if ('due_on' in updates) updates.due_on = updates.due_on || null;
      if (updates.status === 'withdrawn') updates.closed_on = await today(client);
      if (!Object.keys(updates).length) return { before: existing, after: existing };
      const { clause, values } = buildUpdateAssignments(updates, 1);
      const { rows: [updated] } = await client.query(
        `UPDATE public_health_goals SET ${clause}, updated_at = NOW() WHERE id = $1 RETURNING *`, [existing.id, ...values]);
      return { before: existing, after: updated };
    });
    await recordAudit({
      actor: req.user, action: after.status === 'withdrawn' ? 'public_health.goal.withdrawn' : 'public_health.goal.updated',
      entityType: 'public_health_participant', entityId: before.participant_id, before, after,
    });
    res.json(await loadParticipantRecord(pool, before.participant_id, req.user));
  }
);

export default router;
