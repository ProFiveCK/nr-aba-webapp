import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import express from 'express';
import { connectTestDatabase, grantAccess, skipWithoutDatabase } from '../test-support/database.js';

test('Payroll can only trigger PayEFTs through the authenticated Windows route', { skip: skipWithoutDatabase }, async (t) => {
  const requests = [];
  let release;
  const transfer = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  // An older worker: counts only, no request ID, no saved results.
  let respond = async (req, res) => {
    await transfer;
    res.end(JSON.stringify({ success: true, downloaded: 2, duplicates: 1, conflicts: 0 }));
  };
  const service = createServer(async (req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    let text = '';
    for await (const chunk of req) text += chunk;
    await respond(req, res, text ? JSON.parse(text) : {});
  });
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await listen(service);
  t.after(() => service.close());
  const token = randomUUID();
  process.env.PAYEFTS_SYNC_TOKEN = token;
  process.env.SFTP_SYNC_METHOD = 'direct';
  process.env.WINDOWS_SYNC_URL = `http://127.0.0.1:${service.address().port}/sync-trigger`;
  process.env.SYNC_ALLOWED_HOSTS = '127.0.0.1';

  const pool = await connectTestDatabase();
  t.after(() => pool.end());
  const auth = await import('../services/authService.js');
  const errors = await import('../middleware/errors.js');
  errors.enableAsyncErrors();
  const app = express();
  app.use(express.json());
  app.use('/api', (await import('./sync.js')).default);
  app.use(errors.errorHandler);
  const server = createServer(app);
  await listen(server);
  t.after(() => server.close());

  const { rows: [user] } = await pool.query(
    "INSERT INTO reviewers(email, display_name, role, password_hash) VALUES ($1, 'Payroll test', 'user', 'x') RETURNING *",
    [`${randomUUID()}@example.test`],
  );
  const session = await auth.createSession(user.id);
  const authorization = `Bearer ${auth.buildTokenPayload(user, session.tokenId, session.expiresAt)}`;
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const status = (id = '') => fetch(`${base}/payroll/payefts/sync${id ? '?requestId=' + id : ''}`, { headers: { authorization } });
  const history = (page = 1) => fetch(`${base}/payroll/payefts/history?page=${page}`, { headers: { authorization } });
  const post = path => fetch(`${base}/${path}`, {
    method: 'POST',
    headers: { authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '/saas-in', url: '/sync-trigger' }),
  });

  assert.equal((await post('payroll/payefts/sync')).status, 403);
  assert.equal((await status()).status, 403);
  assert.equal((await history()).status, 403);
  await grantAccess(pool, user.id, { payroll_access: true });
  assert.equal((await history(-1)).status, 400);
  assert.deepEqual(await (await status()).json(), { status: 'idle' });
  assert.equal((await post('saas/sync-trigger')).status, 403);
  const response = await post('payroll/payefts/sync');
  assert.equal(response.status, 202);
  const pending = await response.json();
  assert.equal(pending.status, 'processing');
  assert.deepEqual(await (await status()).json(), pending);
  assert.deepEqual(await (await status(pending.requestId)).json(), pending);
  assert.deepEqual(await (await status(randomUUID())).json(), { status: 'unconfirmed' });
  assert.equal((await post('payroll/payefts/sync')).status, 409);
  const during = await (await history()).json();
  assert.equal(during.entries[0].status, 'busy');
  assert.equal(during.entries[1].status, 'processing');
  assert.deepEqual(await (await status()).json(), pending);
  release();
  let completed;
  for (let attempt = 0; attempt < 50; attempt++) {
    completed = await (await status(pending.requestId)).json();
    if (completed.status !== 'processing') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(completed.status, 'completed');
  assert.equal(completed.requestId, pending.requestId);
  assert.equal(completed.downloaded, 2);
  assert.equal(completed.duplicates, 1);
  assert.equal(completed.conflicts, 0);
  assert.deepEqual(requests, [{ path: '/payroll/payefts', authorization: `Bearer ${token}` }]);
  const audit = await pool.query('SELECT action FROM audit_log WHERE actor_id = $1 ORDER BY id', [user.id]);
  assert.deepEqual(audit.rows, [
    { action: 'payroll.payefts.started' }, { action: 'payroll.payefts.busy' }, { action: 'payroll.payefts.completed' },
  ]);
  const { entries } = await (await history()).json();
  assert.equal(entries.filter(row => row.id === pending.requestId).length, 1);
  const entry = entries.find(row => row.id === pending.requestId);
  assert.equal(entry.requester, user.display_name);
  assert.equal(entry.status, 'completed');
  assert.equal(entry.downloaded, 2);
  assert.equal(entry.duplicates, 1);
  assert.equal(entry.conflicts, 0);
  assert.ok(entry.requestedAt && entry.finishedAt);

  // Before request IDs were introduced only the outcome was recorded.
  await pool.query(`
    INSERT INTO audit_log (actor_id, actor_email, action, entity_type)
    VALUES ($1, $2, 'payroll.payefts.unconfirmed', 'payroll_payefts')
  `, [user.id, user.email]);
  const legacy = (await (await history()).json()).entries[0];
  assert.equal(legacy.requester, user.display_name);
  assert.equal(legacy.status, 'unconfirmed');
  assert.equal(legacy.requestedAt, null);
  assert.ok(legacy.finishedAt);
  assert.equal(legacy.downloaded, null);

  const settled = async (requestId) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await (await status(requestId)).json();
      if (current.status !== 'processing') return current;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('The download did not settle.');
  };
  const download = async () => {
    const started = await post('payroll/payefts/sync');
    assert.equal(started.status, 202);
    return settled((await started.json()).requestId);
  };
  const actions = async (requestId) => (await pool.query(
    'SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY id', [requestId],
  )).rows.map(row => row.action);
  const notFound = (req, res) => { res.statusCode = 404; res.end('{"success":false}'); };

  // The worker reports why it failed, under the request ID it was given.
  respond = (req, res, body) => res.end(JSON.stringify({
    success: false, requestId: body.requestId, reason: 'timeout', downloaded: 0, duplicates: 0, conflicts: 0,
  }));
  const failed = await download();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'timeout');
  assert.equal(failed.downloaded, 0);
  assert.deepEqual(await actions(failed.requestId), ['payroll.payefts.started', 'payroll.payefts.failed']);
  const failedRow = (await (await history()).json()).entries[0];
  assert.equal(failedRow.status, 'failed');
  assert.equal(failedRow.reason, 'timeout');
  assert.ok(failedRow.finishedAt);

  // A dropped connection: the saved result is collected by request ID. This
  // one is from the worker that named only the skipped files.
  const saved = {
    success: true, downloaded: 1, duplicates: 3, alreadyPresent: 2, seenBefore: 1, conflicts: 0,
    seenBeforeFiles: { value: ['renamed.txt'], Count: 1 }, conflictFiles: [], seconds: 61.2,
  };
  respond = (req, res) => {
    if (req.method === 'POST') return res.destroy();
    assert.match(req.url, /^\/payroll\/payefts\/result\?requestId=[0-9a-f-]{36}$/);
    return res.end(JSON.stringify({ ...saved, requestId: req.url.split('=')[1] }));
  };
  const collected = await download();
  assert.equal(collected.status, 'completed');
  assert.equal(collected.downloaded, 1);
  assert.equal(collected.alreadyPresent, 2);
  assert.equal(collected.seenBefore, 1);
  assert.deepEqual(collected.files, [{ name: 'renamed.txt', result: 'duplicate' }]);
  assert.equal(collected.seenBeforeFiles, undefined);
  assert.equal(collected.seconds, undefined);
  const collectedRow = (await (await history()).json()).entries[0];
  assert.equal(collectedRow.alreadyPresent, 2);
  assert.equal(collectedRow.seenBefore, 1);

  // No answer and no saved result: only then is the request unconfirmed.
  respond = (req, res) => (req.method === 'POST' ? res.destroy() : notFound(req, res));
  const unknown = await download();
  assert.equal(unknown.status, 'unconfirmed');
  assert.deepEqual(await actions(unknown.requestId), ['payroll.payefts.started', 'payroll.payefts.unconfirmed']);

  // A failure reported for another request is not trusted.
  respond = (req, res) => res.end(JSON.stringify({ success: false, requestId: randomUUID(), reason: 'timeout' }));
  assert.equal((await download()).status, 'unconfirmed');

  // A backend restart loses the request in progress. The saved result is
  // collected when the user next looks, and the run may still be going.
  const startedRow = (minutesAgo) => pool.query(`
    INSERT INTO audit_log (actor_id, actor_email, action, entity_type, entity_id, created_at)
    VALUES ($1, $2, 'payroll.payefts.started', 'payroll_payefts', $3, NOW() - $4 * INTERVAL '1 minute')
    RETURNING entity_id
  `, [user.id, user.email, randomUUID(), minutesAgo]).then(result => result.rows[0].entity_id);
  respond = notFound;
  const interrupted = await startedRow(1);
  assert.deepEqual(await (await status(interrupted)).json(), { status: 'processing', requestId: interrupted });
  assert.deepEqual(await actions(interrupted), ['payroll.payefts.started']);
  // The current worker lists every file with what happened to it.
  const files = [
    { name: '20261230\\Wages.ABA', result: 'copied' },
    { name: '20261230\\Wages_Archive.ABA', result: 'duplicate', sameAs: '20261230\\Wages.ABA' },
    { name: 'kept.ABA', result: 'present', sameAs: '' },
    { name: 'unknown.ABA', result: 'deleted' },
    { result: 'copied' },
  ];
  respond = (req, res) => res.end(JSON.stringify({
    ...saved, seenBeforeFiles: undefined, files, requestId: interrupted,
  }));
  const recovered = await (await status(interrupted)).json();
  assert.equal(recovered.status, 'completed');
  assert.deepEqual(recovered.files, [files[0], files[1], { name: 'kept.ABA', result: 'present' }]);
  assert.deepEqual(await actions(interrupted), ['payroll.payefts.started', 'payroll.payefts.completed']);
  respond = notFound;
  const lost = await startedRow(10);
  assert.deepEqual(await (await status(lost)).json(), { status: 'unconfirmed', requestId: lost });
  assert.deepEqual(await actions(lost), ['payroll.payefts.started', 'payroll.payefts.unconfirmed']);
});
