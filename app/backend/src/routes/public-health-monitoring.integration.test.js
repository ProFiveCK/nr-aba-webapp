/**
 * Fit for Duty monitoring against a real Postgres: the day and reason
 * someone leaves, the programme's objectives, and the report for a period.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('fit for duty monitoring', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let officerCall;
  let staffCall;
  let viewerCall;
  let entryCall;
  let today;

  const as = (account) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: account.token, body });

  async function reset() {
    await pool.query('DELETE FROM public_health_objectives');
    await pool.query('DELETE FROM public_health_sessions');
    await pool.query('DELETE FROM public_health_programmes');
    await pool.query('DELETE FROM public_health_participants');
  }

  const register = async (full_name) => {
    const res = await officerCall('POST', '/participants', { full_name });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  };

  before(async () => {
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    const account = (email, tick) => createAccount(pool, email, { role: 'public_health', capabilities: ['public_health_access', tick] });
    officerCall = as(await account('mon-officer@test', 'public_health_manage'));
    staffCall = as(await account('mon-staff@test', 'public_health_assess'));
    viewerCall = as(await account('mon-viewer@test', 'public_health_view'));
    entryCall = as(await account('mon-entry@test', 'public_health_register'));
    today = (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date::text AS d")).rows[0].d;
  });
  after(async () => {
    await reset();
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('leaving keeps the day and the reason, for officers; coming back clears them', async () => {
    const ana = await register('Ana Leaving');
    assert.equal((await officerCall('PATCH', `/participants/${ana.id}`, { status: 'inactive' })).status, 400, 'a reason is needed');
    const left = await officerCall('PATCH', `/participants/${ana.id}`, { status: 'inactive', withdrawal_reason: 'Moved overseas' });
    assert.equal(left.status, 200, JSON.stringify(left.json));
    assert.deepEqual([left.json.status, left.json.withdrawn_on, left.json.withdrawal_reason], ['inactive', today, 'Moved overseas']);
    assert.equal((await lastAudit(pool, 'public_health.participant.updated', ana.id)).after.withdrawal_reason, 'Moved overseas');
    const seenByStaff = await staffCall('GET', `/participants/${ana.id}`);
    assert.equal(seenByStaff.json.withdrawn_on, today);
    assert.equal('withdrawal_reason' in seenByStaff.json, false, 'the reason is for officers');

    const back = await officerCall('PATCH', `/participants/${ana.id}`, { status: 'active' });
    assert.deepEqual([back.json.status, back.json.withdrawn_on, back.json.withdrawal_reason], ['active', null, null]);

    assert.equal((await officerCall('DELETE', `/participants/${ana.id}`)).status, 204);
    assert.equal((await officerCall('GET', `/participants/${ana.id}`)).json.withdrawn_on, today);
    await officerCall('PATCH', `/participants/${ana.id}`, { withdrawal_reason: 'ignored without a change of status' });
    assert.equal((await officerCall('GET', `/participants/${ana.id}`)).json.withdrawal_reason, null);
    assert.equal((await officerCall('POST', '/participants/bulk-activate', { participant_ids: [ana.id] })).json.activated, 1);
    assert.equal((await officerCall('GET', `/participants/${ana.id}`)).json.withdrawn_on, null);
  });

  test('officers set the objectives; others read them', async () => {
    const objective = { objective: 'Keep participants in the programme', indicator: 'retention', target: 90 };
    assert.equal((await staffCall('POST', '/objectives', objective)).status, 403);
    assert.equal((await officerCall('POST', '/objectives', { ...objective, indicator: 'weight' })).status, 422);
    const created = await officerCall('POST', '/objectives', objective);
    assert.equal(created.status, 201);
    assert.deepEqual((await viewerCall('GET', '/objectives')).json.map(({ objective: o, indicator, target }) => [o, indicator, target]),
      [['Keep participants in the programme', 'retention', 90]]);
    const saved = await officerCall('PUT', `/objectives/${created.json.id}`, { ...objective, target: 85.5 });
    assert.equal(saved.json.target, 85.5);
    assert.equal((await lastAudit(pool, 'public_health.objective.updated', created.json.id)).before.target, 90);
    assert.equal((await officerCall('DELETE', `/objectives/${created.json.id}`)).status, 204);
    assert.deepEqual((await officerCall('GET', '/objectives')).json, []);
  });

  test('the report counts the period and measures each objective', async () => {
    const [ana, ben] = [await register('Ana Present'), await register('Ben Gone')];
    const walking = (await officerCall('POST', '/programmes', { name: 'Walking group' })).json;
    const session = (await staffCall('POST', '/sessions', { programme_id: walking.id })).json;
    assert.equal((await staffCall('POST', `/sessions/${session.id}/attendance`, { participant_id: ana.id })).status, 201);
    await officerCall('PATCH', `/participants/${ben.id}`, { status: 'inactive', withdrawal_reason: 'New job' });
    await officerCall('POST', '/objectives', { objective: 'Everyone takes part', indicator: 'participation', target: 80 });
    await officerCall('POST', '/objectives', { objective: 'Hold sessions', indicator: 'sessions', target: 1 });

    assert.equal((await entryCall('GET', `/monitoring?from=${today}&to=${today}`)).status, 403);
    assert.equal((await viewerCall('GET', `/monitoring?from=${today}&to=2000-01-01`)).status, 400);
    const report = await viewerCall('GET', `/monitoring?from=${today}&to=${today}`);
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const { participants, attended, withdrew, participation, retention, sessions } = report.json.totals;
    assert.deepEqual({ participants, attended, withdrew, participation, retention, sessions },
      { participants: 2, attended: 1, withdrew: 1, participation: 50, retention: 50, sessions: 1 });
    assert.deepEqual(report.json.objectives.map(({ indicator, actual, met }) => [indicator, actual, met]), [['participation', 50, false], ['sessions', 1, true]]);
    assert.deepEqual(report.json.months.map((m) => [m.month, m.participants, m.attended]), [[today.slice(0, 7), 2, 1]]);
    assert.deepEqual(report.json.levels.map((l) => l.level), ['LV0', 'LV1', 'LV2', 'LV3']);
    assert.equal(report.json.departments.length, 1);
  });
});
