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
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';
import { abaFile } from '../test-support/aba.js';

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
    await pool.query("DELETE FROM batch_archives WHERE transactions->>'fit4d_delete_test' = 'true'");
    await pool.query("DELETE FROM batch_archives_history WHERE transactions->>'fit4d_delete_test' = 'true'");
    await pool.query('DELETE FROM public_health_pay_periods');
    await pool.query('DELETE FROM public_health_participants');
    await pool.query('DELETE FROM public_health_duplicate_dismissals');
  }

  /** Puts a participant straight at `level`, as someone registered before Level 0 began. */
  const placeAt = (id, level) => pool.query(
    'UPDATE public_health_participant_levels SET level = $2 WHERE participant_id = $1 AND effective_to IS NULL', [id, level]);

  async function addParticipant(name, level = 'LV1') {
    const res = await call('POST', '/participants', { full_name: name });
    assert.equal(res.status, 201);
    await placeAt(res.json.id, level);
    return res.json.id;
  }

  before(async () => {
    process.env.DATA_ENC_KEY = 'ab'.repeat(32);
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    const { default: batchesRouter } = await import('./batches.js');
    app = await startApp({ '/api/public-health': router, '/api': batchesRouter });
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

  test('only managers can permanently delete a participant without attendance or pay-run entries', async () => {
    const id = await addParticipant('Test Registration');
    const path = `/participants/${id}/registration`;
    const staff = await createAccount(pool, 'ph-delete-staff@test', {
      role: 'public_health', capabilities: ['public_health_access', 'public_health_assess'],
    });
    assert.equal((await app.call('DELETE', `/api/public-health${path}`, { token: staff.token })).status, 403);
    assert.equal((await call('DELETE', `/participants/${id}`)).status, 204);
    const before = (await call('GET', `/participants/${id}`)).json;
    assert.equal(before.status, 'inactive');

    assert.equal((await call('DELETE', path)).status, 204);
    assert.equal((await call('GET', `/participants/${id}`)).status, 404);
    assert.equal((await call('DELETE', path)).status, 404);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participant_levels WHERE participant_id = $1', [id]), 0);
    const audit = await lastAudit(pool, 'public_health.participant.deleted', id);
    assert.deepEqual(audit.metadata, { participant_code: before.participant_code });
  });

  test('a participant deletion rolls back if its audit entry fails', async () => {
    const id = await addParticipant('Atomic Delete');
    const restore = await refuseInserts('audit_log');
    try {
      assert.equal((await call('DELETE', `/participants/${id}/registration`)).status, 500);
    } finally { await restore(); }
    assert.equal((await call('GET', `/participants/${id}`)).status, 200);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participant_levels WHERE participant_id = $1', [id]), 1);
  });

  test('manual and CSV registrations start active even if optional details are empty', async () => {
    const manual = await call('POST', '/participants', { full_name: 'Manual Active', level: 'LV2' });
    assert.equal(manual.status, 201);
    assert.deepEqual([manual.json.status, manual.json.inactive_reason, manual.json.consent_on], ['active', null, null]);
    assert.equal(manual.json.current_level, 'LV0', 'a new registration starts at LV0 whatever level is asked for');
    assert.equal((await call('POST', '/participants/import', { participants: [{ full_name: 'CSV Active' }] })).status, 201);
    const imported = (await call('GET', '/participants')).json.find((row) => row.full_name === 'CSV Active');
    assert.deepEqual([imported.status, imported.inactive_reason, imported.current_level], ['active', null, 'LV0']);
  });

  test('a registration is complete once its needed details are in, without a consent date', async () => {
    const id = await addParticipant('Checklist Participant');
    const staff = await createAccount(pool, 'ph-checklist-staff@test', {
      role: 'public_health', capabilities: ['public_health_access', 'public_health_assess'],
    });
    const missing = async (token = manager.token) =>
      (await app.call('GET', `/api/public-health/participants/${id}`, { token })).json.registration_missing;
    assert.deepEqual(await missing(), ['date of birth', 'phone', 'department', 'emergency contact', 'bank details']);

    const edited = await call('PATCH', `/participants/${id}`, {
      date_of_birth: '1990-05-06', phone: '557 1234', department_profile_id: departmentId,
      emergency_contact_name: 'Kin Name', bank_bsb: '064-000', bank_account: '12345678',
    });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.json.registration_missing, ['emergency contact'], 'a contact needs a phone as well as a name');
    assert.deepEqual(await missing(staff.token), ['emergency contact'], 'attendance staff see the same list without bank details');

    assert.equal((await call('PATCH', `/participants/${id}`, { emergency_contact_phone: '557 9876' })).status, 200);
    assert.deepEqual(await missing(), []);
    const listed = (await call('GET', '/participants')).json.find((row) => row.id === id);
    assert.deepEqual([listed.registration_missing, listed.consent_on], [[], null]);
  });

  test('a registration warns of possible duplicates, and a group found to be different people stays dismissed until someone joins it', async () => {
    const first = (await call('POST', '/participants', { full_name: 'Mary Rose', date_of_birth: '1980-01-02', phone: '557 1111' })).json.id;
    const second = (await call('POST', '/participants', { full_name: 'Tom Rose', phone: '+674 5571111', bank_bsb: '064-000', bank_account: '11112222' })).json.id;

    const warned = await call('POST', '/participants/matches', { full_name: 'ROSE, Mary', date_of_birth: '1980-01-02', bank_bsb: '064000', bank_account: '1111 2222' });
    assert.equal(warned.status, 200);
    assert.deepEqual(warned.json.map((m) => [m.id, m.reason]), [[first, 'name and date of birth'], [second, 'bank account']]);
    assert.deepEqual((await call('POST', '/participants/matches', { full_name: 'Nobody Alike' })).json, []);

    const [group] = (await call('GET', '/participants/duplicates')).json;
    assert.equal(group.reason, 'phone');
    assert.deepEqual(group.participants.map((p) => p.id).sort(), [first, second].sort());
    assert.equal((await call('POST', '/participants/duplicates/dismiss', { key: group.key })).status, 204);
    assert.deepEqual((await call('GET', '/participants/duplicates')).json, []);
    assert.equal((await call('POST', '/participants/duplicates/dismiss', { key: 'phone:nobody' })).status, 404);

    await call('POST', '/participants', { full_name: 'Kid Rose', phone: '5571111' });
    const [again] = (await call('GET', '/participants/duplicates')).json;
    assert.equal(again.participants.length, 3, 'a third person sharing the phone brings the group back');
  });

  test('the list and profile distinguish manual deactivation from a missing reason', async () => {
    const viaDeactivate = await addParticipant('Deactivated Participant');
    const viaEdit = await addParticipant('Manually Edited Status');
    const unknown = await addParticipant('Older Inactive Record');
    assert.equal((await call('DELETE', `/participants/${viaDeactivate}`)).status, 204);
    assert.equal((await call('PATCH', `/participants/${viaEdit}`, { status: 'inactive', withdrawal_reason: 'Left the public service' })).status, 200);
    await pool.query("UPDATE public_health_participants SET status = 'inactive' WHERE id = $1", [unknown]);
    const list = new Map((await call('GET', '/participants')).json.map((row) => [row.id, row.inactive_reason]));
    assert.deepEqual([list.get(viaDeactivate), list.get(viaEdit), list.get(unknown)], ['deactivated', 'deactivated', 'not_recorded']);
    assert.equal((await call('GET', `/participants/${viaDeactivate}`)).json.inactive_reason, 'deactivated');
    assert.equal((await call('PATCH', `/participants/${viaDeactivate}`, { status: 'active' })).json.inactive_reason, null);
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

  test('Excel registers active participants at LV0 with consent dated on the Nauru import day', async () => {
    const row = excelRow({
      sex: 'female', village: 'District A', phone: '5550123', email: 'alex@example.test', job_title: 'Programme Officer',
      emergency_contact: 'Sam Example 5550124', emergency_contact_name: 'Sam Example', emergency_contact_phone: '5550124',
      bank_bsb: '062-000', bank_account: '00012345', bank_account_name: 'Alex Example',
      external_ref: 'CLINIC-01', health_notes: 'excluded field', participant_no: 1,
    });
    const res = await call('POST', '/participants/excel-import', { participants: [row] });
    assert.deepEqual([res.status, res.json], [201, { created: 1, inactive: 0, skippedRows: [] }]);
    const { rows: [record] } = await pool.query(`
      SELECT p.*, l.level
        FROM public_health_participants p JOIN public_health_participant_levels l ON p.id = l.participant_id
       WHERE p.full_name = $1`, [row.full_name]);
    for (const key of ['date_of_birth', 'enrolled_on', 'department_profile_id', 'sex', 'village', 'phone', 'email', 'job_title',
      'emergency_contact', 'emergency_contact_name', 'emergency_contact_phone', 'bank_bsb', 'bank_account_name']) {
      assert.equal(record[key], row[key], key);
    }
    assert.equal(record.status, 'active');
    assert.equal(record.level, 'LV0');
    assert.equal(record.consent_on, (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date AS today")).rows[0].today);
    assert.equal(record.external_ref, null);
    assert.match(record.card_code, /^[A-Z0-9]{8}$/);
    assert.match(record.bank_account_enc, /^v1:/);
    const profile = (await call('GET', '/participants')).json[0];
    assert.match(profile.participant_code, /^FFD-\d+$/);
    assert.equal(profile.bank_account, '00012345');
  });

  test('Excel starts everyone at LV0 and validates workbook dates before writing', async () => {
    const row = excelRow({ level: 'LV2', status: 'inactive', consent_on: '2026-10-27' });
    const invalid = await call('POST', '/participants/excel-import', {
      participants: [row, excelRow({ row: 4, date_of_birth: '1986-02-31' })],
    });
    assert.equal(invalid.status, 422);
    assert.match(invalid.json.message, /Row 4/);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 0);
    const ready = await call('POST', '/participants/excel-import', { participants: [row] });
    assert.deepEqual([ready.status, ready.json], [201, { created: 1, inactive: 0, skippedRows: [] }]);
    const [profile] = (await call('GET', '/participants')).json;
    assert.deepEqual([profile.status, profile.current_level], ['active', 'LV0']);
    assert.equal(profile.consent_on, (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date AS today")).rows[0].today);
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

  test('bulk activation affects only selected inactive participants, preserves levels, and is safe to repeat', async () => {
    const { rows: [{ id: previousImport }] } = await pool.query(`
      WITH participant AS (
        INSERT INTO public_health_participants (full_name, status, created_by, created_at)
        VALUES ('Older Excel Import', 'inactive', $1, '2026-10-26 16:45:00+00')
        RETURNING id, created_at
      ), level_record AS (
        INSERT INTO public_health_participant_levels (participant_id, level, reason, created_by)
        SELECT id, 'LV2', 'import', $1 FROM participant
      ), import_audit AS (
        INSERT INTO audit_log (actor_id, action, entity_type, metadata, created_at)
        SELECT $1, 'public_health.participants.imported', 'public_health_participant',
               '{"source":"excel","created":1,"inactive":1}'::jsonb, created_at FROM participant
      )
      SELECT id FROM participant`, [manager.reviewer.id]);
    assert.equal((await call('GET', `/participants/${previousImport}`)).json.inactive_reason, 'older_excel_import');
    const { json: { id: priorConsent } } = await call('POST', '/participants', {
      full_name: 'Previously Consented', consent_on: '2026-10-11',
    });
    const noConsent = await addParticipant('Manual Participant');
    const notSelected = await addParticipant('Left Inactive');
    const alreadyActive = await addParticipant('Already Active');
    for (const id of [priorConsent, noConsent, notSelected]) {
      assert.equal((await call('DELETE', '/participants/' + id)).status, 204);
    }
    const participant_ids = [previousImport, priorConsent, noConsent, alreadyActive, previousImport];
    const ok = await call('POST', '/participants/bulk-activate', { participant_ids });
    assert.deepEqual([ok.status, ok.json], [200, { activated: 3, skipped: 1 }]);
    const retry = await call('POST', '/participants/bulk-activate', { participant_ids });
    assert.deepEqual([retry.status, retry.json], [200, { activated: 0, skipped: 4 }]);
    const profiles = new Map((await call('GET', '/participants')).json.map((row) => [row.id, row]));
    assert.deepEqual([profiles.get(previousImport).status, profiles.get(previousImport).consent_on,
      profiles.get(previousImport).current_level], ['active', '2026-10-27', 'LV2']);
    assert.equal(profiles.get(priorConsent).consent_on, '2026-10-11');
    assert.equal(profiles.get(noConsent).consent_on, null);
    assert.equal(profiles.get(notSelected).status, 'inactive');
    assert.equal(profiles.get(notSelected).inactive_reason, 'deactivated');
    assert.equal(profiles.get(previousImport).inactive_reason, null);
    const audit = (await pool.query("SELECT metadata FROM audit_log WHERE action = 'public_health.participants.bulk_activated' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.deepEqual(new Set(audit.metadata.participant_ids), new Set([previousImport, priorConsent, noConsent]));
  });

  test('bulk activation requires a manager and valid participant IDs', async () => {
    const attendance = await createAccount(pool, 'ph-bulk-attendance@test', {
      role: 'public_health',
      capabilities: ['public_health_access', 'public_health_assess'],
    });
    const id = await addParticipant('Remains Inactive');
    assert.equal((await call('DELETE', '/participants/' + id)).status, 204);
    const forbidden = await app.call('POST', '/api/public-health/participants/bulk-activate',
      { token: attendance.token, body: { participant_ids: [id] } });
    assert.equal(forbidden.status, 403);
    const invalid = await call('POST', '/participants/bulk-activate', { participant_ids: [id, 'invalid'] });
    assert.equal(invalid.status, 422);
    const [participant] = (await call('GET', '/participants')).json;
    assert.equal(participant.status, 'inactive');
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
    const results = await Promise.all(['LV2', 'LV3', 'LV1', 'LV2'].map((level) =>
      call('PATCH', `/participants/${id}/level`, { level, reason: 'race' })));
    assert.ok(results.every((r) => r.status === 200));
    assert.equal(
      await count('SELECT count(*)::int AS n FROM public_health_participant_levels WHERE participant_id = $1 AND effective_to IS NULL', [id]),
      1);
  });

  /** Fills in every detail a complete registration needs. */
  const completeRegistration = (id) => call('PATCH', `/participants/${id}`, {
    date_of_birth: '1990-05-06', phone: '557 1234', department_profile_id: departmentId,
    emergency_contact_name: 'Kin Name', emergency_contact_phone: '557 9876', bank_bsb: '064-000', bank_account: '12345678',
  });
  const summary = async (id) => (await call('GET', '/participants')).json.find((row) => row.id === id);

  test('a new participant waits at LV0 until verified, then is ready for LV1', async () => {
    const id = (await call('POST', '/participants', { full_name: 'New Starter' })).json.id;
    let p = await summary(id);
    assert.deepEqual([p.current_level, p.ready_level], ['LV0', null]);
    assert.deepEqual(p.verification_missing, ['date of birth', 'phone', 'department', 'emergency contact', 'bank details']);
    const refused = await call('PATCH', `/participants/${id}/level`, { level: 'LV1', reason: 'too soon' });
    assert.equal(refused.status, 409);
    assert.match(refused.json.message, /Missing: date of birth, phone/);

    // With no screening checklist yet, a complete registration is enough.
    assert.equal((await completeRegistration(id)).status, 200);
    p = await summary(id);
    assert.deepEqual([p.verification_missing, p.ready_level], [[], 'LV1']);

    // Once there is a checklist, screening must be done too.
    const { rows: [item] } = await pool.query("INSERT INTO public_health_screening_items (name) VALUES ('Level test check') RETURNING id");
    try {
      p = await summary(id);
      assert.deepEqual([p.verification_missing, p.ready_level], [['screening'], null]);
      assert.equal((await call('PATCH', `/participants/${id}/level`, { level: 'LV1', reason: 'not screened' })).status, 409);
      await pool.query("INSERT INTO public_health_screening_checks (participant_id, item_id, status) VALUES ($1, $2, 'not_applicable')", [id, item.id]);
      assert.equal((await summary(id)).ready_level, 'LV1');
      const moved = await call('PATCH', `/participants/${id}/level`, { level: 'LV1', reason: 'Verified' });
      assert.deepEqual([moved.status, moved.json.current_level, moved.json.ready_level], [200, 'LV1', null]);

      // Someone back at LV0 and still verified is ready for LV1 again.
      await call('PATCH', `/participants/${id}/level`, { level: 'LV0', reason: 'demoted' });
      assert.equal((await summary(id)).ready_level, 'LV1');
      assert.equal((await call('PATCH', `/participants/${id}/level`, { level: 'LV1', reason: 'restored' })).status, 200);
    } finally {
      await pool.query('DELETE FROM public_health_screening_checks WHERE item_id = $1', [item.id]);
      await pool.query('DELETE FROM public_health_screening_items WHERE id = $1', [item.id]);
    }
  });

  test('verified participants at LV0 move to LV1 together, and nobody else moves', async () => {
    const verified = (await call('POST', '/participants', { full_name: 'Verified Starter' })).json.id;
    const unverified = (await call('POST', '/participants', { full_name: 'Unverified Starter' })).json.id;
    const already = await addParticipant('Already Paid', 'LV2');
    await completeRegistration(verified);
    await completeRegistration(already);
    const staff = await createAccount(pool, 'ph-level1-staff@test', {
      role: 'public_health', capabilities: ['public_health_access', 'public_health_assess'],
    });
    const ids = [verified, unverified, already];
    assert.equal((await app.call('POST', '/api/public-health/participants/move-to-level-1', { token: staff.token, body: { participant_ids: ids } })).status, 403);

    const res = await call('POST', '/participants/move-to-level-1', { participant_ids: ids });
    assert.deepEqual([res.status, res.json], [200, { moved: 1, skipped: 2 }]);
    assert.deepEqual(
      await Promise.all(ids.map(async (id) => (await summary(id)).current_level)), ['LV1', 'LV0', 'LV2']);
    const audit = await lastAudit(pool, 'public_health.participants.moved_to_level_1');
    assert.deepEqual(audit.metadata.participant_ids, [verified]);
    assert.deepEqual((await call('POST', '/participants/move-to-level-1', { participant_ids: ids })).json, { moved: 0, skipped: 3 });
  });

  test('a spreadsheet update changes only what differs, never clears or touches bank details, and is all or nothing', async () => {
    const first = await addParticipant('Sheet First');
    const second = await addParticipant('Sheet Second');
    await call('PATCH', `/participants/${first}`, { phone: '111 1111', bank_bsb: '064-000', bank_account: '12345678' });

    const res = await call('POST', '/participants/bulk-update', {
      updates: [
        { row: 2, id: first, phone: '557 1234', department_profile_id: departmentId, email: '', bank_bsb: '999-999', bank_account: '99999999' },
        { row: 3, id: second, phone: '' },
      ],
    });
    assert.deepEqual([res.status, res.json], [200, { updated: 1, unchanged: 1 }]);
    const updated = (await call('GET', `/participants/${first}`)).json;
    assert.deepEqual([updated.phone, updated.department_profile_id, updated.bank_bsb, updated.bank_account], ['557 1234', departmentId, '064-000', '12345678']);
    const audit = await lastAudit(pool, 'public_health.participant.updated', first);
    assert.deepEqual([audit.before.phone, audit.after.phone, audit.metadata.source], ['111 1111', '557 1234', 'spreadsheet']);

    const missing = await call('POST', '/participants/bulk-update', {
      updates: [{ row: 2, id: first, phone: '999 0000' }, { row: 5, id: '00000000-0000-4000-8000-000000000000', phone: '1' }],
    });
    assert.deepEqual([missing.status, missing.json.message], [404, 'Row 5: participant not found.']);
    const badDate = await call('POST', '/participants/bulk-update', { updates: [{ row: 7, id: first, date_of_birth: '1990-02-31' }] });
    assert.deepEqual([badDate.status, badDate.json.message], [422, 'Row 7: invalid date of birth.']);
    const badDepartment = await call('POST', '/participants/bulk-update', {
      updates: [{ row: 2, id: first, phone: '999 0000' }, { row: 4, id: second, department_profile_id: '00000000-0000-4000-8000-000000000000' }],
    });
    assert.deepEqual([badDepartment.status, badDepartment.json.message], [400, 'Row 4: Choose a department from the list.']);
    assert.equal((await call('GET', `/participants/${first}`)).json.phone, '557 1234', 'a failed upload changes nobody');
  });

  async function createPayRun(paid_date) {
    const response = await call('POST', '/pay-periods', { paid_date });
    assert.equal(response.status, 201);
    return response.json;
  }

  test('a pay run cannot pay for days another pay run already pays for', async () => {
    await addParticipant('Fortnight Person');
    await createPayRun('2026-12-04');
    for (const paid_date of ['2026-12-04', '2026-11-21', '2026-12-17']) {
      const clash = await call('POST', '/pay-periods', { paid_date });
      assert.equal(clash.status, 409, paid_date);
      assert.match(clash.json.message, /pay run for 4 December 2026 already pays for some of these days/);
    }
    await createPayRun('2026-11-20');
    await createPayRun('2026-12-18');
    // Two officers at once: one run is created, the other is told about it.
    const together = await Promise.all(['2027-01-01', '2027-01-02'].map((paid_date) => call('POST', '/pay-periods', { paid_date })));
    assert.deepEqual(together.map((r) => r.status).sort(), [201, 409]);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_pay_periods'), 4);
  });

  test('participant deletion preserves a pay-run entry even when the run is a draft', async () => {
    const id = await addParticipant('Pay Run Registration');
    const run = await createPayRun('2026-11-20');
    const result = await call('DELETE', `/participants/${id}/registration`);
    assert.equal(result.status, 409);
    assert.match(result.json.message, /pay-run entry/);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_period_entries WHERE period_id = $1 AND participant_id = $2', [run.id, id]), 1);
  });

  test('single and bulk deletion remove draft schedules, preserve participants, and audit each deletion', async () => {
    await addParticipant('Pay Run Participant');
    const single = await createPayRun('2026-11-20');
    const first = await createPayRun('2026-12-04');
    const second = await createPayRun('2026-12-18');
    const dates = [single, first, second];
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_period_entries'), 3);
    assert.ok((await call('GET', '/pay-periods')).json.every((p) => p.can_delete === true));
    const one = await call('POST', '/pay-periods/bulk-delete', { period_ids: [single.id] });
    assert.deepEqual([one.status, one.json], [200, { deleted: 1 }]);
    const batch = await call('POST', '/pay-periods/bulk-delete', { period_ids: [first.id, first.id, second.id] });
    assert.deepEqual([batch.status, batch.json], [200, { deleted: 2 }]);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_period_entries'), 0);
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_participants'), 1);
    for (const period of dates) {
      const audit = await lastAudit(pool, 'public_health.period.deleted', period.id);
      assert.deepEqual(audit.before, { status: 'draft', paid_date: period.paid_date });
    }
  });

  test('bulk deletion is atomic when a selected run is posted or has archived ABA history', async () => {
    const eligible = await createPayRun('2026-11-20');
    const posted = await createPayRun('2026-12-04');
    const reopened = await createPayRun('2026-12-18');
    assert.equal((await call('PATCH', '/pay-periods/' + posted.id + '/status', { status: 'submitted' })).status, 200);
    await pool.query(`
      INSERT INTO batch_archives_history (batch_id, root_batch_id, file_name, file_path, workflow_type, stage, transactions, deleted_at)
      VALUES (gen_random_uuid(), gen_random_uuid(), 'fixture.aba', 'db://fixture', 'public_health', 'rejected', $1, NOW())`,
    [{ period_id: reopened.id.toUpperCase(), fit4d_delete_test: true }]);
    const runs = new Map((await call('GET', '/pay-periods')).json.map((p) => [p.id, p]));
    assert.equal(runs.get(eligible.id).can_delete, true);
    assert.equal(runs.get(posted.id).can_delete, false);
    assert.equal(runs.get(reopened.id).can_delete, false);

    for (const blocked of [posted, reopened]) {
      const result = await call('POST', '/pay-periods/bulk-delete', { period_ids: [eligible.id, blocked.id] });
      assert.equal(result.status, 409);
    }
    assert.equal(await count('SELECT count(*)::int AS n FROM public_health_pay_periods'), 3);
    const reviewer = await createAccount(pool, 'ph-pay-delete-reviewer@test', {
      role: 'reviewer', capabilities: ['public_health_access', 'public_health_review'],
    });
    const forbidden = await app.call('POST', '/api/public-health/pay-periods/bulk-delete',
      { token: reviewer.token, body: { period_ids: [eligible.id] } });
    assert.equal(forbidden.status, 403);
  });

  test('concurrent ABA submission and deletion cannot save an ABA for a deleted run', async () => {
    const period = await createPayRun('2026-11-23');
    const [submission, deletion] = await Promise.all([
      app.call('POST', '/api/batches', { token: manager.token, body: {
        aba_content: abaFile([['083-004', '987654', 150025]]).toString('base64'),
        pd_number: 'PH-2026-11-23', dept_code: '98', workflow_type: 'public_health',
        metadata: { period_id: period.id, fit4d_delete_test: true },
      } }),
      call('POST', '/pay-periods/bulk-delete', { period_ids: [period.id] }),
    ]);
    if (submission.status === 201) {
      assert.equal(deletion.status, 409);
      assert.equal((await call('GET', '/pay-periods/' + period.id)).json.can_delete, false);
    } else {
      assert.equal(deletion.status, 200, JSON.stringify(deletion.json));
      assert.equal(submission.status, 409, JSON.stringify(submission.json));
      assert.equal(await count("SELECT count(*)::int AS n FROM batch_archives WHERE transactions->>'period_id' = $1", [period.id]), 0);
    }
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
