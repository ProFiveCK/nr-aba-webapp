/**
 * Fit for Duty health records against a real Postgres: check-ins and their
 * measurements, BMI, goals, "ready to move up", the level change that closes
 * goals, the measures catalogue, and what the specialist may and may not see.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('fit for duty health records', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let officer;
  let specialist;
  let today;
  let daysAgo;

  const as = (account) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: account.token, body });
  let officerCall;
  let specialistCall;

  async function reset() {
    await pool.query('DELETE FROM public_health_pay_periods');
    await pool.query('DELETE FROM public_health_participants');
    await pool.query("DELETE FROM public_health_kpis WHERE code LIKE 'test_%'");
    await pool.query("UPDATE public_health_kpis SET active = TRUE WHERE code IN ('weight','height','bmi','waist')");
    await pool.query('UPDATE public_health_tiers SET monthly_amount = 0');
    await pool.query("DELETE FROM batch_reviews WHERE batch_id IN (SELECT batch_id FROM batch_archives WHERE workflow_type = 'public_health')");
    await pool.query("DELETE FROM batch_archives WHERE workflow_type = 'public_health'");
  }

  async function addParticipant(fields = {}) {
    const res = await officerCall('POST', '/participants', {
      full_name: 'Test Participant', bank_bsb: '064-000', bank_account: '12345678', ...fields,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  }

  const checkIn = (id, assessed_on, values, extra = {}) => officerCall('POST', `/participants/${id}/assessments`, { assessed_on, values, ...extra });
  const summaryOf = async (id, call = officerCall) => (await call('GET', '/participants')).json.find((p) => p.id === id);

  before(async () => {
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    officer = await createAccount(pool, 'ffd-officer@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_manage'] });
    specialist = await createAccount(pool, 'ffd-specialist@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_assess'] });
    officerCall = as(officer);
    specialistCall = as(specialist);
    today = (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date::text AS d")).rows[0].d;
    daysAgo = async (n) => (await pool.query(`SELECT ((NOW() AT TIME ZONE 'Pacific/Nauru')::date - $1::int)::text AS d`, [n])).rows[0].d;
  });
  after(async () => {
    await reset();
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('a check-in records its measurements and works out BMI', async () => {
    const p = await addParticipant();
    const res = await checkIn(p.id, today, { weight: 100, height: 180, waist: 104 }, { assessor: 'Dr Specialist', next_due_on: today });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const [visit] = res.json.assessments;
    assert.deepEqual(visit.values, { weight: 100, height: 180, waist: 104, bmi: 30.9 });
    assert.equal(visit.assessor, 'Dr Specialist');
    assert.equal(res.json.latest.bmi.value, 30.9);
    assert.equal(res.json.check_in_status, 'ok');
    assert.ok(await lastAudit(pool, 'public_health.assessment.recorded', p.id));
  });

  test('BMI uses the last recorded height when height is not measured', async () => {
    const p = await addParticipant();
    await checkIn(p.id, await daysAgo(30), { weight: 100, height: 180 });
    const res = await checkIn(p.id, today, { weight: 90 });
    assert.equal(res.json.assessments[0].values.bmi, 27.8);
  });

  test('correcting a height recalculates BMI on later check-ins that borrowed it', async () => {
    const p = await addParticipant();
    const first = (await checkIn(p.id, await daysAgo(30), { weight: 100, height: 180 })).json.assessments[0];
    await checkIn(p.id, today, { weight: 90 });
    const res = await officerCall('PUT', `/assessments/${first.id}`, { values: { height: 170 } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const byDate = Object.fromEntries(res.json.assessments.map((a) => [a.assessed_on, a.values.bmi]));
    assert.deepEqual(byDate, { [first.assessed_on]: 34.6, [today]: 31.1 });
  });

  test('implausible values, future dates and empty check-ins are refused and save nothing', async () => {
    const p = await addParticipant();
    const typo = await checkIn(p.id, today, { weight: 850 });
    assert.equal(typo.status, 400);
    assert.match(typo.json.message, /Weight of 850.0 kg is outside the accepted range/);
    const future = await checkIn(p.id, '2999-01-01', { weight: 80 });
    assert.equal(future.status, 400);
    const empty = await checkIn(p.id, today, {});
    assert.equal(empty.status, 400);
    const unknown = await checkIn(p.id, today, { not_a_measure: 1 });
    assert.equal(unknown.status, 400);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM public_health_assessments')).rows[0].n, 0);
  });

  test('a check-in past its next due date shows as overdue', async () => {
    const p = await addParticipant();
    assert.equal((await summaryOf(p.id)).check_in_status, 'none');
    await checkIn(p.id, await daysAgo(30), { weight: 90 }, { next_due_on: await daysAgo(2) });
    assert.equal((await summaryOf(p.id)).check_in_status, 'overdue');
  });

  test('deleting a check-in removes it and is audited', async () => {
    const p = await addParticipant();
    const visit = (await checkIn(p.id, today, { weight: 90 })).json.assessments[0];
    const res = await officerCall('DELETE', `/assessments/${visit.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.assessments.length, 0);
    const audit = await lastAudit(pool, 'public_health.assessment.deleted', p.id);
    assert.equal(audit.before.values.weight, 90);
  });

  test('meeting every goal makes a participant ready, and moving up closes the goals', async () => {
    const p = await addParticipant();
    await checkIn(p.id, await daysAgo(14), { weight: 100, waist: 104 });

    const goal = await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'waist', target_level: 'LV2', target_value: 95 });
    assert.equal(goal.status, 201, JSON.stringify(goal.json));
    const set = goal.json.goals[0];
    assert.deepEqual([set.comparator, set.baseline_value, set.target_value, set.met, set.progress], ['at_most', 104, 95, false, 0]);
    await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'weight', target_level: 'LV2', target_value: 92 });

    // Waist met, weight not yet: not ready.
    await checkIn(p.id, today, { weight: 96, waist: 94 });
    let summary = await summaryOf(p.id);
    assert.deepEqual([summary.goals_open, summary.goals_met, summary.ready_level], [2, 1, null]);
    const weightGoal = summary.goals.find((g) => g.kpi_code === 'weight');
    assert.equal(weightGoal.progress, 0.5);

    // Both met: ready for LV2.
    const later = (await pool.query('SELECT id FROM public_health_assessments WHERE participant_id = $1 AND assessed_on = $2', [p.id, today])).rows[0];
    await officerCall('PUT', `/assessments/${later.id}`, { values: { weight: 91.5 } });
    summary = await summaryOf(p.id);
    assert.equal(summary.ready_level, 'LV2');

    const moved = await officerCall('PATCH', `/participants/${p.id}/level`, { level: 'LV2', reason: 'Met all LV2 goals' });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.current_level, 'LV2');
    assert.equal(moved.json.ready_level, null);
    assert.deepEqual(moved.json.all_goals.map((g) => g.status).sort(), ['achieved', 'achieved']);
    assert.equal(moved.json.level_history[0].notes, 'Met all LV2 goals');
  });

  test('a manual move up withdraws the goals that were not met', async () => {
    const p = await addParticipant();
    await checkIn(p.id, await daysAgo(14), { waist: 104 });
    await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'waist', target_level: 'LV2', target_value: 95 });
    const moved = await officerCall('PATCH', `/participants/${p.id}/level`, { level: 'LV3', reason: 'Specialist decision' });
    assert.deepEqual(moved.json.all_goals.map((g) => g.status), ['withdrawn']);
  });

  test('goals that would already be met, or lead nowhere, are refused', async () => {
    const p = await addParticipant();
    await checkIn(p.id, today, { waist: 90, height: 170 });
    const met = await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'waist', target_level: 'LV2', target_value: 95 });
    assert.equal(met.status, 400);
    assert.match(met.json.message, /already meets this target/);
    const sameLevel = await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'waist', target_level: 'LV1', target_value: 80 });
    assert.equal(sameLevel.status, 400);
    assert.match(sameLevel.json.message, /already at LV1/);
    const noDirection = await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'height', target_level: 'LV2', target_value: 180 });
    assert.equal(noDirection.status, 400);
  });

  test('a goal can be withdrawn, and a closed goal cannot be changed', async () => {
    const p = await addParticipant();
    await checkIn(p.id, today, { waist: 104 });
    const goal = (await officerCall('POST', `/participants/${p.id}/goals`, { kpi_code: 'waist', target_level: 'LV2', target_value: 95 })).json.goals[0];
    const withdrawn = await specialistCall('PATCH', `/goals/${goal.id}`, { status: 'withdrawn' });
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.json.goals_open, 0);
    assert.equal(withdrawn.json.all_goals[0].status, 'withdrawn');
    assert.equal((await specialistCall('PATCH', `/goals/${goal.id}`, { target_value: 90 })).status, 400);
  });

  test('the specialist records health data but never sees bank details, levels or pay', async () => {
    const p = await addParticipant();
    const seen = await summaryOf(p.id, specialistCall);
    assert.equal(seen.full_name, 'Test Participant');
    assert.equal(seen.bank_ready, true);
    for (const key of ['bank_account', 'bank_bsb', 'bank_account_name', 'bank_account_enc']) assert.equal(key in seen, false, key);
    const record = await specialistCall('GET', `/participants/${p.id}`);
    assert.equal('bank_account' in record.json, false);

    assert.equal((await specialistCall('POST', `/participants/${p.id}/assessments`, { assessed_on: today, values: { weight: 80 } })).status, 201);
    assert.equal((await specialistCall('GET', '/kpis')).status, 200);

    assert.equal((await specialistCall('PATCH', `/participants/${p.id}`, { full_name: 'Changed' })).status, 403);
    assert.equal((await specialistCall('PATCH', `/participants/${p.id}/level`, { level: 'LV2', reason: 'x' })).status, 403);
    assert.equal((await specialistCall('GET', '/pay-periods')).status, 403);
    assert.equal((await specialistCall('POST', '/kpis', { code: 'test_x', label: 'X' })).status, 403);
    assert.equal((await specialistCall('PUT', '/tiers/LV1', { monthly_amount: 1 })).status, 403);
  });

  test('participant details: new fields, external reference and reactivation are saved', async () => {
    const p = await addParticipant({ date_of_birth: '1985-03-04', sex: 'female', phone: '555 1234', consent_on: today, bank_bsb: '064000' });
    assert.equal(p.bank_bsb, '064-000', 'a BSB typed without the dash is stored with it');
    assert.equal(p.sex, 'female');
    assert.equal(p.enrolled_on, today, 'enrolment defaults to today');

    const edited = await officerCall('PATCH', `/participants/${p.id}`, { external_ref: 'FFD-001', workplace: 'Treasury', phone: '' });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.external_ref, 'FFD-001');
    assert.equal(edited.json.workplace, 'Treasury');
    assert.equal(edited.json.phone, null, 'a cleared field is stored as empty');

    const other = await addParticipant({ full_name: 'Other' });
    const clash = await officerCall('PATCH', `/participants/${other.id}`, { external_ref: 'FFD-001' });
    assert.equal(clash.status, 409);

    assert.equal((await officerCall('PATCH', `/participants/${p.id}`, { status: 'removed' })).status, 422);
    assert.equal((await officerCall('DELETE', `/participants/${p.id}`)).status, 204);
    const back = await officerCall('PATCH', `/participants/${p.id}`, { status: 'active' });
    assert.equal(back.json.status, 'active');
  });

  test('missing bank details are flagged before a pay run, not by the ABA file', async () => {
    const p = await addParticipant({ bank_account: '' });
    assert.equal((await summaryOf(p.id)).bank_ready, false);
    const period = (await officerCall('POST', '/pay-periods', { paid_date: today })).json;
    const detail = await officerCall('GET', `/pay-periods/${period.id}`);
    assert.equal(detail.json.entries[0].bank_ready, false);
  });

  test('deleting the login of whoever recorded the data keeps the records', async () => {
    const temp = await createAccount(pool, 'ffd-temp@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_manage'] });
    const call = as(temp);
    const p = (await call('POST', '/participants', { full_name: 'Kept Record' })).json;
    await call('POST', `/participants/${p.id}/assessments`, { assessed_on: await daysAgo(7), values: { waist: 104 } });
    await call('POST', `/participants/${p.id}/goals`, { kpi_code: 'waist', target_level: 'LV2', target_value: 95 });
    await call('PATCH', `/participants/${p.id}/level`, { level: 'LV0', reason: 'test' });
    await call('POST', '/pay-periods', { paid_date: today });

    await pool.query('DELETE FROM reviewers WHERE id = $1', [temp.reviewer.id]);
    const record = (await officerCall('GET', `/participants/${p.id}`)).json;
    assert.equal(record.assessments.length, 1);
    assert.equal(record.all_goals.length, 1);
    assert.equal(record.level_history.length, 2);
  });

  test('a draft pay run is brought up to date, keeping unticked people out', async () => {
    const a = await addParticipant({ full_name: 'Paid A' });
    const b = await addParticipant({ full_name: 'Unticked B' });
    const period = (await officerCall('POST', '/pay-periods', { paid_date: today })).json;
    await officerCall('PUT', `/pay-periods/${period.id}/entries`, { entries: [{ participant_id: b.id, active: false }] });

    // After the draft: amounts are set, a level changes and someone joins.
    await pool.query("UPDATE public_health_tiers SET monthly_amount = CASE code WHEN 'LV1' THEN 100 WHEN 'LV2' THEN 150 ELSE monthly_amount END");
    await officerCall('PATCH', `/participants/${a.id}/level`, { level: 'LV2', reason: 'test' });
    await addParticipant({ full_name: 'Joined C' });

    assert.equal((await specialistCall('POST', `/pay-periods/${period.id}/refresh`)).status, 403);
    const res = await officerCall('POST', `/pay-periods/${period.id}/refresh`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json, { paid: 2, total: 250 });
    const entries = (await officerCall('GET', `/pay-periods/${period.id}`)).json.entries;
    assert.deepEqual(
      Object.fromEntries(entries.map((e) => [e.full_name, [e.level, e.active, Number(e.amount)]])),
      { 'Joined C': ['LV1', true, 100], 'Paid A': ['LV2', true, 150], 'Unticked B': ['LV1', false, 100] }
    );
    assert.ok(await lastAudit(pool, 'public_health.period.refreshed', period.id));

    await officerCall('PATCH', `/pay-periods/${period.id}/status`, { status: 'submitted' });
    assert.equal((await officerCall('POST', `/pay-periods/${period.id}/refresh`)).status, 400);
  });

  test('a pay run shows its ABA review, and reopens only once the ABA is rejected', async () => {
    await addParticipant();
    const period = (await officerCall('POST', '/pay-periods', { paid_date: today })).json;
    const run = async () => (await officerCall('GET', '/pay-periods')).json.find((r) => r.id === period.id);
    const reopen = () => officerCall('PATCH', `/pay-periods/${period.id}/status`, { status: 'draft' });

    // Generate ABA files a batch that names the pay run, then submits the run.
    const batchId = randomUUID();
    await pool.query(
      `INSERT INTO batch_archives (batch_id, root_batch_id, code, file_name, file_path, checksum, transactions, workflow_type, stage, stage_updated_at)
       VALUES ($1, $1, $2, 'ph.aba', 'db://test', 'x', $3, 'public_health', 'submitted', NOW())`,
      [batchId, `PHTEST${Date.now()}`, { period_id: period.id }]
    );
    assert.equal((await officerCall('PATCH', `/pay-periods/${period.id}/status`, { status: 'submitted' })).status, 200);
    assert.equal((await officerCall('PATCH', `/pay-periods/${period.id}/status`, { status: 'submitted' })).status, 400, 'submitted once only');
    assert.equal((await run()).review_stage, 'submitted');
    assert.equal((await reopen()).status, 400, 'not while awaiting review');

    const review = async (stage, comments) => {
      await pool.query('UPDATE batch_archives SET stage = $1, stage_updated_at = NOW() WHERE batch_id = $2', [stage, batchId]);
      await pool.query("INSERT INTO batch_reviews (batch_id, reviewer, status, comments, stage) VALUES ($1, 'Treasury', $2, $3, $2)", [batchId, stage, comments]);
    };
    await review('approved', 'OK to pay');
    assert.equal((await run()).review_stage, 'approved');
    assert.equal((await reopen()).status, 400, 'not once approved');

    await review('rejected', 'Wrong paid date');
    const rejected = await run();
    assert.deepEqual([rejected.status, rejected.review_stage, rejected.review_comments], ['submitted', 'rejected', 'Wrong paid date']);
    const reopened = await reopen();
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.status, 'draft');
    assert.ok(await lastAudit(pool, 'public_health.period.reopened', period.id));
  });

  test('the officer sets the programme department code; the specialist cannot', async () => {
    try {
      assert.equal((await officerCall('GET', '/settings')).json.department_code, null);
      assert.equal((await officerCall('PUT', '/settings', { department_code: '7' })).status, 422);
      const saved = await officerCall('PUT', '/settings', { department_code: '42' });
      assert.equal(saved.status, 200);
      assert.equal(saved.json.department_code, '42');
      assert.equal((await specialistCall('PUT', '/settings', { department_code: '11' })).status, 403);
      assert.ok(await lastAudit(pool, 'public_health.settings.updated', 'programme'));
      assert.equal((await officerCall('PUT', '/settings', { department_code: '' })).json.department_code, null, 'clearing it');
    } finally {
      await pool.query('UPDATE public_health_settings SET department_code = NULL WHERE id = TRUE');
    }
  });

  test('the officer adds, edits and retires measures', async () => {
    const created = await officerCall('POST', '/kpis', { code: 'test_grip', label: 'Grip strength', unit: 'kg', direction: 'higher', decimals: 0, min_value: 0, max_value: 100 });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal((await officerCall('POST', '/kpis', { code: 'test_grip', label: 'Again' })).status, 409);
    const badRange = await officerCall('PUT', `/kpis/${created.json.id}`, { healthy_min: 50, healthy_max: 10 });
    assert.equal(badRange.status, 400);
    const retired = await officerCall('PUT', `/kpis/${created.json.id}`, { active: false, label: 'Grip strength (dominant hand)' });
    assert.deepEqual([retired.json.active, retired.json.label], [false, 'Grip strength (dominant hand)']);

    const p = await addParticipant();
    const res = await checkIn(p.id, today, { test_grip: 30 });
    assert.equal(res.status, 201);
    assert.equal(res.json.latest.test_grip.value, 30);
  });
});
