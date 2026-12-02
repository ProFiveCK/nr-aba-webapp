/**
 * Fit for Duty access levels against a real Postgres: view only (sees, never
 * changes, no bank details), data entry (registers and updates participants,
 * not status, levels or pay) and the programme's own logins administrator.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import bcrypt from 'bcryptjs';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('Fit for Duty access levels', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  const accounts = {};
  const as = (name) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: accounts[name].token, body });
  const bank = { bank_bsb: '064-000', bank_account: '12345678', bank_account_name: 'Bank Holder' };
  const ffd = (...ticks) => ({ role: 'public_health', capabilities: ['public_health_access', ...ticks] });
  const today = async () => (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date::text AS d")).rows[0].d;

  async function reset() {
    await pool.query('DELETE FROM public_health_pay_periods');
    await pool.query('DELETE FROM public_health_sessions');
    await pool.query('DELETE FROM public_health_programmes');
    await pool.query('DELETE FROM public_health_participants');
    await pool.query("DELETE FROM reviewers WHERE email LIKE 'ffd-made-%@example.test'");
  }

  before(async () => {
    process.env.DATA_ENC_KEY = 'ab'.repeat(32);
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    accounts.officer = await createAccount(pool, 'ffd-access-officer@test', ffd('public_health_manage'));
    accounts.entry = await createAccount(pool, 'ffd-access-entry@test', ffd('public_health_assess', 'public_health_register'));
    accounts.viewer = await createAccount(pool, 'ffd-access-viewer@test', ffd('public_health_view'));
    accounts.logins = await createAccount(pool, 'ffd-access-logins@test', ffd('public_health_manage', 'public_health_logins'));
    accounts.treasury = await createAccount(pool, 'ffd-access-treasury@test', ffd('public_health_review'));
    accounts.admin = await createAccount(pool, 'ffd-access-admin@test', { role: 'admin', capabilities: ['public_health_access', 'public_health_manage'] });
  });
  after(async () => {
    await reset();
    await pool.query("DELETE FROM reviewers WHERE email LIKE 'ffd-access-%@test'");
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  async function paidParticipant() {
    const made = await as('officer')('POST', '/participants', { full_name: 'Paid Person', ...bank });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    await pool.query("UPDATE public_health_participant_levels SET level = 'LV1' WHERE participant_id = $1", [made.json.id]);
    return made.json.id;
  }

  test('view only sees every list and report, without bank details, and can change nothing', async () => {
    const view = as('viewer');
    const id = await paidParticipant();
    const programme = (await as('officer')('POST', '/programmes', { name: 'Walking group' })).json;
    const period = (await as('officer')('POST', '/pay-periods', { paid_date: await today() })).json;

    const [listed] = (await view('GET', '/participants')).json;
    assert.equal(listed.bank_ready, true);
    for (const key of ['bank_account', 'bank_bsb', 'bank_account_name']) assert.equal(key in listed, false, key);
    const record = await view('GET', `/participants/${id}`);
    assert.equal(record.status, 200);
    assert.equal('bank_account' in record.json, false);
    const day = await today();
    assert.equal((await view('GET', `/dashboard?from=${day}&to=${day}`)).status, 200);
    assert.equal((await view('GET', `/programmes/${programme.id}`)).status, 200);
    assert.equal((await view('GET', '/pay-periods')).json.length, 1);
    const [entry] = (await view('GET', `/pay-periods/${period.id}`)).json.entries;
    assert.equal(entry.bank_ready, true);
    for (const key of ['bank_account', 'bank_bsb', 'bank_account_name']) assert.equal(key in entry, false, key);
    assert.equal((await as('officer')('GET', `/pay-periods/${period.id}`)).json.entries[0].bank_account, '12345678');

    for (const [method, path, body] of [
      ['POST', '/participants', { full_name: 'Not Allowed' }],
      ['PATCH', `/participants/${id}`, { phone: '555 0000' }],
      ['PATCH', `/participants/${id}/level`, { level: 'LV2', reason: 'no' }],
      ['POST', '/programmes', { name: 'No' }],
      ['POST', '/sessions', { programme_id: programme.id }],
      ['POST', '/pay-periods', { paid_date: await today() }],
      ['GET', '/settings'],
      ['GET', '/logins'],
    ]) assert.equal((await view(method, path, body)).status, 403, `${method} ${path}`);
  });

  test('data entry registers and updates participants with bank details, but not status, levels or pay', async () => {
    const entry = as('entry');
    const made = await entry('POST', '/participants', { full_name: 'Entered Person', phone: '555 1234', ...bank });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.bank_account, '12345678');
    assert.equal(made.json.current_level, 'LV0');
    const changed = await entry('PATCH', `/participants/${made.json.id}`, { phone: '555 9999', bank_account: '87654321' });
    assert.deepEqual([changed.status, changed.json.phone, changed.json.bank_account], [200, '555 9999', '87654321']);

    const status = await entry('PATCH', `/participants/${made.json.id}`, { status: 'inactive' });
    assert.equal(status.status, 403);
    assert.match(status.json.message, /officer/);
    for (const [method, path, body] of [
      ['PATCH', `/participants/${made.json.id}/level`, { level: 'LV1', reason: 'no' }],
      ['DELETE', `/participants/${made.json.id}`],
      ['POST', `/participants/${made.json.id}/absences`, { kind: 'absence', starts_on: await today(), ends_on: await today(), reason: 'no' }],
      ['GET', '/pay-periods'],
      ['GET', '/settings'],
    ]) assert.equal((await entry(method, path, body)).status, 403, `${method} ${path}`);

    // With Take attendance too, they keep registers as before.
    const programme = (await as('officer')('POST', '/programmes', { name: 'Circuit class' })).json;
    assert.equal((await entry('POST', '/sessions', { programme_id: programme.id })).status, 201);
  });

  test('the logins administrator creates and changes Fit for Duty logins, and nothing else', async () => {
    const admin = as('logins');
    assert.equal((await as('officer')('GET', '/logins')).status, 403);

    const { logins, ticks } = (await admin('GET', '/logins')).json;
    const emails = logins.map((l) => l.email);
    assert.ok(['ffd-access-officer@test', 'ffd-access-entry@test', 'ffd-access-viewer@test'].every((e) => emails.includes(e)));
    assert.ok(['ffd-access-logins@test', 'ffd-access-treasury@test', 'ffd-access-admin@test'].every((e) => !emails.includes(e)),
      'not themselves, Treasury review or an Administrator');
    assert.deepEqual(ticks.map((t) => t.key).sort(),
      ['public_health_assess', 'public_health_manage', 'public_health_register', 'public_health_verify', 'public_health_view']);

    const made = await admin('POST', '/logins', { email: 'FFD-Made-1@Example.test', display_name: 'New Staff', capabilities: ['public_health_assess', 'public_health_register'] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual([made.json.login.email, made.json.login.capabilities], ['ffd-made-1@example.test', ['public_health_assess', 'public_health_register']]);
    const { rows: [stored] } = await pool.query('SELECT role, must_change_password, password_hash FROM reviewers WHERE id = $1', [made.json.login.id]);
    assert.deepEqual([stored.role, stored.must_change_password], ['public_health', true]);
    assert.ok(await bcrypt.compare(made.json.temporary_password, stored.password_hash));
    const { rows: held } = await pool.query('SELECT capability FROM reviewer_capabilities WHERE reviewer_id = $1 ORDER BY 1', [made.json.login.id]);
    assert.deepEqual(held.map((r) => r.capability), ['public_health_access', 'public_health_assess', 'public_health_register']);
    assert.equal((await lastAudit(pool, 'reviewer.create', made.json.login.id)).metadata.via, 'fit_for_duty_logins');

    assert.equal((await admin('POST', '/logins', { email: 'ffd-made-1@example.test', display_name: 'Again', capabilities: ['public_health_view'] })).status, 409);
    for (const capabilities of [['public_health_review'], ['public_health_logins'], ['admin'], []]) {
      assert.equal((await admin('POST', '/logins', { email: 'ffd-made-2@example.test', display_name: 'No', capabilities })).status, 422, capabilities.join());
    }
    assert.equal((await admin('POST', '/logins', { email: 'ffd-made-2@example.test', capabilities: ['public_health_view'] })).status, 422, 'a name is needed');

    const id = made.json.login.id;
    const narrowed = await admin('PATCH', `/logins/${id}`, { capabilities: ['public_health_view'] });
    assert.deepEqual(narrowed.json.capabilities, ['public_health_view']);
    assert.deepEqual((await lastAudit(pool, 'reviewer.capabilities.set', id)).after.capabilities, ['public_health_view']);
    assert.equal((await admin('PATCH', `/logins/${id}`, { capabilities: ['public_health_review'] })).status, 422);

    await (await import('../services/authService.js')).createSession(id);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM reviewer_sessions WHERE reviewer_id = $1', [id])).rows[0].n, 1);
    const off = await admin('PATCH', `/logins/${id}`, { status: 'inactive' });
    assert.equal(off.json.status, 'inactive');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM reviewer_sessions WHERE reviewer_id = $1', [id])).rows[0].n, 0);

    const reset = await admin('POST', `/logins/${id}/reset-password`);
    assert.equal(reset.status, 200);
    const { rows: [after] } = await pool.query('SELECT must_change_password, password_hash FROM reviewers WHERE id = $1', [id]);
    assert.ok(await bcrypt.compare(reset.json.temporary_password, after.password_hash));
    assert.notEqual(reset.json.temporary_password, made.json.temporary_password);

    for (const name of ['logins', 'treasury', 'admin']) {
      const other = accounts[name].reviewer.id;
      assert.equal((await admin('PATCH', `/logins/${other}`, { status: 'inactive' })).status, 404, name);
      assert.equal((await admin('POST', `/logins/${other}/reset-password`)).status, 404, name);
    }
  });
});
