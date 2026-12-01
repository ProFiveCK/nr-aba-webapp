import express from 'express';
import { pool } from '../db.js';
import { PERMISSIONS } from '../config.js';
import { body, param, query, handleValidation } from '../middleware/validation.js';
import { requirePermission } from '../services/authService.js';
import { recordAudit } from '../services/auditService.js';
import { badRequest } from '../lib/serviceError.js';
import { withTransaction } from '../lib/transaction.js';
import { PUBLIC_HEALTH_TIERS } from '../lib/fitForDutyRules.js';
import { loadParticipantSummaries, loadProgrammeSettings } from '../services/publicHealthRecords.js';

const router = express.Router();
const STAFF = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS);
const MANAGE = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE);
const rangeValidators = (field) => ['from', 'to'].map((key) => field(key).isString().bail()
  .matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/).bail().isISO8601({ strict: true })
  .withMessage('Enter a valid reporting period date.'));

/**
 * Where the programme stands today, whatever the reporting period: counted
 * from the participant list's own records, so the two never disagree. Active
 * participants are the ones counted for registration, screening and level.
 * Screening counts are null until there is a checklist.
 */
async function programmeToday() {
  const [people, settings] = await Promise.all([loadParticipantSummaries(pool), loadProgrammeSettings()]);
  const active = people.filter((p) => p.status === 'active');
  const checklist = people.some((p) => p.screening.total > 0);
  const screened = active.filter((p) => p.screening.complete).length;
  const complete = active.filter((p) => !p.registration_missing.length).length;
  const activeByDepartment = new Map();
  for (const p of active) activeByDepartment.set(p.department_code ?? null, (activeByDepartment.get(p.department_code ?? null) ?? 0) + 1);
  return {
    today: {
      target: settings.participant_target,
      registered: people.length,
      active: active.length,
      inactive: people.length - active.length,
      registration_complete: complete,
      registration_incomplete: active.length - complete,
      screened: checklist ? screened : null,
      screening_pending: checklist ? active.length - screened : null,
      by_level: Object.fromEntries(PUBLIC_HEALTH_TIERS.map((level) => [level, active.filter((p) => p.current_level === level).length])),
    },
    activeByDepartment,
  };
}

/** Each month of the period: new registrations, people who attended, sessions held and check-ins. */
async function byMonth(from, to) {
  const { rows } = await pool.query(
    `WITH months AS (
       SELECT generate_series(date_trunc('month', $1::date), date_trunc('month', $2::date), interval '1 month')::date AS month
     ), registrations AS (
       SELECT date_trunc('month', enrolled_on)::date AS month, count(*)::int AS registered
         FROM public_health_participants WHERE enrolled_on BETWEEN $1::date AND $2::date GROUP BY 1
     ), marks AS (
       SELECT date_trunc('month', s.held_on)::date AS month, count(DISTINCT a.participant_id)::int AS attended,
              count(DISTINCT s.id)::int AS sessions, count(*)::int AS check_ins
         FROM public_health_sessions s JOIN public_health_attendance a ON a.session_id = s.id
        WHERE s.held_on BETWEEN $1::date AND $2::date GROUP BY 1
     )
     SELECT to_char(m.month, 'YYYY-MM') AS month, COALESCE(r.registered, 0) AS registered, COALESCE(k.attended, 0) AS attended,
            COALESCE(k.sessions, 0) AS sessions, COALESCE(k.check_ins, 0) AS check_ins
       FROM months m LEFT JOIN registrations r USING (month) LEFT JOIN marks k USING (month)
      ORDER BY m.month`,
    [from, to]
  );
  return rows;
}

router.get('/dashboard', STAFF, rangeValidators(query), async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { from, to } = req.query;
  if (from > to) throw badRequest('The reporting period end must be on or after its start.');

  // Count a participant once per department for each headline. Attendance
  // is dated by the session, including paper registers entered later.
  const { rows: [report] } = await pool.query(
    `WITH catalogue AS (
       SELECT DISTINCT ON (department_code) department_code, name
         FROM department_profiles
        ORDER BY department_code, (division_code = '00') DESC, division_code
     ), people AS (
       SELECT p.id, p.enrolled_on, d.department_code
         FROM public_health_participants p
         LEFT JOIN department_profiles d ON d.id = p.department_profile_id
     ), registrations AS (
       SELECT department_code, count(*)::int AS registered
         FROM people WHERE enrolled_on BETWEEN $1::date AND $2::date GROUP BY department_code
     ), marks AS (
       SELECT a.participant_id, a.session_id, p.department_code
         FROM public_health_sessions s
         JOIN public_health_attendance a ON a.session_id = s.id
         JOIN people p ON p.id = a.participant_id
        WHERE s.held_on BETWEEN $1::date AND $2::date
     ), attendance AS (
       SELECT department_code, count(DISTINCT participant_id)::int AS attended, count(*)::int AS check_ins
         FROM marks GROUP BY department_code
     ), targets AS (
       SELECT department_code, target FROM public_health_registration_targets
        WHERE period_start = $1::date AND period_end = $2::date
     ), department_codes AS (
       SELECT department_code FROM catalogue UNION SELECT department_code FROM registrations
       UNION SELECT department_code FROM attendance UNION SELECT department_code FROM targets
     ), departments AS (
       SELECT d.department_code, c.name AS department_name, t.target,
              COALESCE(r.registered, 0) AS registered, COALESCE(a.attended, 0) AS attended,
              COALESCE(a.check_ins, 0) AS check_ins
         FROM department_codes d LEFT JOIN catalogue c USING (department_code)
         LEFT JOIN targets t USING (department_code)
         LEFT JOIN registrations r ON r.department_code IS NOT DISTINCT FROM d.department_code
         LEFT JOIN attendance a ON a.department_code IS NOT DISTINCT FROM d.department_code
     )
     SELECT (SELECT count(DISTINCT session_id)::int FROM marks) AS sessions,
            COALESCE(jsonb_agg(departments ORDER BY department_code NULLS LAST), '[]'::jsonb) AS departments
       FROM departments`,
    [from, to]
  );
  const totals = report.departments.reduce(
    (sum, { registered, attended, check_ins }) => ({
      registered: sum.registered + registered, attended: sum.attended + attended, check_ins: sum.check_ins + check_ins,
    }),
    { registered: 0, attended: 0, check_ins: 0 }
  );
  const [{ today, activeByDepartment }, months] = await Promise.all([programmeToday(), byMonth(from, to)]);
  const departments = report.departments.map((d) => ({ ...d, active: activeByDepartment.get(d.department_code) ?? 0 }));
  if (activeByDepartment.has(null) && !departments.some((d) => d.department_code === null)) {
    departments.push({ department_code: null, department_name: null, target: null, registered: 0, attended: 0, check_ins: 0, active: activeByDepartment.get(null) });
  }
  res.json({ from, to, today, totals: { ...totals, sessions: report.sessions }, departments, months });
});

router.put(
  '/dashboard/targets/:departmentCode',
  MANAGE,
  [
    param('departmentCode').matches(/^\d{2}$/),
    ...rangeValidators(body),
    body('target').custom((value) => value === null || (Number.isInteger(value) && value >= 0 && value <= 2147483647))
      .withMessage('Enter a whole-number target of zero or more, or clear it.'),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { from, to, target } = req.body;
    const code = req.params.departmentCode;
    if (from > to) throw badRequest('The reporting period end must be on or after its start.');

    await withTransaction(pool, async (client) => {
      if (target !== null) {
        const department = await client.query('SELECT 1 FROM department_profiles WHERE department_code = $1 LIMIT 1', [code]);
        if (!department.rowCount) throw badRequest('Choose a department from the dashboard.');
      }
      const { rows } = target === null
        ? await client.query(
          'DELETE FROM public_health_registration_targets WHERE period_start = $1 AND period_end = $2 AND department_code = $3 RETURNING target',
          [from, to, code]
        )
        : await client.query(
          `INSERT INTO public_health_registration_targets (period_start, period_end, department_code, target)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (period_start, period_end, department_code) DO UPDATE SET target = EXCLUDED.target
             WHERE public_health_registration_targets.target IS DISTINCT FROM EXCLUDED.target
           RETURNING target`, [from, to, code, target]
        );
      if (rows.length) await recordAudit({
        client,
        actor: req.user,
        action: 'public_health.registration_target.updated',
        entityType: 'public_health_registration_target',
        entityId: code,
        metadata: { from, to },
        before: target === null ? { target: rows[0].target } : undefined,
        after: { target },
      });
    });

    res.json({ target });
  }
);

export default router;
