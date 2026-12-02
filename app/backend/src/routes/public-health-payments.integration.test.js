/**
 * Fit for Duty payments against a real Postgres: payment holds, payments the
 * bank returned and their repayment in a later run, the changes a pay run
 * makes since the one before, each participant's payment history, and the
 * projected cost.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';
import { payDatesLeft } from '../lib/fitForDutyRules.js';

describe('Fit for Duty payments', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let tiers;
  let departmentId;
  const accounts = {};
  const as = (name) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: accounts[name].token, body });
  const call = (...args) => as('officer')(...args);
  const bank = { bank_bsb: '064-000', bank_account: '12345678', bank_account_name: 'Bank Holder' };

  async function reset() {
    await pool.query("DELETE FROM batch_archives WHERE transactions->>'fit4d_payments_test' = 'true'");
    await pool.query('DELETE FROM public_health_pay_periods');
    await pool.query('DELETE FROM public_health_sessions');
    await pool.query('DELETE FROM public_health_programmes');
    await pool.query('DELETE FROM public_health_participants');
  }

  const placeAt = (id, level) => pool.query(
    'UPDATE public_health_participant_levels SET level = $2 WHERE participant_id = $1 AND effective_to IS NULL', [id, level]);

  async function participant(name, level = 'LV1', extra = {}) {
    const made = await call('POST', '/participants', { full_name: name, ...bank, ...extra });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    if (level !== 'LV0') await placeAt(made.json.id, level);
    return made.json.id;
  }

  async function payRun(paid_date) {
    const made = await call('POST', '/pay-periods', { paid_date });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return made.json.id;
  }

  /** Submits a pay run and has Treasury approve its ABA. */
  async function approve(periodId) {
    assert.equal((await call('PATCH', `/pay-periods/${periodId}/status`, { status: 'submitted' })).status, 200);
    await pool.query(
      `INSERT INTO batch_archives (batch_id, root_batch_id, file_name, file_path, workflow_type, stage, transactions)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'fixture.aba', 'db://fixture', 'public_health', 'approved', $1)`,
      [{ period_id: periodId, fit4d_payments_test: true }]
    );
  }

  const run = async (periodId) => (await call('GET', `/pay-periods/${periodId}`)).json;
  const rowOf = async (periodId, participantId) => (await run(periodId)).entries.find((e) => e.participant_id === participantId);

  before(async () => {
    process.env.DATA_ENC_KEY = 'ab'.repeat(32);
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    const ffd = (...ticks) => ({ role: 'public_health', capabilities: ['public_health_access', ...ticks] });
    accounts.officer = await createAccount(pool, 'ffd-pay-officer@test', ffd('public_health_manage'));
    accounts.viewer = await createAccount(pool, 'ffd-pay-viewer@test', ffd('public_health_view'));
    accounts.entry = await createAccount(pool, 'ffd-pay-entry@test', ffd('public_health_assess', 'public_health_register'));
    ({ rows: tiers } = await pool.query('SELECT code, monthly_amount FROM public_health_tiers'));
    await pool.query("UPDATE public_health_tiers SET monthly_amount = CASE code WHEN 'LV1' THEN 100 WHEN 'LV2' THEN 150 WHEN 'LV3' THEN 200 ELSE 0 END");
    ({ rows: [{ id: departmentId }] } = await pool.query(
      "INSERT INTO department_profiles (department_code, division_code, name) VALUES ('97', '00', 'Pay test') ON CONFLICT (department_code, division_code) DO UPDATE SET name = EXCLUDED.name RETURNING id"
    ));
  });
  after(async () => {
    await reset();
    for (const t of tiers || []) await pool.query('UPDATE public_health_tiers SET monthly_amount = $2 WHERE code = $1', [t.code, t.monthly_amount]);
    if (departmentId) await pool.query('DELETE FROM department_profiles WHERE id = $1', [departmentId]);
    await pool.query("DELETE FROM reviewers WHERE email LIKE 'ffd-pay-%@test'");
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('a held payment is left out of pay runs, drafts included, until it is released', async () => {
    const held = await participant('Held Person');
    const other = await participant('Other Person');
    const draft = await payRun('2026-12-04');
    assert.equal((await rowOf(draft, held)).active, true);

    assert.equal((await as('viewer')('PUT', `/participants/${held}/payment-hold`, { reason: 'No' })).status, 403);
    assert.equal((await call('PUT', `/participants/${held}/payment-hold`, { reason: ' ' })).status, 422);
    const hold = await call('PUT', `/participants/${held}/payment-hold`, { reason: 'Bank details being checked' });
    assert.equal(hold.status, 200, JSON.stringify(hold.json));
    assert.equal(hold.json.payment_hold, 'Bank details being checked');
    assert.equal((await lastAudit(pool, 'public_health.payment.held', held)).after.reason, 'Bank details being checked');

    const row = await rowOf(draft, held);
    assert.deepEqual([row.active, row.hold_reason, row.pays], [false, 'Bank details being checked', 0]);
    assert.equal((await rowOf(draft, other)).active, true, 'nobody else changes');
    await call('PUT', `/pay-periods/${draft}/entries`, { entries: [{ participant_id: held, active: true }] });
    assert.equal((await rowOf(draft, held)).active, false, 'a held payment cannot be ticked');
    const next = await payRun('2026-12-18');
    assert.equal((await rowOf(next, held)).hold_reason, 'Bank details being checked');

    assert.equal((await as('viewer')('GET', `/participants/${held}`)).json.payment_hold, 'Bank details being checked');
    const entryView = (await as('entry')('GET', `/participants/${held}`)).json;
    assert.equal('payment_hold' in entryView, false);
    assert.equal('payments' in entryView, false);

    const released = await call('DELETE', `/participants/${held}/payment-hold`);
    assert.equal(released.json.payment_hold, null);
    for (const period of [draft, next]) {
      const back = await rowOf(period, held);
      assert.deepEqual([back.active, back.hold_reason, back.pays], [true, null, 100]);
    }

    const later = await participant('Later Person');
    await call('PUT', `/participants/${later}/payment-hold`, { reason: 'Checking' });
    await call('DELETE', `/participants/${later}/payment-hold`);
    assert.equal(await rowOf(draft, later), undefined, 'a draft they are not in stays as it is');
  });

  test('a returned payment is repaid in the next draft and shows in the payment history', async () => {
    const id = await participant('Returned Person');
    const first = await payRun('2026-11-20');
    assert.equal((await call('PUT', `/pay-periods/${first}/returned/${id}`, { reason: 'Account closed' })).status, 409, 'not until approved');
    await approve(first);
    assert.equal((await as('viewer')('PUT', `/pay-periods/${first}/returned/${id}`, { reason: 'No' })).status, 403);
    const returned = await call('PUT', `/pay-periods/${first}/returned/${id}`, { reason: 'Account closed' });
    assert.equal(returned.status, 200, JSON.stringify(returned.json));
    assert.equal((await call('PUT', `/pay-periods/${first}/returned/${id}`, { reason: 'Again' })).status, 409);
    assert.equal((await lastAudit(pool, 'public_health.payment.returned', id)).after.amount, 100);

    const second = await payRun('2026-12-04');
    const row = await rowOf(second, id);
    assert.deepEqual([row.active, row.amount, row.repayment, row.pays], [true, '100.00', 100, 200]);
    assert.equal((await rowOf(first, id)).repaid_on, '2026-12-04');

    const [latest, earlier] = (await call('GET', `/participants/${id}`)).json.payments;
    assert.deepEqual([latest.paid_date, latest.pays, latest.status], ['2026-12-04', 200, 'draft']);
    assert.deepEqual([earlier.paid_date, earlier.review_stage, earlier.returned_reason, earlier.repaid_on], ['2026-11-20', 'approved', 'Account closed', '2026-12-04']);
    assert.equal((await as('viewer')('GET', `/participants/${id}`)).json.payments.length, 2);

    // A mistake is undone while the repayment is still in a draft, and the draft follows.
    assert.equal((await call('DELETE', `/pay-periods/${first}/returned/${id}`)).status, 200);
    assert.equal((await rowOf(second, id)).repayment, 0);
    await call('PUT', `/pay-periods/${first}/returned/${id}`, { reason: 'Account closed' });
    assert.equal((await rowOf(second, id)).repayment, 100);

    // A hold keeps the repayment back too.
    await call('PUT', `/participants/${id}/payment-hold`, { reason: 'Checking' });
    assert.equal((await rowOf(second, id)).pays, 0);
    await call('DELETE', `/participants/${id}/payment-hold`);
    assert.equal((await rowOf(second, id)).pays, 200);

    // A draft that is deleted gives the repayment back to the next run.
    assert.equal((await call('POST', '/pay-periods/bulk-delete', { period_ids: [second] })).status, 200);
    const third = await payRun('2026-12-18');
    assert.equal((await rowOf(third, id)).repayment, 100);
    await approve(third);
    const late = await call('DELETE', `/pay-periods/${first}/returned/${id}`);
    assert.equal(late.status, 409);
    assert.match(late.json.message, /repaid in the pay run for 18 December 2026/);
  });

  test('a pay run lists who it pays differently from the run before, by department too', async () => {
    const promoted = await participant('Promoted Person', 'LV1', { department_profile_id: departmentId });
    const leaving = await participant('Leaving Person');
    const same = await participant('Same Person', 'LV2');
    const first = await payRun('2026-11-20');
    assert.deepEqual((await run(first)).changes, []);
    assert.equal((await run(first)).previous, null);

    await placeAt(promoted, 'LV2');
    assert.equal((await call('PATCH', `/participants/${leaving}`, { status: 'inactive', withdrawal_reason: 'Retired' })).status, 200);
    const joined = await participant('Joined Person');
    const second = await run(await payRun('2026-12-04'));
    assert.equal(second.previous.paid_date, '2026-11-20');
    const changes = Object.fromEntries(second.changes.map((c) => [c.participant_id, c]));
    assert.equal(same in changes, false);
    assert.deepEqual(
      [changes[promoted].before_level, changes[promoted].before_amount, changes[promoted].after_level, changes[promoted].after_amount],
      ['LV1', 100, 'LV2', 150]);
    assert.deepEqual([changes[leaving].before_amount, changes[leaving].after_level, changes[leaving].after_amount], [100, null, 0]);
    assert.deepEqual([changes[joined].before_level, changes[joined].after_amount], [null, 100]);
    assert.equal(second.entries.find((e) => e.participant_id === promoted).department_label, '97 · Pay test');
  });

  test('the projected cost uses the level mix now and scaled to the expected number', async () => {
    await participant('Level Zero', 'LV0');
    await participant('Level One A');
    await participant('Level One B');
    await participant('Level Two', 'LV2');
    const { rows: [{ today }] } = await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date::text AS today");

    const projection = await as('viewer')('GET', '/projection');
    assert.equal(projection.status, 200);
    assert.equal(projection.json.target, 640);
    assert.equal(projection.json.pay_dates_left, payDatesLeft(null, today).length);
    assert.deepEqual(projection.json.levels.map((l) => [l.code, l.allowance, l.participants, l.at_target]), [
      ['LV0', 0, 1, 160], ['LV1', 100, 2, 320], ['LV2', 150, 1, 160], ['LV3', 200, 0, 0],
    ]);
    assert.equal((await as('entry')('GET', '/projection')).status, 403);
  });
});
