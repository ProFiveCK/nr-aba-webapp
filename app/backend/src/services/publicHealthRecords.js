/**
 * Reading Fit for Duty participants with where they stand: level and
 * allowance, their card, what they attended in this phase and the last two
 * weeks, whether they are verified, and whether they are ready to move up.
 *
 * The participant list, the single record and a scan's reply share this one
 * loader, so they can never disagree about who is ready, not attending or
 * missing registration details or screening.
 */
import { pool } from '../db.js';
import { PERMISSIONS } from '../config.js';
import { decryptSecret } from './encryption.js';
import { isOfficer, seesBankDetails, seesPay } from './publicHealthAccess.js';
import {
  addDays, attendedNothing, bankDetailsComplete, cardLabel, departmentLabel, entryPays, excusedOn, levelProgress, participantCode, phaseRule, readyLevel,
  registrationMissing, screeningStatus, tally, verificationMissing,
} from '../lib/fitForDutyRules.js';

export const TODAY_SQL = "(NOW() AT TIME ZONE 'Pacific/Nauru')::date";

/**
 * The latest ABA batch generated from pay run `alias`, for a LEFT JOIN
 * LATERAL. The batch records its pay run (metadata.period_id), so a review
 * result is read from the batch, never copied onto the pay run.
 */
export const latestBatchOf = (alias) => `
  SELECT ba.batch_id, ba.code, ba.stage, ba.stage_updated_at
    FROM batch_archives ba
   WHERE ba.workflow_type = 'public_health'
     AND ba.deleted_at IS NULL
     AND ba.transactions->>'period_id' = ${alias}.id::text
   ORDER BY ba.created_at DESC
   LIMIT 1`;


/** The programme-wide settings: one row, read by the pay runs, the ABA upload and the level rule. */
export async function loadProgrammeSettings(db = pool) {
  const { rows: [row] } = await db.query(
    'SELECT department_code, funding_account_reference, participant_target, updated_at FROM public_health_settings WHERE id = TRUE'
  );
  return {
    department_code: row?.department_code ?? null,
    funding_account_reference: row?.funding_account_reference ?? null,
    participant_target: row?.participant_target ?? 640,
    updated_at: row?.updated_at ?? null,
  };
}

/** Each level's phase length and attendance share, for phaseRule. */
export async function loadLevelRules(db = pool) {
  const { rows } = await db.query('SELECT code, phase_weeks, attendance_percent FROM public_health_tiers');
  return rows;
}

/** `{ participant_id: [{ starts_on, ends_on }] }`: the days each participant is excused. */
export async function excusedDays(db, participantId = null) {
  const { rows } = await db.query(
    'SELECT participant_id, starts_on, ends_on FROM public_health_absences WHERE ($1::uuid IS NULL OR participant_id = $1)',
    [participantId]
  );
  const map = new Map();
  for (const { participant_id: id, ...range } of rows) {
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(range);
  }
  return map;
}

/** The screening checklist as it stands: the items not retired, in the order they were added. */
export async function loadScreeningItems(db = pool) {
  const { rows } = await db.query(
    'SELECT id, name FROM public_health_screening_items WHERE retired_at IS NULL ORDER BY created_at, name'
  );
  return rows;
}

/** `{ participant_id: Set(item_id) }`: the items each participant has completed or does not need. */
async function checkedItems(db, participantId = null) {
  const { rows } = await db.query(
    'SELECT participant_id, item_id FROM public_health_screening_checks WHERE ($1::uuid IS NULL OR participant_id = $1)',
    [participantId]
  );
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.participant_id)) map.set(row.participant_id, new Set());
    map.get(row.participant_id).add(row.item_id);
  }
  return map;
}

/**
 * The sessions that count, from `from` to `to` (open-ended without it): ones
 * somebody attended. A session opened and left empty counts against no one.
 */
export async function heldSessions(db, from, to = null) {
  const { rows } = await db.query(
    `SELECT s.id, s.held_on, s.points, pr.name AS programme
       FROM public_health_sessions s
       JOIN public_health_programmes pr ON pr.id = s.programme_id
      WHERE s.held_on >= $1 AND ($2::date IS NULL OR s.held_on <= $2)
        AND EXISTS (SELECT 1 FROM public_health_attendance a WHERE a.session_id = s.id)
      ORDER BY s.held_on, pr.name`,
    [from, to]
  );
  return rows;
}

/** `{ participant_id: Set(session_id) }` for the given sessions: the attendance that counts. */
export async function attendanceBy(db, sessionIds, participantId = null) {
  const { rows } = await db.query(
    `SELECT participant_id, session_id FROM public_health_attendance
      WHERE session_id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR participant_id = $2)`,
    [sessionIds, participantId]
  );
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.participant_id)) map.set(row.participant_id, new Set());
    map.get(row.participant_id).add(row.session_id);
  }
  return map;
}

/**
 * Every participant (or one, with `participantId`) with where they stand.
 * Bank details are left out unless `user` may manage the programme.
 */
export async function loadParticipantSummaries(db = pool, { participantId = null, user = null } = {}) {
  const { rows } = await db.query(
    `SELECT p.*,
            COALESCE(l.level, 'LV1') AS current_level,
            COALESCE((l.effective_from AT TIME ZONE 'Pacific/Nauru')::date, p.enrolled_on) AS level_since,
            COALESCE(t.monthly_amount, 0) AS allowance,
            att.last_attended_on,
            COALESCE(att.n, 0) AS sessions_attended_total,
            dp.department_code, dp.division_code, dp.name AS department_name,
            CASE WHEN pl.participant_id IS NULL THEN NULL WHEN pl.must_change THEN 'temporary' ELSE 'active' END AS portal,
            (pl.last_login_at AT TIME ZONE 'Pacific/Nauru')::date AS portal_last_login_at,
            CASE
              WHEN p.status <> 'inactive' THEN NULL
              WHEN EXISTS (
                SELECT 1 FROM audit_log a
                 WHERE a.entity_type = 'public_health_participant' AND a.entity_id = p.id::text
                   AND (a.action = 'public_health.participant.deactivated'
                     OR (a.action = 'public_health.participant.updated' AND a.after->>'status' = 'inactive'))
              ) THEN 'deactivated'
              WHEN EXISTS (
                SELECT 1 FROM audit_log a
                 WHERE a.actor_id = p.created_by AND a.created_at = p.created_at
                   AND a.action = 'public_health.participants.imported' AND a.metadata->>'source' = 'excel'
                   AND a.metadata->>'inactive' <> '0'
              ) THEN 'older_excel_import'
              ELSE 'not_recorded'
            END AS inactive_reason,
            ${TODAY_SQL} AS today
       FROM public_health_participants p
       LEFT JOIN department_profiles dp ON dp.id = p.department_profile_id
       LEFT JOIN public_health_portal_logins pl ON pl.participant_id = p.id
       LEFT JOIN LATERAL (
         SELECT level, effective_from
           FROM public_health_participant_levels
          WHERE participant_id = p.id AND effective_to IS NULL
          ORDER BY effective_from DESC
          LIMIT 1
       ) l ON TRUE
       LEFT JOIN public_health_tiers t ON t.code = COALESCE(l.level, 'LV1')
       LEFT JOIN LATERAL (
         SELECT max(s.held_on) AS last_attended_on, count(*)::int AS n
           FROM public_health_attendance a
           JOIN public_health_sessions s ON s.id = a.session_id
          WHERE a.participant_id = p.id
       ) att ON TRUE
      WHERE ($1::uuid IS NULL OR p.id = $1)
      ORDER BY p.full_name`,
    [participantId]
  );
  if (!rows.length) return [];

  const today = rows[0].today;
  const fortnight = addDays(today, -13);
  const earliest = rows.reduce((min, row) => [row.level_since, row.enrolled_on].reduce((m, d) => (d && d < m ? d : m), min), fortnight);
  const sessions = await heldSessions(db, earliest, today);
  const [attended, levelRules, excused, screeningItems, checked] = await Promise.all([
    attendanceBy(db, sessions.map((s) => s.id), participantId),
    loadLevelRules(db),
    excusedDays(db, participantId),
    loadScreeningItems(db),
    checkedItems(db, participantId),
  ]);
  const withBank = seesBankDetails(user);
  const withPay = seesPay(user);

  return rows.map((row) => {
    const { bank_account_enc, today: _today, card_code, payment_held_by: _heldBy, ...rest } = row;
    const bankAccount = decryptSecret(bank_account_enc);
    const mine = attended.get(row.id) || new Set();
    const away = excused.get(row.id) || [];
    const recent = tally(sessions, mine, fortnight, today, away);
    const missing = registrationMissing({ ...row, bank_account: bankAccount });
    const screening = screeningStatus(screeningItems, checked.get(row.id) || new Set());
    const unverified = verificationMissing(missing, screening);
    const progress = levelProgress({
      level: row.current_level,
      since: row.level_since || today,
      today,
      ...phaseRule(levelRules, row.current_level),
      sessions,
      attended: mine,
      excused: away,
    });
    const summary = {
      ...rest,
      participant_code: participantCode(row.participant_no),
      department_label: departmentLabel(row.department_code, row.division_code, row.department_name),
      card: cardLabel(card_code),
      allowance: Number(row.allowance),
      bank_ready: bankDetailsComplete(row.bank_bsb, bankAccount),
      registration_missing: missing,
      screening,
      verification_missing: unverified,
      ...progress,
      ready_level: readyLevel({ level: row.current_level, phaseReady: progress.ready_level, unverified }),
      recent,
      not_attending: attendedNothing(recent),
      // Since joining, or since their level began when that is recorded earlier.
      overall: tally(sessions, mine, [row.enrolled_on, row.level_since, today].filter(Boolean).sort()[0], today, away),
    };
    if (withBank) summary.bank_account = bankAccount;
    else {
      for (const key of ['bank_bsb', 'bank_account_name', 'email', 'portal', 'portal_last_login_at']) delete summary[key];
    }
    if (!withPay) {
      delete summary.payment_hold;
      delete summary.payment_held_on;
    }
    // Why someone left is for officers, as the reason for an absence is.
    if (!isOfficer(user)) delete summary.withdrawal_reason;
    return summary;
  });
}

/**
 * Every pay run a participant is in, newest first: what it paid them (or
 * why not), where its ABA stands, and any payment returned by the bank.
 */
async function paymentsOf(db, participantId) {
  const { rows } = await db.query(
    `SELECT pp.id AS period_id, pp.paid_date, pp.status, b.stage AS review_stage,
            e.level, e.active, e.amount, e.repayment, e.hold_reason, e.sessions_held, e.sessions_attended,
            e.returned_on, e.returned_reason, rp.paid_date AS repaid_on
       FROM public_health_period_entries e
       JOIN public_health_pay_periods pp ON pp.id = e.period_id
       LEFT JOIN public_health_pay_periods rp ON rp.id = e.repaid_in
       LEFT JOIN LATERAL (${latestBatchOf('pp')}) b ON TRUE
      WHERE e.participant_id = $1
      ORDER BY pp.paid_date DESC`,
    [participantId]
  );
  return rows.map(({ sessions_held: held, sessions_attended: attended, ...row }) => ({
    ...row,
    amount: Number(row.amount),
    repayment: Number(row.repayment),
    pays: entryPays(row),
    no_attendance: held !== null && attendedNothing({ held, attended }),
  }));
}

/**
 * One participant's full record: the summary plus every session attended,
 * the sessions missed so far this phase (not those they were excused from),
 * every level change, each item on the screening checklist with who verified
 * it, their approved absences and medical exemptions (with the reason for
 * officers only), and, for those who see pay, their payments.
 */
export async function loadParticipantRecord(db = pool, participantId, user = null) {
  const [summary] = await loadParticipantSummaries(db, { participantId, user });
  if (!summary) return null;
  const [levels, attendance, phaseSessions, screening, absences, payments] = await Promise.all([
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
      `SELECT s.id AS session_id, s.held_on, s.points, pr.id AS programme_id, pr.name AS programme,
              a.method, a.recorded_at, r.display_name AS recorded_by, a.checked_out_at
         FROM public_health_attendance a
         JOIN public_health_sessions s ON s.id = a.session_id
         JOIN public_health_programmes pr ON pr.id = s.programme_id
         LEFT JOIN reviewers r ON r.id = a.recorded_by
        WHERE a.participant_id = $1
        ORDER BY s.held_on DESC, pr.name`,
      [participantId]
    ),
    heldSessions(db, summary.phase.start),
    db.query(
      `SELECT i.id AS item_id, i.name, COALESCE(c.status, 'pending') AS status, c.completed_on,
              r.display_name AS verified_by, c.verified_at
         FROM public_health_screening_items i
         LEFT JOIN public_health_screening_checks c ON c.item_id = i.id AND c.participant_id = $1
         LEFT JOIN reviewers r ON r.id = c.verified_by
        WHERE i.retired_at IS NULL
        ORDER BY i.created_at, i.name`,
      [participantId]
    ),
    db.query(
      `SELECT x.id, x.kind, x.starts_on, x.ends_on, x.reason, r.display_name AS approved_by, x.approved_at
         FROM public_health_absences x
         LEFT JOIN reviewers r ON r.id = x.approved_by
        WHERE x.participant_id = $1
        ORDER BY x.starts_on DESC, x.approved_at DESC`,
      [participantId]
    ),
    seesPay(user) ? paymentsOf(db, participantId) : null,
  ]);
  const came = new Set(attendance.rows.map((row) => row.session_id));
  const missed = phaseSessions.filter((s) => !came.has(s.id) && !excusedOn(absences.rows, s.held_on));
  return {
    ...summary,
    level_history: levels.rows,
    attendance: attendance.rows,
    phase_missed: missed.map(({ id, held_on, programme }) => ({ session_id: id, held_on, programme })),
    screening_checks: screening.rows,
    // A medical exemption's reason is for officers: others see only the days.
    absences: isOfficer(user) ? absences.rows : absences.rows.map(({ reason: _reason, ...rest }) => rest),
    ...(payments ? { payments } : {}),
  };
}

/**
 * What a participant sees of their own record in the portal: where they
 * stand, their card, what they attended and their level history. Bank details
 * are masked, and the staff who recorded things are not named.
 */
export async function loadOwnRecord(db, participantId) {
  const record = await loadParticipantRecord(db, participantId, { permissions: { [PERMISSIONS.PUBLIC_HEALTH_MANAGE]: true } });
  if (!record || record.status !== 'active') return null;
  const account = String(record.bank_account || '').replace(/\D/g, '');
  return {
    id: record.id,
    full_name: record.full_name,
    participant_code: record.participant_code,
    department_label: record.department_label,
    village: record.village,
    phone: record.phone,
    emergency_contact: [record.emergency_contact_name, record.emergency_contact_phone].filter(Boolean).join(' · ') || record.emergency_contact,
    enrolled_on: record.enrolled_on,
    card: record.card,
    current_level: record.current_level,
    level_since: record.level_since,
    allowance: record.allowance,
    bank_bsb: record.bank_bsb,
    bank_account_masked: account ? `••••${account.slice(-3)}` : null,
    phase: record.phase,
    completed_phases: record.completed_phases,
    phase_missed: record.phase_missed,
    ready_level: record.ready_level,
    last_attended_on: record.last_attended_on,
    sessions_attended_total: record.sessions_attended_total,
    attendance: record.attendance.map(({ held_on, programme, points }) => ({ held_on, programme, points })),
    level_history: record.level_history.map(({ id, level, effective_from, effective_to }) => ({ id, level, effective_from, effective_to })),
  };
}
