import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import express from 'express';
import { connectTestDatabase, grantAccess, skipWithoutDatabase } from '../test-support/database.js';

test('Payroll can only trigger PayEFTs through the authenticated Windows route', { skip: skipWithoutDatabase }, async (t) => {
  const requests = [];
  const service = createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    res.end(JSON.stringify({ success: true, downloaded: 2, duplicates: 1, conflicts: 0 }));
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
  const app = express();
  app.use(express.json());
  app.use('/api', (await import('./sync.js')).default);
  const server = createServer(app);
  await listen(server);
  t.after(() => server.close());

  const { rows: [user] } = await pool.query(
    "INSERT INTO reviewers(email, display_name, role, password_hash) VALUES ($1, 'Payroll test', 'user', 'x') RETURNING *",
    [`${randomUUID()}@example.test`],
  );
  const session = await auth.createSession(user.id);
  const authorization = `Bearer ${auth.buildTokenPayload(user, session.tokenId, session.expiresAt)}`;
  const post = path => fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
    method: 'POST',
    headers: { authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '/saas-in', url: '/sync-trigger' }),
  });

  assert.equal((await post('payroll/payefts/sync')).status, 403);
  await grantAccess(pool, user.id, { payroll_access: true });
  assert.equal((await post('saas/sync-trigger')).status, 403);
  const response = await post('payroll/payefts/sync');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { downloaded: 2, duplicates: 1, conflicts: 0 });
  assert.deepEqual(requests, [{ path: '/payroll/payefts', authorization: `Bearer ${token}` }]);
  const audit = await pool.query('SELECT action FROM audit_log WHERE actor_id = $1', [user.id]);
  assert.deepEqual(audit.rows, [{ action: 'payroll.payefts.completed' }]);
});
