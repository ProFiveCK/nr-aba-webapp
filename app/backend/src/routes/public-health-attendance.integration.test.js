/**
 * Fit for Duty attendance against a real Postgres: programmes and sessions,
 * scanning cards at the door, the phase rule that makes someone ready to move
 * up, pay runs that leave out people who came to nothing, what attendance
 * staff may and may not see, and the removal of the old health records.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('fit for duty attendance', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let officer;
  let staff;
  let today;
  let daysAgo;
  let purgeHealthAudit;

  const as = (account) => (method, path, body) => app.call(method, `/api/public-health${path}`, { token: account.token, body });
  let officerCall;
  let staffCall;

  async function reset() {
    await pool.query('DELETE FROM public_health_pay_periods');
    await pool.query('DELETE FROM public_health_registration_targets');
    await pool.query('DELETE FROM public_health_sessions');
    await pool.query('DELETE FROM public_health_programmes');
    await pool.query('DELETE FROM public_health_participants');
    await pool.query('UPDATE public_health_tiers SET monthly_amount = 0, phase_weeks = 12, attendance_percent = 100');
    await pool.query('UPDATE public_health_settings SET department_code = NULL WHERE id = TRUE');
    await pool.query("DELETE FROM batch_reviews WHERE batch_id IN (SELECT batch_id FROM batch_archives WHERE workflow_type = 'public_health')");
    await pool.query("DELETE FROM batch_archives WHERE workflow_type = 'public_health'");
  }

  /** Registers a participant and puts them straight at `level`, as someone registered before Level 0 began. */
  async function addParticipant({ level = 'LV1', ...fields } = {}) {
    const res = await officerCall('POST', '/participants', {
      full_name: 'Test Participant', bank_bsb: '064-000', bank_account: '12345678', ...fields,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    await pool.query('UPDATE public_health_participant_levels SET level = $2 WHERE participant_id = $1 AND effective_to IS NULL', [res.json.id, level]);
    return { ...res.json, current_level: level };
  }

  async function addProgramme(name = 'Walking group', fields = {}) {
    const res = await officerCall('POST', '/programmes', { name, ...fields });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  }

  async function openSession(programmeId, heldOn = today, call = staffCall) {
    const res = await call('POST', '/sessions', { programme_id: programmeId, held_on: heldOn });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  }

  const scan = (sessionId, card, call = staffCall) => call('POST', `/sessions/${sessionId}/attendance`, { card });
  const byName = (sessionId, participantId, call = staffCall) => call('POST', `/sessions/${sessionId}/attendance`, { participant_id: participantId });
  const summaryOf = async (id, call = officerCall) => (await call('GET', '/participants')).json.find((p) => p.id === id);
  /** Puts a participant at their current level since `days` ago. */
  const levelSince = (participantId, days) => pool.query(
    "UPDATE public_health_participant_levels SET effective_from = NOW() - make_interval(days => $2) WHERE participant_id = $1 AND effective_to IS NULL",
    [participantId, days]);

  before(async () => {
    pool = await connectTestDatabase();
    ({ purgeHealthAudit } = await import('../db.js'));
    prepareRoutes();
    const { default: router } = await import('./public-health.js');
    const { default: portalRouter } = await import('./fit-for-duty-portal.js');
    app = await startApp({ '/api/public-health': router, '/api/fit-for-duty-portal': portalRouter });
    officer = await createAccount(pool, 'ffd-officer@test', { role: 'public_health', capabilities: ['public_health_manage'] });
    staff = await createAccount(pool, 'ffd-staff@test', { role: 'public_health', capabilities: ['public_health_edit'] });
    officerCall = as(officer);
    staffCall = as(staff);
    today = (await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date::text AS d")).rows[0].d;
    daysAgo = async (n) => (await pool.query(`SELECT ((NOW() AT TIME ZONE 'Pacific/Nauru')::date - $1::int)::text AS d`, [n])).rows[0].d;
  });
  after(async () => {
    await reset();
    await app?.close();
    await pool?.end();
  });
  beforeEach(reset);

  test('the officer sets up programmes; attendance staff can only read them', async () => {
    const walking = await addProgramme('Walking group', { schedule: 'Mon & Thu 5 pm', location: 'Oval', points: 2 });
    assert.deepEqual([walking.points, walking.active, walking.sessions_held], [2, true, 0]);
    assert.equal((await officerCall('POST', '/programmes', { name: 'walking GROUP' })).status, 409, 'names are unique, whatever the case');
    assert.equal((await officerCall('POST', '/programmes', { name: 'Zumba', points: 11 })).status, 422);
    assert.equal((await staffCall('POST', '/programmes', { name: 'Zumba' })).status, 403);
    assert.equal((await staffCall('GET', '/programmes')).json.length, 1);

    const edited = await officerCall('PATCH', `/programmes/${walking.id}`, { points: 1, active: false });
    assert.deepEqual([edited.json.points, edited.json.active], [1, false]);
    assert.ok(await lastAudit(pool, 'public_health.programme.updated', walking.id));
    assert.equal((await staffCall('PATCH', `/programmes/${walking.id}`, { active: true })).status, 403);
    assert.equal((await staffCall('POST', '/sessions', { programme_id: walking.id })).status, 400, 'a programme no longer running opens no sessions');
  });

  test('scanning a card records attendance once, and says so the second time', async () => {
    const p = await addParticipant({ full_name: 'Mere Scan' });
    assert.match(p.card, /^FFD-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    const session = await openSession((await addProgramme()).id);

    const first = await scan(session.id, p.card);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(first.json.result, 'recorded');
    assert.equal(first.json.participant.full_name, 'Mere Scan');
    assert.equal(first.json.participant.phase.attended, 1);
    assert.equal('bank_account' in first.json.participant, false);
    assert.equal(first.json.attended, 1);
    assert.equal(first.json.entry.method, 'scan');
    assert.equal('session' in first.json, false, 'the reply leaves the register out');
    assert.ok(await lastAudit(pool, 'public_health.attendance.recorded', p.id));

    const again = await scan(session.id, p.card.toLowerCase().replace(/-/g, ' '));
    assert.equal(again.status, 200);
    assert.equal(again.json.result, 'already');
    assert.ok(again.json.recorded_at);
    assert.equal(again.json.attended, 1);
  });

  test('the door gets a light list of who can be checked in, with their cards', async () => {
    const [here, gone] = [await addParticipant({ full_name: 'At The Door' }), await addParticipant({ full_name: 'Not Here' })];
    await pool.query("UPDATE public_health_participants SET status = 'inactive' WHERE id = $1", [gone.id]);
    const list = await staffCall('GET', '/check-in/participants');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.map((p) => p.full_name), ['At The Door']);
    assert.deepEqual(Object.keys(list.json[0]).sort(), ['card', 'current_level', 'department_label', 'external_ref', 'full_name', 'id',
      'participant_code', 'participant_no', 'phone', 'status', 'village', 'workplace']);
    assert.equal(list.json[0].card, here.card);
  });

  test('every device keeps up with the register from what changed since it last asked', async () => {
    const [a, b] = [await addParticipant({ full_name: 'First Door' }), await addParticipant({ full_name: 'Second Door' })];
    const session = await openSession((await addProgramme()).id);
    await scan(session.id, a.card);
    const first = await staffCall('GET', `/sessions/${session.id}/changes?since=${encodeURIComponent(new Date(Date.now() - 60000).toISOString())}`);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual([first.json.attended, first.json.checked_out, first.json.attendance.map((r) => r.full_name)], [1, 0, ['First Door']]);
    await scan(session.id, b.card, officerCall);
    const next = await staffCall('GET', `/sessions/${session.id}/changes?since=${encodeURIComponent(new Date(first.json.now).toISOString())}`);
    assert.deepEqual([next.json.attended, next.json.attendance.map((r) => r.full_name)], [2, ['Second Door']]);
    assert.equal((await staffCall('GET', `/sessions/${session.id}/changes`)).status, 422);
    assert.equal((await staffCall('GET', `/sessions/${randomUUID()}/changes?since=${encodeURIComponent(first.json.now)}`)).status, 404);
  });

  test('a scan kept on a phone while offline is recorded at the time it was made, if that was on the session day', async () => {
    const [early, odd] = [await addParticipant({ full_name: 'Offline Early' }), await addParticipant({ full_name: 'Offline Odd' })];
    const session = await openSession((await addProgramme()).id);
    const { rows: [{ at }] } = await pool.query("SELECT GREATEST(NOW() - interval '10 minutes', ((NOW() AT TIME ZONE 'Pacific/Nauru')::date::timestamp AT TIME ZONE 'Pacific/Nauru')) AS at");
    const kept = await staffCall('POST', `/sessions/${session.id}/attendance`, { card: early.card, scanned_at: at.toISOString() });
    assert.equal(kept.status, 201, JSON.stringify(kept.json));
    assert.equal(new Date(kept.json.entry.recorded_at).getTime(), at.getTime());
    assert.deepEqual((await lastAudit(pool, 'public_health.attendance.recorded', early.id)).metadata, { source: 'offline' });
    const future = await staffCall('POST', `/sessions/${session.id}/attendance`, { card: odd.card, scanned_at: '2999-01-01T00:00:00Z' });
    assert.ok(new Date(future.json.entry.recorded_at) <= new Date(), 'a time that cannot be right becomes now');
  });

  test('a programme can use check-out: the next scan checks someone out', async () => {
    const plain = await openSession((await addProgramme('Stretch class')).id);
    assert.equal(plain.checkout, false);
    const walking = await addProgramme('Long walk', { checkout: true });
    assert.equal(walking.checkout, true);
    const [walker, other] = [await addParticipant({ full_name: 'Walker' }), await addParticipant({ full_name: 'Other Walker' })];
    await levelSince(walker.id, 3);
    const session = await openSession(walking.id);
    assert.equal(session.checkout, true);
    assert.equal((await scan(session.id, walker.card)).json.result, 'recorded');
    assert.equal((await summaryOf(walker.id)).phase.attended, 1, 'attendance counts at check-in');
    await scan(session.id, other.card);

    const out = await byName(session.id, walker.id);
    assert.equal(out.json.result, 'checked_out');
    assert.ok(out.json.entry.checked_out_at);
    assert.deepEqual([out.json.attended, out.json.checked_out], [2, 1]);
    assert.ok(await lastAudit(pool, 'public_health.attendance.checked_out', walker.id));
    assert.equal((await scan(session.id, walker.card)).json.result, 'already');

    // Changing the programme changes only sessions opened after.
    const changed = await officerCall('PATCH', `/programmes/${walking.id}`, { checkout: false });
    assert.equal(changed.json.checkout, false);
    assert.equal((await staffCall('GET', `/sessions/${session.id}`)).json.checkout, true);
  });

  test('officers record approved absences and medical exemptions; sessions missed inside them count neither for nor against level progress', async () => {
    await pool.query("UPDATE public_health_tiers SET monthly_amount = 100 WHERE code = 'LV1'");
    const away = await addParticipant({ full_name: 'Away Sick' });
    const there = await addParticipant({ full_name: 'Always Here' });
    await levelSince(away.id, 10);
    const session = await openSession((await addProgramme()).id, await daysAgo(3));
    await byName(session.id, there.id);
    assert.deepEqual(((s) => [s.phase.held, s.phase.on_track, s.not_attending])(await summaryOf(away.id)), [1, false, true]);

    const absence = { kind: 'medical', starts_on: await daysAgo(5), ends_on: await daysAgo(1), reason: 'Doctor\'s certificate' };
    assert.equal((await staffCall('POST', `/participants/${away.id}/absences`, absence)).status, 403);
    assert.equal((await officerCall('POST', `/participants/${away.id}/absences`, { ...absence, kind: 'holiday' })).status, 422);
    assert.equal((await officerCall('POST', `/participants/${away.id}/absences`, { ...absence, ends_on: await daysAgo(6) })).status, 400);
    assert.equal((await officerCall('POST', `/participants/${randomUUID()}/absences`, absence)).status, 404);
    const saved = await officerCall('POST', `/participants/${away.id}/absences`, absence);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.absences.map((a) => [a.kind, a.reason, a.approved_by]), [['medical', 'Doctor\'s certificate', 'ffd-officer@test']]);
    assert.deepEqual([saved.json.phase.held, saved.json.phase.excused, saved.json.phase.on_track, saved.json.not_attending], [0, 1, true, false]);
    assert.deepEqual(saved.json.phase_missed, []);
    assert.equal('reason' in (await staffCall('GET', `/participants/${away.id}`)).json.absences[0], false, 'the reason is for officers');
    assert.deepEqual((await lastAudit(pool, 'public_health.absence.recorded', away.id)).after.reason, 'Doctor\'s certificate');

    const period = (await officerCall('POST', '/pay-periods', { paid_date: today })).json;
    const entries = (await officerCall('GET', `/pay-periods/${period.id}`)).json.entries;
    assert.deepEqual(entries.map((e) => [e.full_name, e.active]).sort(), [['Always Here', true], ['Away Sick', false]], 'pay is unchanged');

    const removed = await officerCall('DELETE', `/participants/${away.id}/absences/${saved.json.absences[0].id}`);
    assert.deepEqual([removed.json.absences, removed.json.phase.held], [[], 1]);
    assert.ok(await lastAudit(pool, 'public_health.absence.removed', away.id));
    assert.equal((await officerCall('DELETE', `/participants/${away.id}/absences/${saved.json.absences[0].id}`)).status, 404);
  });

  test('concurrent participant deletion and check-in preserve whichever write commits first', async () => {
    const participant = await addParticipant({ full_name: 'Check-in and deletion' });
    const session = await openSession((await addProgramme()).id);
    const [checkIn, deletion] = await Promise.all([
      byName(session.id, participant.id),
      officerCall('DELETE', `/participants/${participant.id}/registration`),
    ]);
    if (checkIn.status === 201) {
      assert.equal(deletion.status, 409);
      assert.match(deletion.json.message, /attendance records/);
      assert.equal((await officerCall('GET', `/sessions/${session.id}`)).json.attended, 1);
    } else {
      assert.equal(checkIn.status, 404);
      assert.equal(deletion.status, 204);
      assert.equal((await officerCall('GET', `/sessions/${session.id}`)).json.attended, 0);
    }
  });

  test('a paper register records eligible people once, retaining existing scans and recording who entered it', async () => {
    const existing = await addParticipant({ full_name: 'Existing Scanner' });
    const added = await addParticipant({ full_name: 'From Paper' });
    const inactive = await addParticipant({ full_name: 'Inactive Participant' });
    await officerCall('DELETE', '/participants/' + inactive.id);
    const session = await openSession((await addProgramme()).id);
    assert.equal((await scan(session.id, existing.card)).status, 201);

    const path = '/sessions/' + session.id + '/attendance/bulk';
    const participant_ids = [existing.id, added.id.toUpperCase(), inactive.id, randomUUID(), added.id];
    const result = await staffCall('POST', path, { participant_ids });
    assert.equal(result.status, 201, JSON.stringify(result.json));
    assert.deepEqual([result.json.recorded, result.json.already, result.json.unavailable], [1, 1, 2]);
    assert.equal(result.json.session.attended, 2);
    assert.equal(result.json.session.attendance.find((a) => a.participant_id === existing.id).method, 'scan');
    assert.equal(result.json.session.attendance.find((a) => a.participant_id === added.id).method, 'name');
    assert.equal(JSON.stringify(result.json).includes('bank_account'), false);
    const audit = await lastAudit(pool, 'public_health.attendance.recorded', added.id);
    assert.equal(audit.actor_id, staff.reviewer.id);
    assert.equal(audit.metadata.source, 'paper_register');
    assert.equal(audit.after.session_id, session.id);

    const retry = await staffCall('POST', path, { participant_ids });
    assert.deepEqual([retry.status, retry.json.recorded, retry.json.already, retry.json.unavailable], [200, 0, 2, 2]);
    assert.equal((await lastAudit(pool, 'public_health.attendance.recorded', added.id)).id, audit.id);
    assert.equal((await staffCall('POST', path, { participant_ids: [added.id, 'invalid'] })).status, 422);
  });

  test('overlapping paper register saves do not duplicate attendance or audit events', async () => {
    const first = await addParticipant({ full_name: 'First' });
    const second = await addParticipant({ full_name: 'Second' });
    const session = await openSession((await addProgramme()).id);
    const path = '/sessions/' + session.id + '/attendance/bulk';
    const results = await Promise.all([
      staffCall('POST', path, { participant_ids: [first.id, second.id] }),
      officerCall('POST', path, { participant_ids: [second.id, first.id] }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 201]);
    assert.deepEqual(results.map((r) => r.json.recorded).sort(), [0, 2]);
    const { rows: [{ n }] } = await pool.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'public_health.attendance.recorded' AND after->>'session_id' = $1",
      [session.id]
    );
    assert.equal(n, 2);
  });

  test('the dashboard counts registrations and unique attendees by date and groups divisions under their department', async () => {
    const { rows: [head, branch] } = await pool.query(
      "INSERT INTO department_profiles (department_code, division_code, name) VALUES ('84', '00', 'Report Department'), ('84', '31', 'Report Branch') RETURNING id"
    );
    const from = await daysAgo(9);
    const to = await daysAgo(2);
    const earlier = await daysAgo(10);
    const watching = await addParticipant({ full_name: 'New Enrollee', enrolled_on: from, department_profile_id: branch.id });
    const returning = await addParticipant({ full_name: 'Returning Enrollee', enrolled_on: earlier, department_profile_id: head.id });
    await addParticipant({ full_name: 'Unassigned Enrollee', enrolled_on: to });
    await addParticipant({ full_name: 'Outside Period', enrolled_on: today, department_profile_id: head.id });

    const programme = await addProgramme();
    const before = await openSession(programme.id, earlier);
    const first = await openSession(programme.id, from);
    const last = await openSession(programme.id, to);
    await openSession(programme.id, await daysAgo(3));
    for (const [session, participant] of [[before, watching], [first, watching], [last, watching], [last, returning]]) {
      assert.equal((await byName(session.id, participant.id)).status, 201);
    }

    const reportPath = '/dashboard?from=' + from + '&to=' + to;
    const report = await staffCall('GET', reportPath);
    assert.equal(report.status, 200, JSON.stringify(report.json));
    assert.deepEqual(report.json.totals, { registered: 2, attended: 2, check_ins: 3, sessions: 2 });
    const row = report.json.departments.find((d) => d.department_code === '84');
    assert.deepEqual(row, { department_code: '84', department_name: 'Report Department', target: null, registered: 1, attended: 2, check_ins: 3, active: 3 });
    const unassigned = report.json.departments.find((d) => d.department_code === null);
    assert.deepEqual([unassigned.registered, unassigned.active], [1, 1]);
    assert.deepEqual(report.json.today, {
      target: 640, registered: 4, active: 4, inactive: 0, registration_complete: 0, registration_incomplete: 4,
      screened: null, screening_pending: null, by_level: { LV0: 0, LV1: 4, LV2: 0, LV3: 0 },
    }, 'today counts everyone, whatever the period; no checklist, no screening counts');
    const monthTotal = (key) => report.json.months.reduce((sum, m) => sum + m[key], 0);
    assert.deepEqual([monthTotal('registered'), monthTotal('attended') >= 2, monthTotal('sessions'), monthTotal('check_ins')], [2, true, 2, 3]);
    assert.match(report.json.months[0].month, /^\d{4}-\d{2}$/);
    assert.equal(JSON.stringify(report.json).includes('New Enrollee'), false);
    assert.equal((await staffCall('GET', '/dashboard?from=' + to + '&to=' + from)).status, 400);
    assert.equal((await staffCall('GET', '/dashboard?from=2026-02-30&to=2026-03-01')).status, 422);

    const targetPath = '/dashboard/targets/84';
    assert.equal((await staffCall('PUT', targetPath, { from, to, target: 12 })).status, 403);
    assert.equal((await officerCall('PUT', targetPath, { from, to, target: 1.5 })).status, 422);
    assert.deepEqual((await officerCall('PUT', targetPath, { from, to, target: 12 })).json, { target: 12 });
    assert.equal((await staffCall('GET', reportPath)).json.departments.find((d) => d.department_code === '84').target, 12);
    assert.equal((await staffCall('GET', '/dashboard?from=' + earlier + '&to=' + to)).json.departments.find((d) => d.department_code === '84').target, null);
    assert.deepEqual((await officerCall('PUT', targetPath, { from, to, target: 0 })).json, { target: 0 });
    assert.equal((await staffCall('GET', reportPath)).json.departments.find((d) => d.department_code === '84').target, 0);
    assert.deepEqual((await officerCall('PUT', targetPath, { from, to, target: null })).json, { target: null });
    const targetAudit = await lastAudit(pool, 'public_health.registration_target.updated', '84');
    assert.deepEqual([targetAudit.metadata.from, targetAudit.metadata.to, targetAudit.after.target], [from, to, null]);
  });

  test('unknown, replaced and inactive cards are refused and record nothing', async () => {
    const p = await addParticipant({ full_name: 'Card Holder' });
    const session = await openSession((await addProgramme()).id);
    assert.equal((await scan(session.id, 'FFD-2222-2222')).status, 404);
    assert.equal((await scan(session.id, 'https://example.com')).status, 400);

    assert.equal((await staffCall('POST', `/participants/${p.id}/card`)).status, 403);
    const reissued = await officerCall('POST', `/participants/${p.id}/card`);
    assert.equal(reissued.status, 200);
    assert.notEqual(reissued.json.card, p.card);
    assert.ok(await lastAudit(pool, 'public_health.card.reissued', p.id));
    assert.equal((await scan(session.id, p.card)).status, 404, 'the old card stops working');
    assert.equal((await scan(session.id, reissued.json.card)).status, 201);

    const other = await addParticipant({ full_name: 'Gone Away' });
    await officerCall('DELETE', `/participants/${other.id}`);
    const inactive = await scan(session.id, other.card);
    assert.equal(inactive.status, 400);
    assert.match(inactive.json.message, /inactive/);
    assert.equal((await staffCall('GET', `/sessions/${session.id}`)).json.attended, 1);
  });

  test('two phones share one register; only an empty session can be deleted', async () => {
    const programme = await addProgramme();
    const a = await openSession(programme.id);
    const b = await openSession(programme.id, today, officerCall);
    assert.equal(a.id, b.id);
    assert.equal((await staffCall('POST', '/sessions', { programme_id: programme.id, held_on: '2999-01-01' })).status, 400);

    const p = await addParticipant();
    assert.equal((await byName(a.id, p.id)).status, 201);
    assert.equal((await staffCall('DELETE', `/sessions/${a.id}`)).status, 400);
    const removed = await staffCall('DELETE', `/sessions/${a.id}/attendance/${p.id}`);
    assert.equal(removed.status, 200);
    assert.equal(removed.json.attended, 0);
    assert.ok(await lastAudit(pool, 'public_health.attendance.removed', p.id));
    assert.equal((await staffCall('DELETE', `/sessions/${a.id}/attendance/${p.id}`)).status, 404);
    assert.equal((await staffCall('DELETE', `/sessions/${a.id}`)).status, 204);
  });

  test('attending every session of a completed phase makes a participant ready to move up', async () => {
    await officerCall('PUT', '/tiers/LV1', { phase_weeks: 1 });
    const walking = await addProgramme('Walking group');
    const cooking = await addProgramme('Cooking class');
    const ana = await addParticipant({ full_name: 'Ana Every' });
    const ben = await addParticipant({ full_name: 'Ben Some' });
    await levelSince(ana.id, 14);
    await levelSince(ben.id, 14);
    // Phase 1 is 14 to 8 days ago, phase 2 the week after, phase 3 began today.
    const s13 = await openSession(walking.id, await daysAgo(13));
    const s10 = await openSession(cooking.id, await daysAgo(10));
    await openSession(cooking.id, await daysAgo(9)); // opened, nobody came: counts against no one
    const s6 = await openSession(walking.id, await daysAgo(6));
    await byName(s13.id, ana.id);
    await byName(s10.id, ana.id);
    await byName(s13.id, ben.id);

    let annie = await summaryOf(ana.id);
    assert.equal(annie.phase.number, 3);
    assert.deepEqual([annie.overall.earned, annie.overall.available], [2, 2], 'points since joining, of those on offer');
    assert.deepEqual(annie.completed_phases.map((p) => [p.held, p.attended, p.met]), [[2, 2, true], [0, 0, false]]);
    assert.equal(annie.ready_level, 'LV2');
    assert.equal((await summaryOf(ben.id)).ready_level, null, 'one of two sessions is not every session');

    // Ben makes every session of the next week; Ana's first phase still stands.
    await byName(s6.id, ben.id);
    assert.equal((await summaryOf(ben.id)).ready_level, 'LV2');
    annie = await summaryOf(ana.id);
    assert.deepEqual(annie.completed_phases.map((p) => [p.held, p.attended, p.met]), [[2, 2, true], [1, 0, false]]);
    assert.equal(annie.ready_level, 'LV2');

    const record = (await staffCall('GET', `/participants/${ana.id}`)).json;
    assert.deepEqual(record.attendance.map((a) => a.programme), ['Cooking class', 'Walking group']);

    const moved = await officerCall('PATCH', `/participants/${ana.id}/level`, { level: 'LV2', reason: 'Every session of phase 1' });
    assert.equal(moved.json.current_level, 'LV2');
    assert.equal(moved.json.ready_level, null, 'moving up starts the phases again');
    assert.deepEqual([moved.json.phase.number, moved.json.phase.start], [1, today]);

    // Moving several up at once: each to their own next level, with the phase they met.
    const bulk = await officerCall('POST', '/participants/move-up', { participant_ids: [ana.id, ben.id] });
    assert.deepEqual(bulk.json, { moved: 1, skipped: 1 });
    const benNow = (await officerCall('GET', `/participants/${ben.id}`)).json;
    assert.equal(benNow.current_level, 'LV2');
    assert.equal(benNow.level_history[0].notes, 'Attended 1 of 1 sessions in phase 2');
  });

  test('the sessions missed this phase are listed on the record', async () => {
    const walking = await addProgramme('Walking group');
    const p = await addParticipant({ full_name: 'Sometimes There' });
    const other = await addParticipant({ full_name: 'Always There' });
    await levelSince(p.id, 10);
    const s1 = await openSession(walking.id, await daysAgo(5));
    const s2 = await openSession(walking.id, await daysAgo(2));
    await byName(s1.id, p.id);
    await byName(s1.id, other.id);
    await byName(s2.id, other.id);
    const record = (await officerCall('GET', `/participants/${p.id}`)).json;
    assert.deepEqual([record.phase.held, record.phase.attended, record.phase.on_track], [2, 1, false]);
    assert.deepEqual(record.phase_missed.map((m) => [m.programme, m.held_on]), [['Walking group', await daysAgo(2)]]);
  });

  test('a pay run leaves out anyone who came to nothing in the 14 days before, and keeps the officer\'s choice', async () => {
    await pool.query("UPDATE public_health_tiers SET monthly_amount = CASE code WHEN 'LV1' THEN 100 WHEN 'LV2' THEN 150 ELSE monthly_amount END");
    const came = await addParticipant({ full_name: 'A Came' });
    const missed = await addParticipant({ full_name: 'B Missed' });
    const demoted = await addParticipant({ full_name: 'C Demoted', level: 'LV0' });
    const session = await openSession((await addProgramme()).id, await daysAgo(3));
    await byName(session.id, came.id);

    const period = (await officerCall('POST', '/pay-periods', { paid_date: today })).json;
    const rows = async () => Object.fromEntries((await officerCall('GET', `/pay-periods/${period.id}`)).json.entries
      .map((e) => [e.full_name, [e.active, e.no_attendance, e.sessions_attended]]));
    assert.deepEqual(await rows(), {
      'A Came': [true, false, 1], 'B Missed': [false, true, 0], 'C Demoted': [false, true, 0],
    });

    // The officer pays B anyway and leaves A out; updating the draft keeps both choices.
    await officerCall('PUT', `/pay-periods/${period.id}/entries`, {
      entries: [{ participant_id: missed.id, active: true }, { participant_id: came.id, active: false }, { participant_id: demoted.id, active: true }],
    });
    const refreshed = await officerCall('POST', `/pay-periods/${period.id}/refresh`);
    assert.deepEqual(refreshed.json, { paid: 1, total: 100 });
    assert.deepEqual(await rows(), {
      'A Came': [false, false, 1], 'B Missed': [true, true, 0], 'C Demoted': [false, true, 0],
    });

    // With no sessions held in its window, nobody is left out for attendance.
    const later = (await officerCall('POST', '/pay-periods', { paid_date: '2999-01-01' })).json;
    const laterRows = (await officerCall('GET', `/pay-periods/${later.id}`)).json.entries;
    assert.deepEqual(laterRows.filter((e) => e.active).map((e) => e.full_name).sort(), ['A Came', 'B Missed']);
    assert.ok(laterRows.every((e) => !e.no_attendance));
  });

  test('a draft pay run is brought up to date with levels, amounts and new participants', async () => {
    const a = await addParticipant({ full_name: 'Paid A' });
    const b = await addParticipant({ full_name: 'Unticked B' });
    const period = (await officerCall('POST', '/pay-periods', { paid_date: today })).json;
    await officerCall('PUT', `/pay-periods/${period.id}/entries`, { entries: [{ participant_id: b.id, active: false }] });

    await pool.query("UPDATE public_health_tiers SET monthly_amount = CASE code WHEN 'LV1' THEN 100 WHEN 'LV2' THEN 150 ELSE monthly_amount END");
    await officerCall('PATCH', `/participants/${a.id}/level`, { level: 'LV2', reason: 'test' });
    await addParticipant({ full_name: 'Joined C' });

    assert.equal((await staffCall('POST', `/pay-periods/${period.id}/refresh`)).status, 403);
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
    assert.equal((await reopen()).status, 400, 'not once approved');

    await review('rejected', 'Wrong paid date');
    const rejected = await run();
    assert.deepEqual([rejected.status, rejected.review_stage, rejected.review_comments], ['submitted', 'rejected', 'Wrong paid date']);
    const reopened = await reopen();
    assert.equal(reopened.json.status, 'draft');
    assert.ok(await lastAudit(pool, 'public_health.period.reopened', period.id));
  });

  test('Edit staff take attendance and keep participants, but never change levels, pay runs or settings', async () => {
    const p = await addParticipant();
    const seen = await summaryOf(p.id, staffCall);
    assert.equal(seen.full_name, 'Test Participant');
    assert.ok(seen.card);
    assert.equal(seen.bank_account, '12345678', 'Edit enters bank details, so sees them');
    for (const key of ['bank_account_enc', 'card_code']) assert.equal(key in seen, false, key);

    const session = await openSession((await addProgramme()).id);
    assert.equal((await scan(session.id, p.card)).status, 201);

    assert.equal((await staffCall('POST', '/participants', { full_name: 'Entered Here' })).status, 201);
    assert.equal((await staffCall('PATCH', `/participants/${p.id}`, { full_name: 'Changed' })).status, 200);
    assert.equal((await staffCall('PATCH', `/participants/${p.id}/level`, { level: 'LV2', reason: 'x' })).status, 403);
    assert.equal((await staffCall('GET', '/pay-periods')).status, 200, 'pay runs to read');
    assert.equal((await staffCall('POST', '/pay-periods', { paid_date: today })).status, 403);
    assert.equal((await staffCall('GET', '/settings')).status, 403);
    assert.equal((await staffCall('PUT', '/tiers/LV1', { monthly_amount: 1 })).status, 403);
  });

  test('registration sets the details, LV0 and a card; health notes are not kept', async () => {
    const p = (await officerCall('POST', '/participants', {
      full_name: 'Test Participant', date_of_birth: '1985-03-04', sex: 'female', phone: '555 1234', consent_on: today, bank_bsb: '064000',
      bank_account: '12345678', level: 'LV2', health_notes: 'should not be stored',
    })).json;
    assert.equal(p.bank_bsb, '064-000', 'a BSB typed without the dash is stored with it');
    assert.deepEqual([p.current_level, p.enrolled_on, p.card_issued_on], ['LV0', today, today]);
    assert.equal('health_notes' in p, false);

    const edited = await officerCall('PATCH', `/participants/${p.id}`, { external_ref: 'FFD-001', workplace: 'Treasury', phone: '' });
    assert.deepEqual([edited.json.external_ref, edited.json.workplace, edited.json.phone], ['FFD-001', 'Treasury', null]);
    const other = await addParticipant({ full_name: 'Other' });
    assert.equal((await officerCall('PATCH', `/participants/${other.id}`, { external_ref: 'FFD-001' })).status, 409);

    assert.equal((await officerCall('PATCH', `/participants/${p.id}`, { status: 'removed' })).status, 422);
    assert.equal((await officerCall('DELETE', `/participants/${p.id}`)).status, 204);
    assert.equal((await officerCall('PATCH', `/participants/${p.id}`, { status: 'active' })).json.status, 'active');
  });

  test('deleting the login of whoever took attendance keeps the records', async () => {
    const temp = await createAccount(pool, 'ffd-temp@test', { role: 'public_health', capabilities: ['public_health_manage'] });
    const call = as(temp);
    const p = (await call('POST', '/participants', { full_name: 'Kept Record' })).json;
    const programme = (await call('POST', '/programmes', { name: 'Kept programme' })).json;
    const session = await openSession(programme.id, today, call);
    await scan(session.id, p.card, call);
    await call('PATCH', `/participants/${p.id}/level`, { level: 'LV0', reason: 'test' });
    await call('POST', '/pay-periods', { paid_date: today });

    await pool.query('DELETE FROM reviewers WHERE id = $1', [temp.reviewer.id]);
    const record = (await officerCall('GET', `/participants/${p.id}`)).json;
    assert.equal(record.attendance.length, 1);
    assert.equal(record.attendance[0].recorded_by, null);
    assert.equal(record.level_history.length, 2);
  });

  test('the officer sets the department code; staff cannot', async () => {
    assert.equal((await officerCall('GET', '/settings')).json.department_code, null);
    assert.equal((await officerCall('PUT', '/settings', { department_code: '7' })).status, 422);
    const saved = await officerCall('PUT', '/settings', { department_code: '42' });
    assert.equal(saved.json.department_code, '42');
    const audit = await lastAudit(pool, 'public_health.settings.updated', 'programme');
    assert.deepEqual(audit.after, { department_code: '42' });
    assert.equal((await staffCall('PUT', '/settings', { department_code: '11' })).status, 403);
    assert.equal((await officerCall('PUT', '/settings', { department_code: '' })).json.department_code, null, 'clearing it');
  });

  test('each level has its own phase length and attendance share, set by officers', async () => {
    const tiers = (await officerCall('GET', '/tiers')).json;
    assert.deepEqual(tiers.map((t) => [t.code, t.phase_weeks, t.attendance_percent]), [['LV0', 12, 100], ['LV1', 12, 100], ['LV2', 12, 100], ['LV3', 12, 100]]);
    assert.equal((await officerCall('PUT', '/tiers/LV2', { phase_weeks: 0 })).status, 422);
    assert.equal((await officerCall('PUT', '/tiers/LV2', { attendance_percent: 101 })).status, 422);
    assert.equal((await officerCall('PUT', '/tiers/LV0', { monthly_amount: 5 })).status, 400);
    assert.equal((await staffCall('PUT', '/tiers/LV2', { phase_weeks: 6 })).status, 403);
    const saved = await officerCall('PUT', '/tiers/LV2', { phase_weeks: 6, attendance_percent: 80 });
    assert.deepEqual([saved.json.phase_weeks, saved.json.attendance_percent, Number(saved.json.monthly_amount)], [6, 80, 0]);
    assert.deepEqual((await lastAudit(pool, 'public_health.tier.updated', 'LV2')).after, { phase_weeks: 6, attendance_percent: 80 });
    const p = await addParticipant({ full_name: 'Second Level', level: 'LV2' });
    await levelSince(p.id, 50);
    const summary = await summaryOf(p.id);
    assert.deepEqual([summary.phase.number, summary.phase.percent], [2, 80], 'a 6-week phase at LV2');
  });

  test('the programme funding reference is editable only by officers and must fit the debit line', async () => {
    assert.equal((await staffCall('PUT', '/settings', { funding_account_reference: 'REF' })).status, 403);
    assert.equal((await officerCall('PUT', '/settings', { funding_account_reference: 'X'.repeat(19) })).status, 422);
    assert.equal((await officerCall('PUT', '/settings', { funding_account_reference: 'FÍT FOR DUTY' })).status, 422);
    try {
      const previous = (await officerCall('GET', '/settings')).json;
      const saved = await officerCall('PUT', '/settings', { funding_account_reference: '  FIT4DUTY-HEALTH  ' });
      assert.equal(saved.status, 200);
      assert.equal(saved.json.funding_account_reference, 'FIT4DUTY-HEALTH');
      assert.equal(saved.json.department_code, previous.department_code);
      assert.equal(saved.json.phase_weeks, previous.phase_weeks);
      assert.equal((await officerCall('GET', '/settings')).json.funding_account_reference, 'FIT4DUTY-HEALTH');
    } finally {
      assert.equal((await officerCall('PUT', '/settings', { funding_account_reference: null })).json.funding_account_reference, null);
    }
  });

  test('the health records are gone, and the audit log keeps no health values', async () => {
    const { rows: [gone] } = await pool.query(`SELECT to_regclass('public_health_kpis') AS kpis, to_regclass('public_health_assessments') AS checks,
      to_regclass('public_health_goals') AS goals,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'public_health_participants' AND column_name = 'health_notes') AS notes`);
    assert.deepEqual(gone, { kpis: null, checks: null, goals: null, notes: false });

    const id = randomUUID();
    await pool.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, before, after) VALUES
         ('public_health.assessment.recorded', 'public_health_participant', $1, NULL, '{"values": {"weight": 80}}'),
         ('public_health.goal.set', 'public_health_participant', $1, NULL, '{"target_value": 90}'),
         ('public_health.participant.updated', 'public_health_participant', $1, '{"health_notes": "asthma", "phone": "1"}', '{"health_notes": null, "phone": "2"}'),
         ('public_health.participant.updated', 'public_health_participant', $1, '{"phone": "2"}', '{"phone": "3"}')`,
      [id]
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      assert.equal(await purgeHealthAudit(client), 3);
      assert.equal(await purgeHealthAudit(client), 0, 'nothing left the second time');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const { rows } = await pool.query('SELECT action, before, after, metadata FROM audit_log WHERE entity_id = $1 ORDER BY id', [id]);
    assert.deepEqual(rows.map((r) => [r.action, r.before, r.after]), [
      ['public_health.assessment.recorded', null, null],
      ['public_health.goal.set', null, null],
      ['public_health.participant.updated', { phone: '1' }, { phone: '2' }],
      ['public_health.participant.updated', { phone: '2' }, { phone: '3' }],
    ]);
    assert.equal(rows[0].metadata.health_values_removed, true);
    assert.equal((await lastAudit(pool, 'public_health.health_records.purged', 'programme')).metadata.entries, 3);
    await assert.rejects(pool.query('UPDATE audit_log SET after = NULL WHERE entity_id = $1', [id]), /append-only/, 'the log is append-only again');
  });

  describe('IDs, departments and the participant portal', () => {
    let department;

    /** A call to the participant portal, signed in with `cookie` when given. */
    const portal = (method, path, body, cookie) =>
      app.call(method, `/api/fit-for-duty-portal${path}`, { body, headers: cookie ? { cookie } : {} });
    const signIn = async (id, password) => {
      const res = await portal('POST', '/login', { participant_id: id, password });
      return { ...res, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
    };
    /** Issues a temporary password and swaps it for the participant's own. */
    async function readyPortal(participant, own = 'my own password 1') {
      const issued = (await officerCall('POST', `/participants/${participant.id}/sign-in`)).json;
      const first = await signIn(participant.participant_code, issued.temporary_password);
      await portal('POST', '/password', { current_password: issued.temporary_password, new_password: own }, first.cookie);
      return { own, cookie: first.cookie };
    }

    before(async () => {
      ({ rows: [department] } = await pool.query(
        `INSERT INTO department_profiles (department_code, division_code, name) VALUES ('77', '00', 'Test Department')
         ON CONFLICT (department_code, division_code) DO UPDATE SET name = EXCLUDED.name RETURNING *`));
    });
    after(async () => {
      await pool.query('DELETE FROM public_health_participants');
      await pool.query('DELETE FROM department_profiles WHERE id = $1', [department.id]);
    });

    test('participants are numbered FFD-0001 onwards, in the order they register', async () => {
      const a = await addParticipant({ full_name: 'First In' });
      const b = await addParticipant({ full_name: 'Second In' });
      assert.match(a.participant_code, /^FFD-\d{4,}$/);
      assert.equal(b.participant_no, a.participant_no + 1);
      const session = await openSession((await addProgramme()).id);
      const scanned = await scan(session.id, b.card);
      assert.equal(scanned.json.participant.participant_code, b.participant_code);
      assert.equal(scanned.json.entry.participant_code, b.participant_code);
    });

    test('a department comes from Department Heads, by choice or by code on import', async () => {
      const p = await addParticipant({ department_profile_id: department.id });
      assert.equal(p.department_label, '77 · Test Department');
      assert.equal((await officerCall('POST', '/participants', { full_name: 'Bad Dept', department_profile_id: randomUUID() })).status, 400);
      const imported = await officerCall('POST', '/participants/import', { participants: [{ full_name: 'Imported Person', department_code: '77' }] });
      assert.equal(imported.status, 201);
      const row = (await officerCall('GET', '/participants')).json.find((x) => x.full_name === 'Imported Person');
      assert.equal(row.department_label, '77 · Test Department');
    });

    test('a participant signs in with a temporary password and must choose their own before seeing anything', async () => {
      const p = await addParticipant({ full_name: 'Portal Person', bank_account: '123456789', department_profile_id: department.id });
      assert.equal(p.portal, null);
      assert.equal((await staffCall('POST', `/participants/${p.id}/sign-in`)).status, 403);
      const issued = await officerCall('POST', `/participants/${p.id}/sign-in`);
      assert.equal(issued.status, 200);
      assert.equal(issued.json.participant_code, p.participant_code);
      assert.match(issued.json.temporary_password, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
      assert.ok(await lastAudit(pool, 'public_health.portal.issued', p.id));
      assert.equal((await summaryOf(p.id)).portal, 'temporary');
      const viewer = await createAccount(pool, 'ffd-portal-viewer@test', { role: 'public_health', capabilities: ['public_health_view'] });
      assert.equal('portal' in (await summaryOf(p.id, as(viewer))), false, 'View does not see sign-in details');

      assert.equal((await signIn(p.participant_code, 'not the password')).status, 401);
      const typed = issued.json.temporary_password.toLowerCase().replace(/-/g, '');
      const first = await signIn(`ffd ${p.participant_no}`, typed);
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.deepEqual(first.json, { must_change_password: true });
      assert.match(first.cookie, /^ffd_portal=[a-f0-9]{64}$/);

      const blocked = await portal('GET', '/me', null, first.cookie);
      assert.deepEqual([blocked.status, blocked.json.code], [403, 'PASSWORD_CHANGE_REQUIRED']);
      const temp = issued.json.temporary_password;
      assert.equal((await portal('POST', '/password', { current_password: temp, new_password: 'short' }, first.cookie)).status, 422);
      assert.equal((await portal('POST', '/password', { current_password: 'wrong wrong wrong', new_password: 'my own password 1' }, first.cookie)).status, 400);
      assert.equal((await portal('POST', '/password', { current_password: temp, new_password: temp }, first.cookie)).status, 400);
      assert.equal((await portal('POST', '/password', { current_password: temp, new_password: 'my own password 1' }, first.cookie)).status, 204);
      assert.ok(await lastAudit(pool, 'public_health.portal.password_changed', p.id));

      const session = await openSession((await addProgramme()).id);
      await scan(session.id, p.card);
      const me = await portal('GET', '/me', null, first.cookie);
      assert.equal(me.status, 200, JSON.stringify(me.json));
      assert.deepEqual([me.json.full_name, me.json.participant_code, me.json.card, me.json.department_label, me.json.phase.attended],
        ['Portal Person', p.participant_code, p.card, '77 · Test Department', 1]);
      assert.equal(me.json.bank_account_masked, '••••789');
      for (const key of ['bank_account', 'bank_account_name', 'external_ref', 'date_of_birth', 'portal']) assert.equal(key in me.json, false, key);
      assert.deepEqual(Object.keys(me.json.attendance[0]).sort(), ['held_on', 'points', 'programme']);
      assert.equal((await summaryOf(p.id)).portal, 'active');

      assert.equal((await signIn(p.participant_code, temp)).status, 401, 'the temporary password is gone');
      assert.equal((await signIn(p.participant_code, 'my own password 1')).status, 200);
    });

    test('five wrong passwords lock the sign-in; the officer\'s reset clears it and signs everyone out', async () => {
      const p = await addParticipant({ full_name: 'Locked Out' });
      const { own, cookie } = await readyPortal(p);
      for (let i = 0; i < 5; i += 1) assert.equal((await signIn(p.participant_code, 'guess guess guess')).status, 401);
      assert.equal((await signIn(p.participant_code, own)).status, 429, 'even the right password waits out the lock');

      const reset = await officerCall('POST', `/participants/${p.id}/sign-in`);
      assert.ok(await lastAudit(pool, 'public_health.portal.reset', p.id));
      assert.equal((await portal('GET', '/me', null, cookie)).status, 401, 'the old session ended');
      assert.equal((await signIn(p.participant_code, own)).status, 401, 'the old password no longer works');
      assert.equal((await signIn(p.participant_code, reset.json.temporary_password)).status, 200);
    });

    test('a portal session opens nothing else, ends at sign-out, and stops when the participant is deactivated', async () => {
      const p = await addParticipant({ full_name: 'Only Mine' });
      const { own, cookie } = await readyPortal(p);
      const unknown = await signIn('FFD-999999', own);
      assert.deepEqual([unknown.status, unknown.json.message], [401, 'Participant ID or password is incorrect.']);
      assert.equal((await app.call('GET', '/api/public-health/participants', { headers: { cookie } })).status, 401);
      assert.equal((await portal('GET', '/me')).status, 401, 'no cookie, no record');

      const other = await signIn(p.participant_code, own);
      assert.equal((await portal('POST', '/logout', null, other.cookie)).status, 204);
      assert.equal((await portal('GET', '/me', null, other.cookie)).status, 401);
      assert.equal((await portal('GET', '/me', null, cookie)).status, 200, 'signing out on one device leaves the other');

      await officerCall('DELETE', `/participants/${p.id}`);
      assert.equal((await portal('GET', '/me', null, cookie)).status, 401);
      assert.equal((await signIn(p.participant_code, own)).status, 401);
      assert.equal((await officerCall('POST', `/participants/${p.id}/sign-in`)).status, 400);
    });
  });
});
