/**
 * An administrator resetting someone's password, over HTTP against a real
 * Postgres: either a temporary password shown once to the administrator, or a
 * reset link emailed to the account. No password is ever emailed.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp, testPassword } from '../test-support/http.js';

// A transport must exist for a send to be attempted; the tests replace its sendMail.
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = '1';

describe('administrator password reset', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let admin;
  let mail;
  let sent;
  let deliver;
  const unique = (label) => `${label}-${randomUUID().slice(0, 8)}@example.test`;

  before(async () => {
    pool = await connectTestDatabase();
    prepareRoutes();
    mail = await import('../services/mailService.js');
    await pool.query('UPDATE reviewer_settings SET testing_mode = FALSE WHERE id = TRUE');
    await mail.refreshTestingModeSetting();
    mail.mailTransport.sendMail = async (message) => { sent.push(message); return deliver(message); };
    const { default: adminRouter } = await import('./admin.js');
    const { default: authRouter } = await import('./auth.js');
    app = await startApp({ '/api': adminRouter, '/api/auth': authRouter });
    admin = await createAccount(pool, unique('admin'), { role: 'admin' });
  });
  beforeEach(() => {
    sent = [];
    deliver = async (message) => ({ accepted: [message.to], messageId: randomUUID() });
  });
  after(async () => {
    await pool?.query('UPDATE reviewer_settings SET testing_mode = FALSE WHERE id = TRUE');
    await app?.close();
    await pool?.end();
  });

  const reset = (id, body = {}) => app.call('POST', `/api/reviewers/${id}/reset-password`, { token: admin.token, body });
  const login = (email, password) => app.call('POST', '/api/auth/login', { body: { email, password } });
  const linkToken = (message) => message.text.match(/#reset-password=([0-9a-f]{64})/)?.[1];

  test('an emailed link changes nothing until they use it to set their own password', async () => {
    const person = await createAccount(pool, unique('link'));
    const res = await reset(person.reviewer.id, { method: 'email_link' });
    assert.deepEqual([res.status, res.json], [200, { emailed_to: person.reviewer.email }]);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, person.reviewer.email);
    assert.match(sent[0].text, /An administrator has sent you a link/);
    const token = linkToken(sent[0]);
    assert.ok(token, 'the email carries a reset link');

    assert.equal((await app.call('GET', '/api/auth/me', { token: person.token })).status, 200, 'their session continues');
    assert.equal((await login(person.reviewer.email, person.password)).status, 200, 'their password still works');

    const audit = await lastAudit(pool, 'reviewer.password_reset', person.reviewer.id);
    assert.equal(audit.actor_id, admin.reviewer.id);
    assert.deepEqual(audit.metadata, { email: person.reviewer.email, method: 'email_link' });

    const chosen = testPassword();
    assert.equal((await app.call('POST', '/api/auth/reset-password', { body: { token, new_password: chosen } })).status, 200);
    assert.equal((await login(person.reviewer.email, chosen)).status, 200);
    assert.equal((await app.call('GET', '/api/auth/me', { token: person.token })).status, 401, 'using the link ends old sessions');
  });

  test('a temporary password is shown to the administrator and never emailed', async () => {
    const person = await createAccount(pool, unique('temp'));
    // The old send_email option is gone: asking for it sends nothing.
    const res = await reset(person.reviewer.id, { send_email: true });
    assert.equal(res.status, 200);
    assert.ok(res.json.temporary_password);
    assert.equal(sent.length, 0);

    assert.equal((await app.call('GET', '/api/auth/me', { token: person.token })).status, 401, 'they are signed out');
    assert.equal((await login(person.reviewer.email, res.json.temporary_password)).status, 200);
    const audit = await lastAudit(pool, 'reviewer.password_reset', person.reviewer.id);
    assert.deepEqual(audit.metadata, { email: person.reviewer.email, method: 'temporary_password', temporary_password: true });
  });

  test('a link that is not sent is reported, and nothing is audited', async () => {
    const person = await createAccount(pool, unique('unsent'));
    deliver = async () => { throw new Error('Synthetic SMTP failure'); };
    const failed = await reset(person.reviewer.id, { method: 'email_link' });
    assert.deepEqual([failed.status, failed.json.message], [503, 'The email could not be sent.']);

    await pool.query('UPDATE reviewer_settings SET testing_mode = TRUE WHERE id = TRUE');
    await mail.refreshTestingModeSetting();
    try {
      const testing = await reset(person.reviewer.id, { method: 'email_link' });
      assert.deepEqual([testing.status, testing.json.message], [503, 'Testing mode is on, so no email was sent.']);
    } finally {
      await pool.query('UPDATE reviewer_settings SET testing_mode = FALSE WHERE id = TRUE');
      await mail.refreshTestingModeSetting();
    }
    assert.equal(await lastAudit(pool, 'reviewer.password_reset', person.reviewer.id), null);

    const inactive = await createAccount(pool, unique('inactive'), { status: 'inactive' });
    const refused = await reset(inactive.reviewer.id, { method: 'email_link' });
    assert.deepEqual([refused.status, refused.json.message], [409, 'This account is inactive.']);
    assert.equal((await reset(person.reviewer.id, { method: 'email' })).status, 422);
  });

  test('setting a password from a link ends a sign-in lockout', async () => {
    const { AUTH_MAX_FAILED_ATTEMPTS } = await import('../config.js');
    const person = await createAccount(pool, unique('locked'));
    await pool.query(
      `INSERT INTO login_attempts (email, ip, successful, attempted_at) SELECT $1, NULL, FALSE, NOW() FROM generate_series(1, $2)`,
      [`account:${person.reviewer.id}`, AUTH_MAX_FAILED_ATTEMPTS]);
    assert.equal((await login(person.reviewer.email, person.password)).status, 429);

    assert.equal((await reset(person.reviewer.id, { method: 'email_link' })).status, 200);
    const chosen = testPassword();
    assert.equal((await app.call('POST', '/api/auth/reset-password', { body: { token: linkToken(sent[0]), new_password: chosen } })).status, 200);
    assert.equal((await login(person.reviewer.email, chosen)).status, 200);
  });

  test('Forgot password sends the same link, worded as their own request', async () => {
    const person = await createAccount(pool, unique('forgot'));
    assert.equal((await app.call('POST', '/api/auth/forgot-password', { body: { email: person.reviewer.email } })).status, 200);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /You requested a password reset/);
    assert.ok(linkToken(sent[0]));
  });
});
