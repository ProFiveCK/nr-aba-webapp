/**
 * Fit for Duty monitoring and evaluation: the programme's objectives, each
 * measured by one of the report's figures, and the report for a period
 * (lib/fitForDutyMonitoring.js). Everyone who sees the dashboard sees it;
 * officers set the objectives.
 */
import express from 'express';
import { pool } from '../db.js';
import { body, param, query, handleValidation } from '../middleware/validation.js';
import { MANAGE, SEE } from '../services/publicHealthAccess.js';
import { recordAudit } from '../services/auditService.js';
import { badRequest, notFound } from '../lib/serviceError.js';
import { INDICATORS, monitoringReport } from '../lib/fitForDutyMonitoring.js';
import { attendanceBy, excusedDays, heldSessions, loadLevelRules, TODAY_SQL } from '../services/publicHealthRecords.js';

const router = express.Router();

const OBJECTIVES_SQL = 'SELECT id, objective, indicator, target FROM public_health_objectives ORDER BY created_at, id';

const objectiveValidators = [
  body('objective').isString().trim().notEmpty().isLength({ max: 200 }).withMessage('Describe the objective.'),
  body('indicator').isIn(INDICATORS).withMessage('Choose how it is measured.'),
  body('target').isFloat({ min: 0, max: 99999999 }).withMessage('Give a target of zero or more.'),
];
const objectiveFields = ({ objective, indicator, target }) => ({ objective: objective.trim(), indicator, target: Number(target) });

router.get('/objectives', SEE, async (_req, res) => {
  const { rows } = await pool.query(OBJECTIVES_SQL);
  res.json(rows.map((row) => ({ ...row, target: Number(row.target) })));
});

router.post('/objectives', MANAGE, objectiveValidators, async (req, res) => {
  if (!handleValidation(req, res)) return;
  const fields = objectiveFields(req.body);
  const { rows: [created] } = await pool.query(
    `INSERT INTO public_health_objectives (objective, indicator, target, created_by) VALUES ($1, $2, $3, $4)
     RETURNING id, objective, indicator, target`,
    [fields.objective, fields.indicator, fields.target, req.user.id]
  );
  await recordAudit({ actor: req.user, action: 'public_health.objective.created', entityType: 'public_health_objective', entityId: created.id, after: fields });
  res.status(201).json({ ...created, target: Number(created.target) });
});

router.put('/objectives/:id', MANAGE, [param('id').isUUID(), ...objectiveValidators], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const fields = objectiveFields(req.body);
  const { rows: [before] } = await pool.query('SELECT objective, indicator, target FROM public_health_objectives WHERE id = $1', [req.params.id]);
  if (!before) throw notFound('Objective not found.');
  const { rows: [saved] } = await pool.query(
    'UPDATE public_health_objectives SET objective = $2, indicator = $3, target = $4 WHERE id = $1 RETURNING id, objective, indicator, target',
    [req.params.id, fields.objective, fields.indicator, fields.target]
  );
  await recordAudit({
    actor: req.user, action: 'public_health.objective.updated', entityType: 'public_health_objective', entityId: saved.id,
    before: { ...before, target: Number(before.target) }, after: fields,
  });
  res.json({ ...saved, target: Number(saved.target) });
});

router.delete('/objectives/:id', MANAGE, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { rows: [removed] } = await pool.query('DELETE FROM public_health_objectives WHERE id = $1 RETURNING objective, indicator, target', [req.params.id]);
  if (!removed) throw notFound('Objective not found.');
  await recordAudit({
    actor: req.user, action: 'public_health.objective.deleted', entityType: 'public_health_objective', entityId: req.params.id,
    before: { ...removed, target: Number(removed.target) },
  });
  res.status(204).end();
});

const dateValidator = (key) => query(key).isISO8601({ strict: true }).withMessage('Enter a valid reporting period date.');

router.get('/monitoring', SEE, [dateValidator('from'), dateValidator('to')], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const from = String(req.query.from).slice(0, 10);
  const to = String(req.query.to).slice(0, 10);
  if (from > to) throw badRequest('The reporting period end must be on or after its start.');

  const [{ rows: people }, { rows: levelRows }, { rows: objectives }, { rows: [{ today }] }] = await Promise.all([
    pool.query(
      `SELECT p.id, p.enrolled_on, p.status, p.withdrawn_on, dp.department_code,
              (SELECT c.name FROM department_profiles c WHERE c.department_code = dp.department_code
                ORDER BY (c.division_code = '00') DESC, c.division_code LIMIT 1) AS department_name
         FROM public_health_participants p
         LEFT JOIN department_profiles dp ON dp.id = p.department_profile_id`
    ),
    pool.query(
      `SELECT participant_id, level, (effective_from AT TIME ZONE 'Pacific/Nauru')::date AS since,
              (effective_to AT TIME ZONE 'Pacific/Nauru')::date AS until
         FROM public_health_participant_levels ORDER BY participant_id, effective_from`
    ),
    pool.query(OBJECTIVES_SQL),
    pool.query(`SELECT ${TODAY_SQL} AS today`),
  ]);
  const spells = new Map();
  for (const { participant_id: id, ...spell } of levelRows) {
    if (!spells.has(id)) spells.set(id, []);
    spells.get(id).push(spell);
  }
  // Phases ending in the period can start well before it.
  const earliest = [from, ...levelRows.map((s) => s.since), ...people.map((p) => p.enrolled_on)].filter(Boolean).sort()[0];
  const sessions = await heldSessions(pool, earliest, today);
  const [attended, excused, rules] = await Promise.all([attendanceBy(pool, sessions.map((s) => s.id)), excusedDays(pool), loadLevelRules(pool)]);
  res.json(monitoringReport({ from, to, today, people, spells, sessions, attended, excused, rules, objectives }));
});

export default router;
