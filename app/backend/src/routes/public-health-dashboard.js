import express from 'express';
import { pool } from '../db.js';
import { PERMISSIONS } from '../config.js';
import { body, param, query, handleValidation } from '../middleware/validation.js';
import { requirePermission } from '../services/authService.js';
import { recordAudit } from '../services/auditService.js';
import { badRequest } from '../lib/serviceError.js';
import { withTransaction } from '../lib/transaction.js';

const router = express.Router();
const STAFF = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS);
const MANAGE = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE);
const rangeValidators = (field) => ['from', 'to'].map((key) => field(key).isString().bail()
  .matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/).bail().isISO8601({ strict: true })
  .withMessage('Enter a valid reporting period date.'));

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
  res.json({ from, to, totals: { ...totals, sessions: report.sessions }, departments: report.departments });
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
