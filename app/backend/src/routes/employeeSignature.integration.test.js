import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { connectTestDatabase, resetLeaveTables, skipWithoutDatabase, grantAccess } from '../test-support/database.js';

// A 1x1 PNG standing in for a scanned signature.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describe('staff signatures for leave forms', { skip: skipWithoutDatabase }, () => {
  let pool, auth, server, base, central, officer, employee, head;
  before(async () => {
    pool = await connectTestDatabase();
    auth = await import('../services/authService.js');
    const express = (await import('express')).default;
    const errors = await import('../middleware/errors.js');
    errors.enableAsyncErrors();
    const app = express();
    app.use(express.json());
    app.use('/hr', (await import('./hr.js')).default);
    app.use(errors.errorHandler);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await pool?.end(); });
  async function account(permissions) {
    const row = (await pool.query("INSERT INTO reviewers(email,role,password_hash) VALUES($1,'user','x') RETURNING *", [`${randomUUID()}@example.test`])).rows[0];
    await grantAccess(pool, row.id, permissions); return row;
  }
  async function call(path, { method = 'GET', body, actor = central } = {}) {
    const session = await auth.createSession(actor.id);
    const headers = { Authorization: `Bearer ${auth.buildTokenPayload(actor, session.tokenId, session.expiresAt)}` };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    return fetch(`${base}/hr/directory${path}`, { method, headers, body });
  }
  const upload = (id, bytes, actor) => {
    const form = new FormData(); form.append('reason', ''); form.append('signature', new Blob([bytes]), 'signature.png');
    return call(`/${id}/signature`, { method: 'POST', body: form, actor });
  };
  beforeEach(async () => {
    await resetLeaveTables(pool);
    central = await account({ hr_admin: true }); officer = await account({});
    // An HR officer scoped to another department.
    const department = (await pool.query("INSERT INTO hr_departments(name) VALUES('Other department') RETURNING id")).rows[0];
    const { grantHrScope } = await import('../services/hrAccess.js');
    await grantHrScope(pool, { user: { id: central.id, permissions: { hr_admin: true } }, actor: central, data: { reviewer_id: officer.id,
      department_id: department.id, division_id: null, capabilities: ['hr_officer'], effective_from: '2020-01-01', reason: 'Scoped officer for another department.' } });
    employee = (await pool.query("INSERT INTO hr_employees(display_name) VALUES('Signing employee') RETURNING *")).rows[0];
    head = (await pool.query("INSERT INTO hr_employees(display_name) VALUES('Division head') RETURNING *")).rows[0];
  });

  test('HR uploads, shows and removes a signature, and each change is audited', async () => {
    const saved = await upload(employee.id, PNG); assert.equal(saved.status, 200, await saved.clone().text());
    assert.ok((await saved.json()).signature_uploaded_at);
    const profile = await (await call(`/${employee.id}/profile`)).json();
    assert.ok(profile.employee.signature_uploaded_at);
    const shown = await call(`/${employee.id}/signature`);
    assert.equal(shown.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await shown.arrayBuffer()), PNG);
    assert.equal((await call(`/${employee.id}/signature`, { method: 'DELETE', body: JSON.stringify({ reason: '' }) })).status, 200);
    assert.equal((await call(`/${employee.id}/signature`)).status, 404);
    const { rows } = await pool.query("SELECT action, after->>'reason' AS reason FROM audit_log WHERE entity_id=$1 AND action LIKE 'hr.employee.signature.%' ORDER BY id", [employee.id]);
    assert.deepEqual(rows.map(r => r.action), ['hr.employee.signature.uploaded', 'hr.employee.signature.removed']);
    assert.ok(rows.every(r => r.reason));
  });

  test('only PNG or JPEG images are accepted, and HR outside the staff member\'s scope cannot change it', async () => {
    assert.equal((await upload(employee.id, Buffer.from('%PDF-1.4 not a signature'))).status, 400);
    assert.equal((await upload(employee.id, Buffer.concat([PNG.subarray(0, 8), Buffer.from('broken')]))).status, 400);
    assert.equal((await upload(employee.id, Buffer.alloc(1024 * 1024 + 1, 0xff))).status, 413);
    assert.equal((await upload(employee.id, PNG, officer)).status, 404);
    assert.equal((await pool.query('SELECT count(*)::int n FROM hr_employee_signatures')).rows[0].n, 0);
  });

  test('approved leave forms use the applicant\'s and the approving head of division\'s signatures', async () => {
    assert.equal((await upload(employee.id, PNG)).status, 200);
    assert.equal((await upload(head.id, PNG)).status, 200);
    const { governmentPdfDetails } = await import('../services/governmentLeavePdf.js');
    const grant = { employee: { id: employee.id }, balances: [], stages: [
      { level: 'division', binding: { approver_employee_id: head.id }, decision: { decision: 'approved' } },
      { level: 'chief_secretary', binding: { approver_employee_id: randomUUID() }, decision: { decision: 'approved' } }] };
    const details = await governmentPdfDetails(pool, grant);
    assert.deepEqual(Buffer.from(details.applicant_signature.image_data), PNG);
    assert.deepEqual(Buffer.from(details.section_head_signature.image_data), PNG);
    const withoutDivision = await governmentPdfDetails(pool, { ...grant, stages: grant.stages.slice(1) });
    assert.equal(withoutDivision.section_head_signature, null);
  });
});
