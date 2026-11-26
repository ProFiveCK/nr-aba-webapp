/**
 * Reading Fit for Duty participants with their health picture: level and
 * allowance, check-ins, latest and first results per measure, goals and
 * whether they are ready to move up.
 *
 * The participant list and the single profile share this one loader, so the
 * two can never disagree about who is ready, overdue or missing bank details.
 */
import { pool } from '../db.js';
import { PERMISSIONS } from '../config.js';
import { decryptSecret } from './encryption.js';
import { bankDetailsComplete, calculateBmi, goalProgress, levelRank, readyLevel } from '../lib/fitForDutyRules.js';

const TODAY_SQL = "(NOW() AT TIME ZONE 'Pacific/Nauru')::date";

/** Officers see bank details and act on levels and pay; the specialist does not. */
export const canManage = (user) => user?.permissions?.[PERMISSIONS.PUBLIC_HEALTH_MANAGE] === true;

const num = (value) => (value === null || value === undefined ? null : Number(value));

/** The programme-wide settings: one row, read by the pay runs and the ABA upload. */
export async function loadProgrammeSettings(db = pool) {
  const { rows: [row] } = await db.query('SELECT department_code, updated_at FROM public_health_settings WHERE id = TRUE');
  return { department_code: row?.department_code ?? null, updated_at: row?.updated_at ?? null };
}

export function kpiPayload(row) {
  return {
    ...row,
    healthy_min: num(row.healthy_min),
    healthy_max: num(row.healthy_max),
    min_value: num(row.min_value),
    max_value: num(row.max_value),
  };
}

export async function loadKpis(db = pool) {
  const { rows } = await db.query('SELECT * FROM public_health_kpis ORDER BY sort_order, label');
  return rows.map(kpiPayload);
}

/** `{ participant_id: { code: { value, assessed_on } } }`, newest or oldest per measure. */
async function valuesByParticipant(db, participantId, newest) {
  const order = newest ? 'DESC' : 'ASC';
  const { rows } = await db.query(
    `SELECT DISTINCT ON (a.participant_id, v.kpi_id) a.participant_id, k.code, v.value, a.assessed_on
       FROM public_health_assessment_values v
       JOIN public_health_assessments a ON a.id = v.assessment_id
       JOIN public_health_kpis k ON k.id = v.kpi_id
      WHERE ($1::uuid IS NULL OR a.participant_id = $1)
      ORDER BY a.participant_id, v.kpi_id, a.assessed_on ${order}, a.created_at ${order}`,
    [participantId]
  );
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.participant_id)) map.set(row.participant_id, {});
    map.get(row.participant_id)[row.code] = { value: Number(row.value), assessed_on: row.assessed_on };
  }
  return map;
}

function goalPayload(goal, latest) {
  return {
    ...goal,
    target_value: num(goal.target_value),
    baseline_value: num(goal.baseline_value),
    ...goalProgress(goal, latest?.[goal.kpi_code]),
  };
}

/**
 * Every participant (or one, with `participantId`) with their health summary.
 * Bank details are left out unless `user` may manage the programme.
 */
export async function loadParticipantSummaries(db = pool, { participantId = null, user = null } = {}) {
  const { rows } = await db.query(
    `SELECT p.*,
            COALESCE(l.level, 'LV1') AS current_level,
            (l.effective_from AT TIME ZONE 'Pacific/Nauru')::date AS level_since,
            COALESCE(t.monthly_amount, 0) AS allowance,
            a.assessed_on AS last_assessed_on,
            a.next_due_on,
            COALESCE(ac.n, 0) AS assessment_count,
            ${TODAY_SQL} AS today
       FROM public_health_participants p
       LEFT JOIN LATERAL (
         SELECT level, effective_from
           FROM public_health_participant_levels
          WHERE participant_id = p.id AND effective_to IS NULL
          ORDER BY effective_from DESC
          LIMIT 1
       ) l ON TRUE
       LEFT JOIN public_health_tiers t ON t.code = COALESCE(l.level, 'LV1')
       LEFT JOIN LATERAL (
         SELECT assessed_on, next_due_on
           FROM public_health_assessments
          WHERE participant_id = p.id
          ORDER BY assessed_on DESC, created_at DESC
          LIMIT 1
       ) a ON TRUE
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS n FROM public_health_assessments WHERE participant_id = p.id
       ) ac ON TRUE
      WHERE ($1::uuid IS NULL OR p.id = $1)
      ORDER BY p.full_name`,
    [participantId]
  );
  if (!rows.length) return [];

  const [latestBy, firstBy, goalRows] = await Promise.all([
    valuesByParticipant(db, participantId, true),
    valuesByParticipant(db, participantId, false),
    db.query(
      `SELECT g.*, k.code AS kpi_code
         FROM public_health_goals g
         JOIN public_health_kpis k ON k.id = g.kpi_id
        WHERE g.status = 'open' AND ($1::uuid IS NULL OR g.participant_id = $1)
        ORDER BY g.target_level, g.set_on, g.created_at`,
      [participantId]
    ),
  ]);
  const goalsBy = new Map();
  for (const goal of goalRows.rows) {
    if (!goalsBy.has(goal.participant_id)) goalsBy.set(goal.participant_id, []);
    goalsBy.get(goal.participant_id).push(goal);
  }

  const manager = canManage(user);
  return rows.map((row) => {
    const { bank_account_enc, today, ...rest } = row;
    const bankAccount = decryptSecret(bank_account_enc);
    const latest = latestBy.get(row.id) || {};
    const goals = (goalsBy.get(row.id) || []).map((goal) => goalPayload(goal, latest));
    const summary = {
      ...rest,
      allowance: Number(row.allowance),
      assessment_count: Number(row.assessment_count),
      bank_ready: bankDetailsComplete(row.bank_bsb, bankAccount),
      check_in_status: !row.last_assessed_on ? 'none' : row.next_due_on && row.next_due_on < today ? 'overdue' : 'ok',
      latest,
      baseline: firstBy.get(row.id) || {},
      goals,
      goals_open: goals.length,
      goals_met: goals.filter((goal) => goal.met).length,
      ready_level: readyLevel(row.current_level, goals),
    };
    if (manager) summary.bank_account = bankAccount;
    else {
      delete summary.bank_bsb;
      delete summary.bank_account_name;
    }
    return summary;
  });
}

/** One participant's full record: the summary plus every check-in, goal and level change. */
export async function loadParticipantRecord(db = pool, participantId, user = null) {
  const [summary] = await loadParticipantSummaries(db, { participantId, user });
  if (!summary) return null;
  const [levels, assessments, values, goals] = await Promise.all([
    db.query(
      // Calendar days in Nauru: the UTC date of a morning change is the day before.
      `SELECT l.id, l.level, l.reason, l.notes, r.display_name AS changed_by,
              (l.effective_from AT TIME ZONE 'Pacific/Nauru')::date AS effective_from,
              (l.effective_to AT TIME ZONE 'Pacific/Nauru')::date AS effective_to
         FROM public_health_participant_levels l
         LEFT JOIN reviewers r ON r.id = l.created_by
        WHERE l.participant_id = $1
        ORDER BY l.effective_from DESC, l.created_at DESC`,
      [participantId]
    ),
    db.query(
      `SELECT a.*, r.display_name AS recorded_by
         FROM public_health_assessments a
         LEFT JOIN reviewers r ON r.id = a.created_by
        WHERE a.participant_id = $1
        ORDER BY a.assessed_on DESC, a.created_at DESC`,
      [participantId]
    ),
    db.query(
      `SELECT v.assessment_id, k.code, v.value
         FROM public_health_assessment_values v
         JOIN public_health_assessments a ON a.id = v.assessment_id
         JOIN public_health_kpis k ON k.id = v.kpi_id
        WHERE a.participant_id = $1`,
      [participantId]
    ),
    db.query(
      `SELECT g.*, k.code AS kpi_code
         FROM public_health_goals g
         JOIN public_health_kpis k ON k.id = g.kpi_id
        WHERE g.participant_id = $1
        ORDER BY (g.status = 'open') DESC, g.target_level, g.set_on DESC, g.created_at DESC`,
      [participantId]
    ),
  ]);
  const valuesBy = new Map();
  for (const row of values.rows) {
    if (!valuesBy.has(row.assessment_id)) valuesBy.set(row.assessment_id, {});
    valuesBy.get(row.assessment_id)[row.code] = Number(row.value);
  }
  return {
    ...summary,
    level_history: levels.rows,
    assessments: assessments.rows.map((a) => ({ ...a, values: valuesBy.get(a.id) || {} })),
    all_goals: goals.rows.map((goal) => goalPayload(goal, summary.latest)),
  };
}

/** The most recent value of one measure for a participant, on or before a date if given. */
export async function latestValue(db, participantId, kpiCode, { onOrBefore = null, excludeAssessmentId = null } = {}) {
  const { rows } = await db.query(
    `SELECT v.value, a.assessed_on
       FROM public_health_assessment_values v
       JOIN public_health_assessments a ON a.id = v.assessment_id
       JOIN public_health_kpis k ON k.id = v.kpi_id
      WHERE a.participant_id = $1 AND k.code = $2
        AND ($3::date IS NULL OR a.assessed_on <= $3)
        AND ($4::uuid IS NULL OR a.id <> $4)
      ORDER BY a.assessed_on DESC, a.created_at DESC
      LIMIT 1`,
    [participantId, kpiCode, onOrBefore, excludeAssessmentId]
  );
  return rows[0] ? { value: Number(rows[0].value), assessed_on: rows[0].assessed_on } : null;
}

/**
 * Writes BMI for a check-in from its weight and height. Height is taken from
 * the participant's last recorded height when it was not measured that day.
 * A check-in without a weight, or a participant with no height on record,
 * has no BMI.
 */
export async function refreshCalculatedValues(db, assessmentId) {
  const { rows: [bmi] } = await db.query("SELECT id FROM public_health_kpis WHERE calculation = 'bmi'");
  if (!bmi) return;
  const { rows: [assessment] } = await db.query('SELECT * FROM public_health_assessments WHERE id = $1', [assessmentId]);
  const own = async (code) => {
    const { rows } = await db.query(
      `SELECT v.value FROM public_health_assessment_values v JOIN public_health_kpis k ON k.id = v.kpi_id
        WHERE v.assessment_id = $1 AND k.code = $2`,
      [assessmentId, code]
    );
    return rows[0] ? Number(rows[0].value) : null;
  };
  const weight = await own('weight');
  const height = (await own('height'))
    ?? (await latestValue(db, assessment.participant_id, 'height', { onOrBefore: assessment.assessed_on, excludeAssessmentId: assessmentId }))?.value
    ?? null;
  const value = calculateBmi(weight, height);
  if (value === null) {
    await db.query('DELETE FROM public_health_assessment_values WHERE assessment_id = $1 AND kpi_id = $2', [assessmentId, bmi.id]);
  } else {
    await db.query(
      `INSERT INTO public_health_assessment_values (assessment_id, kpi_id, value) VALUES ($1, $2, $3)
       ON CONFLICT (assessment_id, kpi_id) DO UPDATE SET value = EXCLUDED.value`,
      [assessmentId, bmi.id, value]
    );
  }
}

/**
 * Closes the open goals toward any level up to `level`, once the participant
 * holds it: goals met at the latest check-in are achieved, the rest withdrawn
 * (the level was given without them). Returns how many of each.
 */
export async function closeGoalsReachedBy(db, participantId, level) {
  const latest = (await valuesByParticipant(db, participantId, true)).get(participantId) || {};
  const { rows: goals } = await db.query(
    `SELECT g.*, k.code AS kpi_code FROM public_health_goals g JOIN public_health_kpis k ON k.id = g.kpi_id
      WHERE g.participant_id = $1 AND g.status = 'open' FOR UPDATE OF g`,
    [participantId]
  );
  const closed = { achieved: 0, withdrawn: 0 };
  for (const goal of goals) {
    if (levelRank(goal.target_level) > levelRank(level)) continue;
    const status = goalProgress(goal, latest[goal.kpi_code]).met ? 'achieved' : 'withdrawn';
    await db.query(
      `UPDATE public_health_goals SET status = $1, closed_on = ${TODAY_SQL}, updated_at = NOW() WHERE id = $2`,
      [status, goal.id]
    );
    closed[status] += 1;
  }
  return closed;
}
