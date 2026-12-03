/**
 * What an account can do is exactly what the account page shows: its ticked
 * capabilities plus its active Leave HR scopes. Neither the role nor the
 * reviewers.permissions column adds or removes anything, and the one-time
 * migration that retired those moved every existing account across without
 * changing its access.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, describe } from 'node:test';
import { connectTestDatabase, nominateApprover, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';

describe('account access has one source', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let admin;
  const unique = (label) => `${label}-${randomUUID().slice(0, 8)}@example.test`;

  before(async () => {
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: adminRouter } = await import('./admin.js');
    const { default: authRouter } = await import('./auth.js');
    app = await startApp({ '/api': adminRouter, '/api/auth': authRouter });
    admin = await createAccount(pool, unique('access-admin'), { role: 'admin' });
  });
  after(async () => {
    await app?.close();
    await pool?.end();
  });

  const me = async (account) => (await app.call('GET', '/api/auth/me', { token: account.token })).json;
  const permissionsOf = async (account) => {
    const body = await me(account);
    return (body.reviewer || body).permissions;
  };
  const edit = (id, body) => app.call('PUT', `/api/reviewers/${id}`, { token: admin.token, body });
  const explicit = async (id) => (await pool.query(
    'SELECT capability FROM reviewer_capabilities WHERE reviewer_id = $1 ORDER BY capability', [id])).rows.map((r) => r.capability);

  test('the permissions column no longer grants or denies access', async () => {
    const person = await createAccount(pool, unique('hidden'), { capabilities: ['aba_access', 'hr_access'] });
    await pool.query(`UPDATE reviewers SET permissions = $2::jsonb WHERE id = $1`,
      [person.reviewer.id, JSON.stringify({ review_aba: true, hr_admin: true, admin: true, aba_access: false })]);
    const permissions = await permissionsOf(person);
    assert.equal(permissions.review_aba, undefined);
    assert.equal(permissions.hr_admin, undefined);
    assert.equal(permissions.admin, undefined);
    assert.equal(permissions.aba_access, true, 'a stored denial no longer cancels a tick');
  });

  test('a role adds nothing beyond its ticks; administration comes from the Administrator role only', async () => {
    const reviewer = await createAccount(pool, unique('bare-reviewer'), { role: 'reviewer' });
    const bare = await permissionsOf(reviewer);
    for (const key of ['review_aba', 'submit_aba']) assert.equal(bare[key], undefined, key);
    assert.equal(bare.notify_aba_submissions, true, 'notification preferences still default on for reviewers');

    const administrator = await createAccount(pool, unique('bare-admin'), { role: 'admin' });
    const adminPermissions = await permissionsOf(administrator);
    assert.equal(adminPermissions.admin, true);
    assert.equal(adminPermissions.hr_admin, undefined, 'Leave administration is a tick, not part of the role');
    assert.equal(adminPermissions.hr_evidence_read, undefined, 'medical evidence is not part of the role');

    const user = await createAccount(pool, unique('ticked-admin'), { departmentCode: '12' });
    await pool.query("INSERT INTO reviewer_capabilities (reviewer_id, capability) VALUES ($1, 'admin')", [user.reviewer.id]);
    assert.equal((await permissionsOf(user)).admin, undefined, 'a stray admin grant does nothing without the role');
  });

  test('demoting a reviewer and clearing the ticks removes review access', async () => {
    const person = await createAccount(pool, unique('demote'), { role: 'reviewer', capabilities: ['aba_access', 'review_aba'] });
    assert.equal((await permissionsOf(person)).review_aba, true);
    const res = await edit(person.reviewer.id, { role: 'user', department_code: '12', capabilities: ['aba_access'] });
    assert.equal(res.status, 200);
    assert.equal((await permissionsOf(person)).review_aba, undefined);
    assert.equal(res.json.reviewer.permissions.review_aba, undefined, 'the page is shown the same answer');
  });

  test('the API accepts only notification preferences in permissions, and full administration is not a tick', async () => {
    const person = await createAccount(pool, unique('prefs'), { role: 'reviewer' });
    const refused = await edit(person.reviewer.id, { permissions: { hr_admin: true } });
    assert.equal(refused.status, 422);
    assert.match(JSON.stringify(refused.json), /not a notification preference/);
    assert.equal((await edit(person.reviewer.id, { permissions: { notify_aba_submissions: 'yes' } })).status, 422);
    assert.equal((await edit(person.reviewer.id, { permissions: { notify_aba_submissions: false } })).status, 200);
    assert.equal((await permissionsOf(person)).notify_aba_submissions, false);
    assert.equal((await edit(person.reviewer.id, { capabilities: ['admin'] })).status, 422);

    const created = await app.call('POST', '/api/reviewers', {
      token: admin.token, body: { email: unique('created'), role: 'user', department_code: '12', permissions: { review_aba: true } },
    });
    assert.equal(created.status, 400);
  });

  test('a new account without chosen ticks gets its role starting set as ordinary grants', async () => {
    const created = await app.call('POST', '/api/reviewers', { token: admin.token, body: { email: unique('starter'), role: 'reviewer' } });
    assert.equal(created.status, 201);
    assert.deepEqual(await explicit(created.json.reviewer.id),
      ['aba_access', 'public_health_review', 'review_aba']);
  });

  test('approving a signup writes no hidden access', async () => {
    const email = unique('signup');
    const { rows: [request] } = await pool.query(
      `INSERT INTO signup_requests (email, name, password_hash, requested_role, requested_apps, email_verified_at) VALUES ($1, 'Signup Person', 'x', 'reviewer', '{}', NOW()) RETURNING id`, [email]);
    const res = await app.call('POST', `/api/admin/signup-requests/${request.id}/approve`, { token: admin.token, body: {} });
    assert.equal(res.status, 200);
    const { rows: [row] } = await pool.query('SELECT id, permissions FROM reviewers WHERE email = $1', [email]);
    assert.deepEqual(row.permissions, {});
    assert.ok((await explicit(row.id)).includes('review_aba'), 'the role starting set is visible as ticks');
  });

  test('the migration keeps every account access the same, moves denials onto scopes and records each change', async () => {
    const make = async (label, role, permissions, capabilities = [], extra = {}) => {
      const account = await createAccount(pool, unique(label), { role, departmentCode: '12', capabilities, ...extra });
      await pool.query('UPDATE reviewers SET permissions = $2::jsonb WHERE id = $1', [account.reviewer.id, JSON.stringify(permissions)]);
      return account.reviewer.id;
    };
    const reviewer = await make('m-reviewer', 'reviewer', {});
    const user = await make('m-user', 'user', { review_aba: true, submit_aba: false, notify_aba_submissions: true, keep_me: 1 }, ['aba_access']);
    const narrowedAdmin = await make('m-admin', 'admin', { hr_evidence_read: false });
    const strayAdmin = await make('m-stray', 'user', { admin: true }, ['admin', 'aba_access']);
    const inactive = await make('m-inactive', 'user', {}, [], { status: 'inactive' });
    const scoped = await make('m-scoped', 'user', { hr_leave_approve: false });
    const blocked = await make('m-blocked', 'user', { hr_access: false });

    const { rows: [department] } = await pool.query("INSERT INTO hr_departments (name) VALUES ($1) RETURNING id", [`Migration ${randomUUID().slice(0, 8)}`]);
    const scope = async (reviewerId, capabilities, from = '2020-01-01') => (await pool.query(
      `INSERT INTO hr_access_scopes (reviewer_id, department_id, capabilities, effective_from, reason)
       VALUES ($1, $2, $3, $4, 'Synthetic scope for the access migration test.') RETURNING id`,
      [reviewerId, department.id, capabilities, from])).rows[0].id;
    const keptScope = await scope(scoped, ['hr_leave_approve', 'hr_report_read']);
    const futureScope = await scope(scoped, ['hr_leave_approve'], '2099-01-01');
    const blockedScope = await scope(blocked, ['hr_report_read']);

    await pool.query('UPDATE reviewer_settings SET hidden_permissions_retired_at = NULL WHERE id = TRUE');
    const { initSchema } = await import('../db.js');
    await initSchema();

    assert.deepEqual(await explicit(reviewer), ['review_aba', 'submit_aba']);
    assert.deepEqual(await explicit(user), ['aba_access', 'review_aba']);
    assert.deepEqual((await pool.query('SELECT permissions FROM reviewers WHERE id = $1', [user])).rows[0].permissions,
      { notify_aba_submissions: true, keep_me: 1 }, 'preferences and unknown keys stay; access keys go');

    const adminGrants = await explicit(narrowedAdmin);
    assert.ok(adminGrants.includes('hr_admin') && adminGrants.includes('review_aba') && adminGrants.includes('tools_access'));
    assert.ok(!adminGrants.includes('hr_evidence_read'), 'a denial on an administrator is kept by not granting it');
    assert.ok(!adminGrants.includes('admin'));

    assert.deepEqual(await explicit(strayAdmin), ['aba_access', 'submit_aba']);
    assert.equal((await lastAudit(pool, 'reviewer.permissions.migrated', strayAdmin)).metadata.admin_capability_removed, true);
    assert.deepEqual(await explicit(inactive), ['submit_aba'], 'kept for reactivation, as before');

    const scopes = (await pool.query('SELECT id, capabilities, revoked_at FROM hr_access_scopes WHERE id = ANY($1::uuid[])',
      [[keptScope, futureScope, blockedScope]])).rows;
    const byId = Object.fromEntries(scopes.map((row) => [row.id, row]));
    // Narrowed to reports by the denial, then made one HR officer right by the later migration.
    assert.deepEqual(byId[keptScope].capabilities, ['hr_officer']);
    assert.equal(byId[keptScope].revoked_at, null);
    assert.notEqual(byId[futureScope].revoked_at, null, 'a future scope with nothing left is revoked');
    assert.notEqual(byId[blockedScope].revoked_at, null, 'denying the Leave app revokes the scopes that implied it');
    assert.ok(await lastAudit(pool, 'hr.access_scope.migrated', keptScope));

    // Runs once: a later denial written by hand is not acted on again.
    await pool.query('UPDATE reviewers SET permissions = $2::jsonb WHERE id = $1', [reviewer, JSON.stringify({ review_aba: false })]);
    await initSchema();
    assert.deepEqual(await explicit(reviewer), ['review_aba', 'submit_aba']);
  });
  test('supporting evidence is no longer a grant: ticks and scope rights are removed and recorded', async () => {
    const holder = await createAccount(pool, unique('evidence'), { capabilities: ['hr_access'] });
    // Written directly: the account page can no longer grant it.
    await pool.query("INSERT INTO reviewer_capabilities (reviewer_id, capability) VALUES ($1, 'hr_evidence_read')", [holder.reviewer.id]);
    const { rows: [department] } = await pool.query("INSERT INTO hr_departments (name) VALUES ($1) RETURNING id", [`Evidence ${randomUUID().slice(0, 8)}`]);
    const scope = async (capabilities, revoked = false) => (await pool.query(
      `INSERT INTO hr_access_scopes (reviewer_id, department_id, capabilities, effective_from, reason, revoked_at)
       VALUES ($1, $2, $3, '2020-01-01', 'Synthetic scope for the evidence migration test.', $4) RETURNING id`,
      [holder.reviewer.id, department.id, capabilities, revoked ? new Date() : null])).rows[0].id;
    const mixed = await scope(['hr_report_read', 'hr_evidence_read']);
    const only = await scope(['hr_evidence_read']);
    const history = await scope(['hr_evidence_read', 'hr_report_read'], true);
    const { initSchema } = await import('../db.js');
    await initSchema();
    assert.deepEqual(await explicit(holder.reviewer.id), ['hr_access']);
    assert.ok(await lastAudit(pool, 'reviewer.capability.retired', holder.reviewer.id));
    const byId = Object.fromEntries((await pool.query('SELECT id, capabilities, revoked_at FROM hr_access_scopes WHERE id = ANY($1::uuid[])',
      [[mixed, only, history]])).rows.map((row) => [row.id, row]));
    assert.deepEqual(byId[mixed].capabilities, ['hr_officer'], 'evidence removed, then reports became the HR officer right');
    assert.equal(byId[mixed].revoked_at, null);
    assert.notEqual(byId[only].revoked_at, null, 'an assignment that held only evidence is revoked');
    assert.deepEqual(byId[history].capabilities, ['hr_evidence_read', 'hr_report_read'], 'revoked history is left as it was');
    assert.equal((await edit(holder.reviewer.id, { capabilities: ['hr_access', 'hr_evidence_read'] })).status, 422, 'it can no longer be ticked');
  });
  test('the FOREX TT app is gone: its tables are dropped, its ticks and notification preference removed and recorded', async () => {
    const holder = await createAccount(pool, unique('forex'), { role: 'reviewer', capabilities: ['aba_access'] });
    // A database from before the removal, with a request that points at the account.
    await pool.query(`CREATE TABLE forex_tt_requests (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), submitted_by UUID REFERENCES reviewers(id));
      CREATE TABLE forex_tt_reviews (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), request_id UUID REFERENCES forex_tt_requests(id) ON DELETE CASCADE);
      CREATE TABLE forex_tt_attachments (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), request_id UUID REFERENCES forex_tt_requests(id) ON DELETE CASCADE)`);
    await pool.query('INSERT INTO forex_tt_requests (submitted_by) VALUES ($1)', [holder.reviewer.id]);
    // Written directly: the account page can no longer grant them.
    for (const key of ['forex_tt_access', 'review_forex_tt']) {
      await pool.query('INSERT INTO reviewer_capabilities (reviewer_id, capability) VALUES ($1, $2)', [holder.reviewer.id, key]);
    }
    await pool.query('UPDATE reviewers SET permissions = $2::jsonb WHERE id = $1',
      [holder.reviewer.id, JSON.stringify({ notify_forex_tt_submissions: true, notify_aba_submissions: false })]);
    const { initSchema } = await import('../db.js');
    await initSchema();
    assert.deepEqual(await explicit(holder.reviewer.id), ['aba_access']);
    assert.deepEqual((await lastAudit(pool, 'reviewer.capability.retired', holder.reviewer.id)).metadata.capabilities,
      ['forex_tt_access', 'review_forex_tt']);
    assert.deepEqual((await pool.query('SELECT permissions FROM reviewers WHERE id = $1', [holder.reviewer.id])).rows[0].permissions,
      { notify_aba_submissions: false }, 'other preferences stay');
    assert.equal((await edit(holder.reviewer.id, { capabilities: ['aba_access', 'forex_tt_access'] })).status, 422, 'it can no longer be ticked');
    const { rows: [left] } = await pool.query(
      "SELECT to_regclass('forex_tt_requests') AS requests, to_regclass('forex_tt_reviews') AS reviews, to_regclass('forex_tt_attachments') AS attachments");
    assert.deepEqual(left, { requests: null, reviews: null, attachments: null });
    assert.equal((await app.call('DELETE', `/api/reviewers/${holder.reviewer.id}`, { token: admin.token })).status, 204,
      'an account that raised a TT request can be deleted');
  });
  test('a leave-only account holds Leave access only, by one rule for writes, reads and the page', async () => {
    const staff = await createAccount(pool, unique('leave-only'), { capabilities: ['hr_access', 'hr_leave_apply'] });
    await pool.query("UPDATE reviewers SET account_type = 'employee' WHERE id = $1", [staff.reviewer.id]);
    const refused = await edit(staff.reviewer.id, { capabilities: ['hr_access', 'hr_admin'] });
    assert.equal(refused.status, 400);
    assert.match(refused.json.message, /leave-only account/);
    assert.equal((await edit(staff.reviewer.id, { capabilities: ['hr_access', 'aba_access'] })).status, 400, 'other apps are refused, not dropped');
    assert.equal((await edit(staff.reviewer.id, { capabilities: ['hr_access', 'hr_leave_apply'] })).status, 200);

    // Granted before the rule existed: removed on start and recorded.
    await pool.query("INSERT INTO reviewer_capabilities (reviewer_id, capability) VALUES ($1, 'hr_admin'), ($1, 'aba_access')", [staff.reviewer.id]);
    const { initSchema } = await import('../db.js');
    await initSchema();
    assert.deepEqual(await explicit(staff.reviewer.id), ['hr_access', 'hr_leave_apply']);
    assert.equal((await lastAudit(pool, 'reviewer.capability.retired', staff.reviewer.id)).metadata.reason, 'Leave-only accounts hold Leave access only.');

    const catalogue = (await app.call('GET', '/api/capability-catalogue', { token: admin.token })).json;
    assert.deepEqual(catalogue.leave_only_capabilities, ['hr_access', 'hr_leave_apply']);
    assert.ok(!catalogue.leave_only_capabilities.includes('hr_admin'));
    assert.ok(catalogue.leave_only_capabilities.every((key) => key.startsWith('hr_')));
  });

  test('the account list matches each account and costs the same number of queries however many there are', async () => {
    const scoped = await createAccount(pool, unique('list-scoped'), { capabilities: ['aba_access'] });
    const { rows: [department] } = await pool.query("INSERT INTO hr_departments (name) VALUES ($1) RETURNING id", [`List ${randomUUID().slice(0, 8)}`]);
    await pool.query(`INSERT INTO hr_access_scopes (reviewer_id, department_id, capabilities, effective_from, reason)
      VALUES ($1, $2, ARRAY['hr_officer'], '2020-01-01', 'Synthetic scope for the account list test.')`, [scoped.reviewer.id, department.id]);
    const list = async () => {
      let queries = 0;
      const original = pool.query;
      pool.query = function counted(...args) { queries += 1; return original.apply(this, args); };
      try {
        const res = await app.call('GET', '/api/reviewers', { token: admin.token });
        assert.equal(res.status, 200);
        return { accounts: res.json, queries };
      } finally { pool.query = original; }
    };
    const first = await list();
    const listed = first.accounts.find((a) => a.id === scoped.reviewer.id);
    assert.deepEqual(listed.permissions, await permissionsOf(scoped), 'the list shows what the account itself is told');
    assert.equal(listed.permissions.hr_officer, true);
    assert.equal(listed.permissions.hr_access, true, 'an HR officer assignment opens the Leave app');
    for (let i = 0; i < 3; i += 1) await createAccount(pool, unique('list-more'), { capabilities: ['aba_access'] });
    assert.equal((await list()).queries, first.queries);
  });
  test('Leave rights come from Leave settings: old ticks and scope rights move across, and a nomination alone makes an approver', async () => {
    const ticked = await createAccount(pool, unique('old-leave-ticks'), { capabilities: ['hr_access'] });
    const id = ticked.reviewer.id;
    // Written directly: the account page can no longer grant these.
    await pool.query(`INSERT INTO reviewer_capabilities (reviewer_id, capability)
      SELECT $1, unnest(ARRAY['hr_leave_approve','hr_staff_manage','hr_balance_manage','hr_report_read'])`, [id]);
    const { rows: [department] } = await pool.query("INSERT INTO hr_departments (name) VALUES ($1) RETURNING id", [`Settings ${randomUUID().slice(0, 8)}`]);
    const scope = async (capabilities) => (await pool.query(
      `INSERT INTO hr_access_scopes (reviewer_id, department_id, capabilities, effective_from, reason)
       VALUES ($1, $2, $3, '2020-01-01', 'Synthetic scope for the Leave settings migration test.') RETURNING id`,
      [id, department.id, capabilities])).rows[0].id;
    const officerScope = await scope(['hr_staff_manage', 'hr_balance_manage']);
    const decisionsOnly = await scope(['hr_leave_approve']);

    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    try {
      const { initSchema } = await import('../db.js');
      await initSchema();
    } finally { console.warn = warn; }

    assert.deepEqual(await explicit(id), ['hr_access']);
    const retired = await lastAudit(pool, 'reviewer.capability.retired', id);
    assert.equal(retired.metadata.reason, 'Leave rights now come from Leave settings.');
    const byId = Object.fromEntries((await pool.query('SELECT id, capabilities, revoked_at FROM hr_access_scopes WHERE id = ANY($1::uuid[])',
      [[officerScope, decisionsOnly]])).rows.map((row) => [row.id, row]));
    assert.deepEqual(byId[officerScope].capabilities, ['hr_officer']);
    assert.equal(byId[officerScope].revoked_at, null);
    assert.notEqual(byId[decisionsOnly].revoked_at, null, 'decisions follow nominations, so a decisions-only assignment goes');
    assert.ok(await lastAudit(pool, 'hr.access_scope.migrated', decisionsOnly));
    assert.ok(warnings.some((line) => line.includes('Approve leave') && line.includes(id)), 'an approval tick without a nomination is named');
    const migrated = await permissionsOf(ticked);
    assert.equal(migrated.hr_officer, true);
    assert.equal(migrated.hr_leave_approve, undefined, 'no nomination, so not an approver');
    assert.equal((await edit(id, { capabilities: ['hr_access', 'hr_leave_approve'] })).status, 422, 'approval cannot be ticked');

    // A nomination in Leave settings is all an approver needs, and closing it ends it.
    const nominee = await createAccount(pool, unique('nominee'), { departmentCode: '12' });
    assert.equal((await permissionsOf(nominee)).hr_leave_approve, undefined);
    const assignment = await nominateApprover(pool, nominee.reviewer.id);
    const nominated = await permissionsOf(nominee);
    assert.equal(nominated.hr_leave_approve, true);
    assert.equal(nominated.hr_access, true, 'a nomination opens the Leave app');
    await pool.query("UPDATE hr_approval_assignments SET effective_to = (NOW() AT TIME ZONE 'Pacific/Nauru')::date - 1 WHERE id = $1", [assignment]);
    assert.equal((await permissionsOf(nominee)).hr_leave_approve, undefined);
  });
});
