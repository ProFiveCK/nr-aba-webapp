/**
 * The Fit for Duty calendar against a real Postgres: planning sessions once
 * or weekly, changing and moving them, cancelling and reinstating, and
 * keeping planned and cancelled sessions out of attendance.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('fit for duty calendar', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let officerCall;
  let staffCall;
  let viewerCall;
  let day;

  const as = (account) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: account.token, body });

  async function reset() {
    await pool.query('DELETE FROM public_health_sessions');
    await pool.query('DELETE FROM public_health_programmes');
    await pool.query('DELETE FROM public_health_participants');
  }

  async function addProgramme(name = 'Walking group', fields = {}) {
    const res = await officerCall('POST', '/programmes', { name, location: 'Oval', points: 10, ...fields });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  }

  const sessionsOf = async (programmeId, call = officerCall) =>
    (await call('GET', `/sessions?programme_id=${programmeId}`)).json.sort((a, b) => a.held_on.localeCompare(b.held_on));

  before(async () => {
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    app = await startApp({ '/api/public-health': router });
    officerCall = as(await createAccount(pool, 'cal-officer@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_manage'] }));
    staffCall = as(await createAccount(pool, 'cal-staff@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_assess'] }));
    viewerCall = as(await createAccount(pool, 'cal-viewer@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_view'] }));
    day = async (n) => (await pool.query(`SELECT ((NOW() AT TIME ZONE 'Pacific/Nauru')::date + $1::int)::text AS d`, [n])).rows[0].d;
  });
  after(async () => {
    await reset();
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('the officer plans a weekly programme; planning again changes the details and keeps cancellations', async () => {
    const walking = await addProgramme('Walking group', { category: 'Exercise' });
    const from = await day(1);
    const until = await day(14);
    const weekdays = [1, 4];
    const details = { starts_at: '17:00', ends_at: '18:00', officer: 'Mere Officer', instructor: 'Sam Coach', capacity: 60, target: 40 };

    assert.equal((await staffCall('POST', '/sessions/plan', { programme_id: walking.id, from, until, weekdays })).status, 403);
    assert.equal((await viewerCall('POST', '/sessions/plan', { programme_id: walking.id, from })).status, 403);
    assert.equal((await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from: await day(-1) })).status, 400, 'not in the past');
    assert.equal((await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from, until })).status, 400, 'weekly needs its days');
    assert.equal((await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from, until: await day(400), weekdays })).status, 400, 'a year at most');
    assert.equal((await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from, starts_at: '18:00', ends_at: '17:00' })).status, 400);

    const planned = await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from, until, weekdays, ...details });
    assert.equal(planned.status, 201, JSON.stringify(planned.json));
    let sessions = await sessionsOf(walking.id, viewerCall);
    assert.equal(planned.json.planned, sessions.length);
    assert.ok(sessions.length >= 2 && sessions.length <= 6);
    for (const s of sessions) {
      assert.ok([1, 4].includes(new Date(`${s.held_on}T00:00:00Z`).getUTCDay()), s.held_on);
      assert.deepEqual(
        { starts_at: s.starts_at, ends_at: s.ends_at, officer: s.officer, instructor: s.instructor, capacity: s.capacity, target: s.target },
        details);
      assert.equal(s.location, 'Oval');
      assert.equal(s.category, 'Exercise');
      assert.equal(s.planned, true);
      assert.equal(s.attended, 0);
    }
    assert.equal((await officerCall('GET', `/programmes/${walking.id}`)).json.sessions_held, 0, 'planned sessions are not held');
    assert.equal((await lastAudit(pool, 'public_health.sessions.planned', walking.id)).after.sessions, sessions.length);

    const [first, second] = sessions;
    assert.equal((await officerCall('PUT', `/sessions/${first.id}/cancelled`, { reason: 'Public holiday' })).status, 200);
    const again = await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from, until, weekdays, ...details, venue: 'Gym', officer: '' });
    assert.equal(again.json.planned, sessions.length - 1);
    assert.equal(again.json.cancelled, 1);
    sessions = await sessionsOf(walking.id);
    assert.equal(sessions.length, planned.json.planned, 'no second session on a day');
    assert.equal(sessions[0].cancel_reason, 'Public holiday');
    assert.equal(sessions[0].location, 'Oval', 'a cancelled session keeps its details');
    assert.equal(sessions[1].id, second.id);
    assert.equal(sessions[1].location, 'Gym');
    assert.equal(sessions[1].officer, null);
  });

  test('a session is changed or moved while nobody has attended it', async () => {
    const walking = await addProgramme();
    const tomorrow = await day(1);
    await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from: tomorrow, until: await day(7), weekdays: [0, 1, 2, 3, 4, 5, 6] });
    const [session, next] = await sessionsOf(walking.id);

    assert.equal((await staffCall('PATCH', `/sessions/${session.id}`, { starts_at: '09:00' })).status, 403);
    const changed = await officerCall('PATCH', `/sessions/${session.id}`, { starts_at: '09:00', ends_at: '10:30', venue: 'Hall', capacity: 30 });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.deepEqual([changed.json.starts_at, changed.json.ends_at, changed.json.location, changed.json.capacity], ['09:00', '10:30', 'Hall', 30]);
    assert.equal((await officerCall('PATCH', `/sessions/${session.id}`, { ends_at: '08:00' })).status, 400, 'ends after it starts');

    assert.equal((await officerCall('PATCH', `/sessions/${session.id}`, { held_on: next.held_on })).status, 409, 'one session a day');
    assert.equal((await officerCall('PATCH', `/sessions/${session.id}`, { held_on: await day(-1) })).status, 400, 'not into the past');
    const moved = await officerCall('PATCH', `/sessions/${session.id}`, { held_on: await day(10) });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.held_on, await day(10));
    const audit = await lastAudit(pool, 'public_health.session.updated', session.id);
    assert.equal(audit.before.held_on, tomorrow);
    assert.equal(audit.after.held_on, await day(10));

    // Today's session, once attended, keeps its date but its details can change.
    const participant = (await officerCall('POST', '/participants', { full_name: 'Came Along' })).json;
    const today = (await staffCall('POST', '/sessions', { programme_id: walking.id })).json;
    assert.equal((await staffCall('POST', `/sessions/${today.id}/attendance`, { card: participant.card })).status, 201);
    assert.equal((await officerCall('PATCH', `/sessions/${today.id}`, { held_on: await day(3) })).status, 400);
    assert.equal((await officerCall('PATCH', `/sessions/${today.id}`, { instructor: 'Sam Coach' })).json.instructor, 'Sam Coach');
    assert.equal((await officerCall('PUT', `/sessions/${today.id}/cancelled`, { reason: 'Rain' })).status, 400, 'held sessions are not cancelled');
  });

  test('cancelled and future sessions take no attendance; reinstating opens them again', async () => {
    const walking = await addProgramme();
    const participant = (await officerCall('POST', '/participants', { full_name: 'Came Along' })).json;
    await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from: await day(0), until: await day(1), weekdays: [0, 1, 2, 3, 4, 5, 6] });
    const [today, tomorrow] = await sessionsOf(walking.id);

    const ahead = await staffCall('POST', `/sessions/${tomorrow.id}/attendance`, { card: participant.card });
    assert.equal(ahead.status, 400);
    assert.match(ahead.json.message, /not started/);
    assert.equal((await staffCall('POST', `/sessions/${tomorrow.id}/attendance/bulk`, { participant_ids: [participant.id] })).status, 400);

    assert.equal((await staffCall('PUT', `/sessions/${today.id}/cancelled`, { reason: 'Rain' })).status, 403);
    assert.equal((await officerCall('PUT', `/sessions/${today.id}/cancelled`, { reason: ' ' })).status, 422, 'a reason is needed');
    const cancelled = await officerCall('PUT', `/sessions/${today.id}/cancelled`, { reason: 'Rain' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.cancel_reason, 'Rain');
    assert.ok(cancelled.json.cancelled_at);
    assert.equal(cancelled.json.cancelled_by, 'cal-officer@test');
    assert.equal((await lastAudit(pool, 'public_health.session.cancelled', today.id)).after.cancel_reason, 'Rain');

    assert.match((await staffCall('POST', '/sessions', { programme_id: walking.id })).json.message, /cancelled/);
    assert.equal((await staffCall('POST', `/sessions/${today.id}/attendance`, { card: participant.card })).status, 400);
    assert.equal((await officerCall('PATCH', `/sessions/${today.id}`, { starts_at: '09:00' })).status, 400, 'reinstate first');

    const reinstated = await officerCall('DELETE', `/sessions/${today.id}/cancelled`);
    assert.equal(reinstated.json.cancelled_at, null);
    assert.equal(reinstated.json.cancel_reason, null);
    assert.ok(await lastAudit(pool, 'public_health.session.reinstated', today.id));
    assert.equal((await staffCall('POST', '/sessions', { programme_id: walking.id })).json.id, today.id, 'the register opens on the planned session');
    assert.equal((await staffCall('POST', `/sessions/${today.id}/attendance`, { card: participant.card })).status, 201);
  });

  test('sessions not yet attended follow the programme points; planned ones are the officer\'s to delete', async () => {
    const walking = await addProgramme();
    await officerCall('POST', '/sessions/plan', { programme_id: walking.id, from: await day(1) });
    const opened = (await staffCall('POST', '/sessions', { programme_id: walking.id, held_on: await day(-2) })).json;
    await officerCall('PATCH', `/programmes/${walking.id}`, { points: 5, checkout: true });
    const [past, planned] = await sessionsOf(walking.id);
    assert.equal(past.id, opened.id);
    assert.deepEqual([past.points, past.checkout], [10, false], 'the past keeps its points');
    assert.deepEqual([planned.points, planned.checkout], [5, true]);

    assert.equal((await staffCall('DELETE', `/sessions/${planned.id}`)).status, 403);
    assert.equal((await staffCall('DELETE', `/sessions/${past.id}`)).status, 204, 'a register opened by mistake still goes');
    assert.equal((await officerCall('DELETE', `/sessions/${planned.id}`)).status, 204);
    assert.equal((await lastAudit(pool, 'public_health.session.deleted', planned.id)).before.programme, 'Walking group');
    assert.deepEqual(await sessionsOf(walking.id), []);
  });
});
