/**
 * Public Health writes that touch several rows, against a real Postgres.
 *
 * A participant with no open level is paid as nothing, and a pay period with
 * no entries is an empty pay run, so each of these writes must land whole or
 * not at all. A failure is injected with a trigger that refuses inserts into
 * one table, so the first write has already happened when the second fails.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, prepareRoutes, startApp } from '../test-support/http.js';

describe('public health multi-row writes', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let manager;
  let departmentId;

  const call = (method, path, body) => app.call(method, `/api/public-health${path}`, { token: manager.token, body });
  const count = async (sql, params = []) => (await pool.query(sql, params)).rows[0].n;

  /** Makes every insert into `table` fail until the returned function runs. */
  async function refuseInserts(table) {
    await pool.query(`CREATE OR REPLACE FUNCTION ph_test_refuse() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'refused by test'; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER ph_test_refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ph_test_refuse()`);
    return () => pool.query(`DROP TRIGGER IF EXISTS ph_test_refuse ON ${table}`);
  }

  async function reset() {
    await pool.query('DELETE FROM public_health_pay_periods');
    await pool.query('DELETE FROM public_health_participants');
  }

  async function addParticipant(name) {
    const res = await call('POST', '/participants', { full_name: name });
    assert.equal(res.status, 201);
    return res.json.id;
  }

  before(async () => {
    process.env.DATA_ENC_KEY = 'ab'.repeat(32);
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    manager = await createAccount(pool, 'ph-manager@test', {
      role: 'public_health',
      capabilities: ['public_health_access', 'public_health_manage'],
    });
    const { rows: [department] } = await pool.query(
      "INSERT INTO department_profiles (department_code, division_code, name) VALUES ('98', '98', 'Fit for Duty test') ON CONFLICT (department_code, division_code) DO UPDATE SET name = EXCLUDED.name RETURNING id"
    );
    departmentId = department.id;
  });
  after(async () => {
    await reset();
    if (departmentId) await pool.query('DELETE FROM department_profiles WHERE id = $1', [departmentId]);
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('creating a participant fails whole when the starting level cannot be written', async () => {
    const restore = await refuseInserts('public_health_participant_levels');
    try {
      const res = await call('POST', '/participants', { full_name: 'Atomic Create' });
      assert.equal(res.status, 500);
    } finally { await restore(); }
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 0,
      'no participant is left behind without a level');
  });

  test('an import adds everyone, skipping blank names and references already on file', async () => {
    await call('POST', '/participants', { full_name: 'Already Here', external_ref: 'REF-1' });
    const res = await call('POST', '/participants/import', {
      participants: [{ full_name: 'New One' }, { full_name: '' }, { full_name: 'Duplicate', external_ref: 'REF-1' }, { full_name: 'New Two', external_ref: 'REF-2' }],
    });
    assert.deepEqual([res.status, res.json], [201, { created: 2, skipped: 2 }]);
    assert.equal(await count("SELECT count(*)::int AS n FROM public_health_participant_levels l JOIN public_health_participants p ON p.id = l.participant_id WHERE p.full_name LIKE 'New %'"), 2);
  });

  test('an import is all or nothing', async () => {
    const restore = await refuseInserts('public_health_participant_levels');
    try {
      const res = await call('POST', '/participants/import', { participants: [{ full_name: 'One' }, { full_name: 'Two' }] });
      assert.equal(res.status, 500);
    } finally { await restore(); }
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 0);
  });

  const excelRow = (fields = {}) => ({
    row: 3, full_name: 'Alex Example', date_of_birth: '1985-10-16', enrolled_on: '2026-10-27',
    department_profile_id: departmentId, ...fields,
  });

  test('Excel applies registration fields and saves an unconfirmed row as inactive at LV0', async () => {
    const row = excelRow({
      sex: 'female', village: 'District A', phone: '5550123', email: 'alex@example.test', job_title: 'Programme Officer',
      emergency_contact: 'Sam Example 5550124', emergency_contact_name: 'Sam Example', emergency_contact_phone: '5550124',
      bank_bsb: '062-000', bank_account: '00012345', bank_account_name: 'Alex Example',
      external_ref: 'CLINIC-01', health_notes: 'excluded field', participant_no: 1,
    });
    const res = await call('POST', '/participants/excel-import', { participants: [row] });
    assert.deepEqual([res.status, res.json], [201, { created: 1, inactive: 1, skippedRows: [] }]);
    const { rows: [record] } = await pool.query(`
      SELECT p.*, l.level
        FROM public_health_participants p JOIN public_health_participant_levels l ON p.id = l.participant_id
       WHERE p.full_name = $1`, [row.full_name]);
    for (const key of ['date_of_birth', 'enrolled_on', 'department_profile_id', 'sex', 'village', 'phone', 'email', 'job_title',
      'emergency_contact', 'emergency_contact_name', 'emergency_contact_phone', 'bank_bsb', 'bank_account_name']) {
      assert.equal(record[key], row[key], key);
    }
    assert.equal(record.status, 'inactive');
    assert.equal(record.level, 'LV0');
    assert.equal(record.consent_on, null);
    assert.equal(record.external_ref, null);
    assert.match(record.card_code, /^[A-Z0-9]{8}$/);
    assert.match(record.bank_account_enc, /^v1:/);
    const profile = (await call('GET', '/participants')).json[0];
    assert.match(profile.participant_code, /^FFD-\d+$/);
    assert.equal(profile.bank_account, '00012345');
  });

  test('Excel requires consent and a starting level for activation and validates dates before writing', async () => {
    const row = excelRow({ status: 'active', level: 'LV2' });
    const incomplete = await call('POST', '/participants/excel-import', { participants: [row] });
    assert.equal(incomplete.status, 422);
    const invalid = await call('POST', '/participants/excel-import', {
      participants: [row, excelRow({ row: 4, date_of_birth: '1986-02-31' })],
    });
    assert.equal(invalid.status, 422);
    assert.match(invalid.json.message, /Row 4/);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 0);
    const ready = await call('POST', '/participants/excel-import', {
      participants: [{ ...row, consent_on: '2026-10-27' }],
    });
    assert.deepEqual([ready.status, ready.json], [201, { created: 1, inactive: 0, skippedRows: [] }]);
    const [profile] = (await call('GET', '/participants')).json;
    assert.deepEqual([profile.status, profile.current_level, profile.consent_on], ['active', 'LV2', '2026-10-27']);
  });

  test('Excel skips possible matches and concurrent retries with a blank source reference', async () => {
    await addParticipant('Existing Person');
    const participants = [
      excelRow({ row: 3, full_name: 'Person, Existing' }),
      excelRow({ row: 4, full_name: 'Alex Example' }),
    ];
    const results = await Promise.all([
      call('POST', '/participants/excel-import', { participants }),
      call('POST', '/participants/excel-import', { participants }),
    ]);
    assert.ok(results.every(({ status }) => status === 201));
    assert.deepEqual(results.map(({ json }) => json.created).sort(), [0, 1]);
    assert.ok(results.every(({ json }) => json.skippedRows.includes(3)));
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 2);
  });

  test('Excel rejects non-manager writes and rolls back the file on a late validation error', async () => {
    const attendance = await createAccount(pool, 'ph-import-attendance@test', {
      role: 'public_health',
      capabilities: ['public_health_access', 'public_health_assess'],
    });
    const participants = [excelRow(), excelRow({
      row: 4, full_name: 'Taylor Example', department_profile_id: '00000000-0000-4000-8000-000000000000',
    })];
    const forbidden = await app.call('POST', '/api/public-health/participants/excel-import', { token: attendance.token, body: { participants } });
    assert.equal(forbidden.status, 403);
    const bad = await call('POST', '/participants/excel-import', { participants });
    assert.equal(bad.status, 422);
    assert.match(bad.json.message, /Row 4/);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 0);
  });

  test('a level change that cannot be recorded leaves the current level open', async () => {
    const id = await addParticipant('Level Change');
    const restore = await refuseInserts('public_health_participant_levels');
    try {
      const res = await call('PATCH', `/participants/${id}/level`, { level: 'LV2', reason: 'promoted' });
      assert.equal(res.status, 500);
    } finally { await restore(); }
    assert.equal(
      await count('SELECT count(*)::int AS n FROM public_health_participant_levels WHERE participant_id = $1 AND effective_to IS NULL', [id]),
      1, 'the participant still has exactly one open level');
  });

  test('a level change closes one level and opens the next', async () => {
    const id = await addParticipant('Level Ok');
    assert.equal((await call('PATCH', `/participants/${id}/level`, { level: 'LV2', reason: 'promoted' })).status, 200);
    const { rows } = await pool.query(
      'SELECT level, effective_to IS NULL AS open FROM public_health_participant_levels WHERE participant_id = $1 ORDER BY effective_from', [id]);
    assert.deepEqual(rows.map((r) => [r.level, r.open]), [['LV1', false], ['LV2', true]]);
  });

  test('concurrent level changes for one participant never leave two open levels', async () => {
    const id = await addParticipant('Level Race');
    const results = await Promise.all(['LV2', 'LV3', 'LV0', 'LV2'].map((level) =>
      call('PATCH', `/participants/${id}/level`, { level, reason: 'race' })));
    assert.ok(results.every((r) => r.status === 200));
    assert.equal(
      await count('SELECT count(*)::int AS n FROM public_health_participant_levels WHERE participant_id = $1 AND effective_to IS NULL', [id]),
      1);
  });

  test('a pay period is not left empty when its entries cannot be written', async () => {
    await addParticipant('Period Person');
    const restore = await refuseInserts('public_health_period_entries');
    try {
      const res = await call('POST', '/pay-periods', { paid_date: '2026-11-15' });
      assert.equal(res.status, 500);
    } finally { await restore(); }
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_pay_periods'), 0);
  });

  test('editing entries applies every row or none, and only on a draft', async () => {
    const a = await addParticipant('Entry A');
    const b = await addParticipant('Entry B');
    const period = (await call('POST', '/pay-periods', { paid_date: '2026-11-15' })).json;
    const active = async (pid) => (await pool.query(
      'SELECT active FROM public_health_period_entries WHERE period_id = $1 AND participant_id = $2', [period.id, pid])).rows[0].active;

    // The second row is not a valid UUID, so the database rejects it midway.
    const bad = await call('PUT', `/pay-periods/${period.id}/entries`, {
      entries: [{ participant_id: a, active: false }, { participant_id: 'not-a-uuid', active: false }],
    });
    assert.equal(bad.status, 500);
    assert.equal(await active(a), true, 'the first row was rolled back with the failed second row');

    const ok = await call('PUT', `/pay-periods/${period.id}/entries`, {
      entries: [{ participant_id: a, active: false }, { participant_id: b, active: false }],
    });
    assert.deepEqual([ok.status, ok.json.updated], [200, 2]);
    assert.equal(await active(a), false);

    assert.equal((await call('PATCH', `/pay-periods/${period.id}/status`, { status: 'submitted' })).status, 200);
    const late = await call('PUT', `/pay-periods/${period.id}/entries`, { entries: [{ participant_id: a, active: true }] });
    assert.equal(late.status, 400);
    assert.equal(await active(a), false);
  });
});
