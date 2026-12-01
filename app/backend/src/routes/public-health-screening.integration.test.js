/**
 * The Fit for Duty screening checklist against a real Postgres: officers keep
 * the items, only the verify tick records them, and each participant's
 * status, date and verifier come back on their record.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('public health screening checklist', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let officer;
  let verifier;
  let attendance;

  const as = (account) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: account.token, body });
  let byOfficer;
  let byVerifier;
  let byAttendance;
  const today = async () => (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date AS d")).rows[0].d;

  async function reset() {
    await pool.query('DELETE FROM public_health_participants');
    await pool.query('DELETE FROM public_health_screening_items');
  }

  before(async () => {
    process.env.DATA_ENC_KEY = 'ab'.repeat(32);
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    officer = await createAccount(pool, 'ph-screen-officer@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_manage'] });
    verifier = await createAccount(pool, 'ph-screen-verifier@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_verify'] });
    attendance = await createAccount(pool, 'ph-screen-staff@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_assess'] });
    byOfficer = as(officer);
    byVerifier = as(verifier);
    byAttendance = as(attendance);
  });
  after(async () => {
    await reset();
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('officers keep the checklist; the same name twice is refused and a removed item is only retired', async () => {
    const added = await byOfficer('POST', '/screening-items', { name: 'Blood pressure' });
    assert.equal(added.status, 201);
    assert.equal((await byOfficer('POST', '/screening-items', { name: ' blood PRESSURE ' })).status, 409);
    assert.equal((await byOfficer('POST', '/screening-items', { name: '   ' })).status, 422);
    assert.equal((await byVerifier('POST', '/screening-items', { name: 'Eyes' })).status, 403);

    assert.equal((await byOfficer('PATCH', `/screening-items/${added.json.id}`, { name: 'Blood pressure check' })).json.name, 'Blood pressure check');
    assert.equal((await byOfficer('DELETE', `/screening-items/${added.json.id}`)).status, 204);
    assert.deepEqual((await byVerifier('GET', '/screening-items')).json, []);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM public_health_screening_items')).rows[0].n, 1, 'kept, retired');
    assert.equal((await byOfficer('POST', '/screening-items', { name: 'Blood pressure check' })).status, 201, 'a retired name can be used again');
  });

  test('only the verify tick records an item; each participant shows what is done and who verified it', async () => {
    const bp = (await byOfficer('POST', '/screening-items', { name: 'Blood pressure' })).json;
    const eyes = (await byOfficer('POST', '/screening-items', { name: 'Eye test' })).json;
    const id = (await byOfficer('POST', '/participants', { full_name: 'Screened Person' })).json.id;
    const put = (call, item, body) => call('PUT', `/participants/${id}/screening/${item.id}`, body);
    const on = await today();

    assert.equal((await put(byOfficer, bp, { status: 'completed', completed_on: on })).status, 403, 'managing is not verifying');
    assert.equal((await put(byAttendance, bp, { status: 'completed', completed_on: on })).status, 403);
    assert.equal((await put(byVerifier, bp, { status: 'completed' })).status, 422, 'a completed item needs its date');
    assert.equal((await put(byVerifier, bp, { status: 'completed', completed_on: '2999-01-01' })).status, 422);
    assert.equal((await put(byVerifier, bp, { status: 'completed', completed_on: '2026-02-31' })).status, 422, 'a day that does not exist');

    const done = await put(byVerifier, bp, { status: 'completed', completed_on: on });
    assert.equal(done.status, 200);
    assert.deepEqual(done.json.screening, { total: 2, pending: 1, complete: false });
    const [bpCheck, eyesCheck] = done.json.screening_checks;
    assert.deepEqual([bpCheck.name, bpCheck.status, bpCheck.completed_on, bpCheck.verified_by], ['Blood pressure', 'completed', on, 'ph-screen-verifier@test']);
    assert.deepEqual([eyesCheck.status, eyesCheck.verified_by], ['pending', null]);
    assert.equal(done.json.bank_account, undefined, 'a verifier sees no bank details');

    const na = await put(byVerifier, eyes, { status: 'not_applicable' });
    assert.deepEqual([na.json.screening.complete, na.json.screening_checks[1].completed_on], [true, null]);
    const listed = (await byVerifier('GET', '/participants')).json.find((p) => p.id === id);
    assert.deepEqual(listed.screening, { total: 2, pending: 0, complete: true });
    const audit = await lastAudit(pool, 'public_health.screening.recorded', id);
    assert.deepEqual([audit.before.status, audit.after.status, audit.after.item], ['pending', 'not_applicable', 'Eye test']);

    const cleared = await put(byVerifier, bp, { status: 'pending' });
    assert.deepEqual(cleared.json.screening, { total: 2, pending: 1, complete: false });
    assert.equal((await byOfficer('DELETE', `/screening-items/${eyes.id}`)).status, 204);
    assert.equal((await put(byVerifier, eyes, { status: 'pending' })).status, 404, 'a retired item takes no more checks');
    assert.deepEqual((await byOfficer('GET', `/participants/${id}`)).json.screening, { total: 1, pending: 1, complete: false });
  });

  test('a verifier reads participants but cannot change them or take attendance', async () => {
    const id = (await byOfficer('POST', '/participants', { full_name: 'Read Only' })).json.id;
    assert.equal((await byVerifier('GET', `/participants/${id}`)).status, 200);
    assert.equal((await byVerifier('PATCH', `/participants/${id}`, { phone: '555 0000' })).status, 403);
    assert.equal((await byVerifier('GET', '/programmes')).status, 403);
  });
});
