/**
 * The payment routes over HTTP, against a real Postgres: what the server
 * accepts, refuses, stores and audits when a batch is submitted, reviewed,
 * re-dated or deleted.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, describe } from 'node:test';
import { connectTestDatabase, skipWithoutDatabase } from '../test-support/database.js';
import { createAccount, lastAudit, prepareRoutes, startApp } from '../test-support/http.js';
import { abaFile, payloadFor } from '../test-support/aba.js';

const DEPT = '77';
const GOOD = [['083-004', '987654', 150025], ['062-000', '12345678', 4999975]];
let pdSeq = 0;
const nextPd = () => String(700000 + (++pdSeq));

describe('batch routes', { skip: skipWithoutDatabase }, () => {
  let pool;
  let app;
  let submitter;
  let reviewer;
  let admin;

  before(async () => {
    pool = await connectTestDatabase();
    prepareRoutes();
    const { default: batchesRouter } = await import('./batches.js');
    app = await startApp({ '/api': batchesRouter });
    // A run cut short leaves batches that would pin the test accounts.
    await pool.query('DELETE FROM batch_archives WHERE department_code = $1', [DEPT]);
    submitter = await createAccount(pool, 'batch-submitter@test', { role: 'user', departmentCode: DEPT });
    reviewer = await createAccount(pool, 'batch-reviewer@test', { role: 'reviewer', departmentCode: DEPT });
    admin = await createAccount(pool, 'batch-admin@test', { role: 'admin', departmentCode: DEPT });
  });
  after(async () => {
    await app?.close();
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM batch_archives WHERE department_code = $1', [DEPT]);
    await pool.query('DELETE FROM blacklist_entries WHERE label = $1', ['test-blacklist']);
  });

  const submit = (who, credits, { pd = nextPd(), payload = true, file, workflow } = {}) => app.call('POST', '/api/batches', {
    token: who.token,
    body: {
      aba_content: (file ?? abaFile(credits)).toString('base64'),
      pd_number: pd,
      ...(workflow ? { workflow_type: workflow } : {}),
      ...(payload ? { metadata: payloadFor(credits) } : {}),
    },
  });
  const stored = async (code) => (await pool.query(
    "SELECT convert_from(file_data, 'UTF8') AS text, checksum, stage FROM batch_archives WHERE code = $1", [code]
  )).rows[0];

  test('a Fit for Duty pay run is filed under the programme department code, whoever submits it', async () => {
    await pool.query("UPDATE public_health_settings SET department_code = '76' WHERE id = TRUE");
    try {
      const res = await submit(submitter, GOOD, { workflow: 'public_health' });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.department_code, '76', 'the programme code wins over the account code');
    } finally {
      await pool.query('UPDATE public_health_settings SET department_code = NULL WHERE id = TRUE');
      await pool.query("DELETE FROM batch_archives WHERE department_code = '76'");
    }
  });

  test('without a programme code, a Fit for Duty pay run uses the account code, or says where to set one', async () => {
    const fallback = await submit(submitter, GOOD, { workflow: 'public_health' });
    assert.equal(fallback.status, 201);
    assert.equal(fallback.json.department_code, DEPT);
    const officer = await createAccount(pool, 'ffd-no-dept@test', { role: 'public_health', capabilities: ['public_health_access', 'public_health_manage'] });
    const refused = await submit(officer, GOOD, { workflow: 'public_health' });
    assert.equal(refused.status, 400);
    assert.match(refused.json.message, /Fit for Duty department code in Settings/);
  });

  test('a Fit for Duty ABA carries the configured funding reference through value date changes', async () => {
    const { rows: [period] } = await pool.query(
      "INSERT INTO public_health_pay_periods (paid_date) VALUES ('2026-11-26') RETURNING id"
    );
    const funding = 'FIT4DUTY-HEALTH';
    await pool.query('UPDATE public_health_settings SET funding_account_reference = $1 WHERE id = TRUE', [funding]);
    try {
      const template = abaFile(GOOD, { desc: 'ALLOW-HEALTH' });
      const records = template.toString('utf8').split('\r\n');
      const debitIndex = records.findIndex((line) => line[0] === '1' && line.slice(18, 20) === '13');
      const beforeDebit = records[debitIndex];
      records[debitIndex] = beforeDebit.slice(0, 62) + funding.padEnd(18) + beforeDebit.slice(80);
      const payload = {
        pd_number: nextPd(),
        workflow_type: 'public_health',
        metadata: { ...payloadFor(GOOD), period_id: period.id, funding_account_reference: funding },
      };
      const submitPayRun = (bytes) => app.call('POST', '/api/batches', {
        token: submitter.token, body: { ...payload, aba_content: bytes.toString('base64') },
      });
      const stale = await submitPayRun(template);
      assert.equal(stale.status, 409);
      assert.match(stale.json.message, /funding account reference/);
      const submitted = await submitPayRun(Buffer.from(records.join('\r\n')));
      assert.equal(submitted.status, 201, JSON.stringify(submitted.json));
      assert.equal(submitted.json.metadata.funding_account_reference, funding);

      await pool.query("UPDATE public_health_settings SET funding_account_reference = 'OTHER REFERENCE' WHERE id = TRUE");
      const updated = await app.call('PATCH', '/api/batches/' + submitted.json.code + '/value-date', {
        token: reviewer.token, body: { proc: '271126' },
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.json));
      const changed = (await stored(submitted.json.code)).text.split('\r\n');
      assert.equal(changed[0].slice(74, 80), '271126');
      assert.equal(changed[debitIndex], records[debitIndex]);
      assert.equal(changed[1], records[1]);
    } finally {
      await pool.query('UPDATE public_health_settings SET funding_account_reference = NULL WHERE id = TRUE');
      await pool.query('DELETE FROM public_health_pay_periods WHERE id = $1', [period.id]);
    }
  });

  test('a valid batch is stored with a server checksum and audited', async () => {
    const res = await submit(submitter, GOOD);
    assert.equal(res.status, 201);
    const row = await stored(res.json.code);
    assert.match(row.checksum, /^[0-9a-f]{64}$/);
    const audit = await lastAudit(pool, 'batch.submit', res.json.code);
    assert.equal(audit.actor_id, submitter.reviewer.id);
    assert.equal(audit.after.total_cents, 5150000);
    assert.equal(audit.after.credit_lines, 2);
  });

  test('a file whose totals do not add up is refused', async () => {
    const res = await submit(submitter, GOOD, { file: abaFile(GOOD, { trailerCredits: 1 }) });
    assert.equal(res.status, 400);
    assert.match(res.json.message, /trailer totals/);
  });

  test('a file paying someone the payload does not show is refused', async () => {
    const hidden = [GOOD[0], ['062-999', '55555555', 4999975]];
    const res = await app.call('POST', '/api/batches', {
      token: submitter.token,
      body: { aba_content: abaFile(hidden).toString('base64'), pd_number: nextPd(), metadata: payloadFor(GOOD) },
    });
    assert.equal(res.status, 400);
    assert.match(res.json.message, /do not match its ABA file/);
  });

  test('a blacklisted payee is refused even with no payload to check', async () => {
    await pool.query(
      "INSERT INTO blacklist_entries (bsb, account, label, active) VALUES ('062-999', '55555555', 'test-blacklist', TRUE)"
    );
    const res = await submit(submitter, [['062-999', '55555555', 1000]], { payload: false });
    assert.equal(res.status, 400);
    assert.match(res.json.message, /062-999 \/ 55555555 \(test-blacklist\) are not permitted/);
  });

  test('a PD already used is refused however it is written', async () => {
    const pd = nextPd();
    assert.equal((await submit(submitter, GOOD, { pd })).status, 201);
    const again = await submit(submitter, GOOD, { pd: `PD ${pd}` });
    assert.equal(again.status, 409);
  });

  test('a value-date change amends only the date, whatever file the client sends, and is audited', async () => {
    const { json: { code } } = await submit(submitter, GOOD);
    const before = await stored(code);
    const evil = abaFile([GOOD[0], ['062-999', '55555555', 4999975]], { proc: '091026' });
    const res = await app.call('PATCH', `/api/batches/${code}/value-date`, {
      token: reviewer.token,
      body: { proc: '091026', aba_content: evil.toString('base64') },
    });
    assert.equal(res.status, 200);
    const after = await stored(code);
    const [head, ...lines] = after.text.split('\r\n');
    assert.equal(head.slice(74, 80), '091026');
    assert.equal(lines[1].slice(1, 17), '062-000 12345678');
    assert.equal(after.text.replace(/091026/g, '061026'), before.text);
    const audit = await lastAudit(pool, 'batch.value_date', code);
    assert.equal(audit.before.proc, '061026');
    assert.equal(audit.after.proc, '091026');
    assert.notEqual(audit.before.checksum, audit.after.checksum);
  });

  test('nobody approves their own public health batch; another reviewer can, and it is audited', async () => {
    const { json: { code } } = await submit(admin, GOOD, { workflow: 'public_health' });
    const own = await app.call('PATCH', `/api/batches/${code}/stage`, { token: admin.token, body: { stage: 'approved' } });
    assert.equal(own.status, 403);
    const other = await app.call('PATCH', `/api/batches/${code}/stage`, { token: reviewer.token, body: { stage: 'approved' } });
    assert.equal(other.status, 200);
    const audit = await lastAudit(pool, 'batch.approve', code);
    assert.equal(audit.actor_id, reviewer.reviewer.id);
    assert.deepEqual([audit.before.stage, audit.after.stage], ['submitted', 'approved']);
  });

  test('a departmental batch can only be rejected, and the rejection is audited', async () => {
    const { json: { code } } = await submit(submitter, GOOD);
    const approve = await app.call('PATCH', `/api/batches/${code}/stage`, { token: reviewer.token, body: { stage: 'approved' } });
    assert.equal(approve.status, 400);
    const reject = await app.call('PATCH', `/api/batches/${code}/stage`, {
      token: reviewer.token, body: { stage: 'rejected', comments: 'Wrong account', notify: false },
    });
    assert.equal(reject.status, 200);
    assert.equal((await lastAudit(pool, 'batch.reject', code)).metadata.comments, 'Wrong account');
  });

  test('concurrent rejections of one batch: one wins, one review is recorded', async () => {
    const { json: { code } } = await submit(submitter, GOOD);
    const reject = () => app.call('PATCH', `/api/batches/${code}/stage`, {
      token: reviewer.token, body: { stage: 'rejected', comments: 'Race', notify: false },
    });
    const results = await Promise.all([reject(), reject(), reject(), reject()]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400, 400]);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM batch_reviews r JOIN batch_archives b ON b.batch_id = r.batch_id
        WHERE b.code = $1 AND r.status = 'rejected'`, [code]);
    assert.equal(rows[0].n, 1, 'one review record, so one submitter email');
  });

  test('a stage change is not kept when its review record cannot be written', async () => {
    const { json: { code } } = await submit(submitter, GOOD);
    await pool.query(`CREATE OR REPLACE FUNCTION batch_test_refuse() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'refused by test'; END; $$ LANGUAGE plpgsql`);
    await pool.query('CREATE TRIGGER batch_test_refuse BEFORE INSERT ON batch_reviews FOR EACH ROW EXECUTE FUNCTION batch_test_refuse()');
    try {
      const res = await app.call('PATCH', `/api/batches/${code}/stage`, {
        token: reviewer.token, body: { stage: 'rejected', notify: false },
      });
      assert.equal(res.status, 500);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS batch_test_refuse ON batch_reviews');
    }
    assert.equal((await stored(code)).stage, 'submitted', 'the batch is still awaiting review');
  });

  test('only an admin deletes a batch, and the audit log keeps what was deleted', async () => {
    const { json: { code } } = await submit(submitter, GOOD);
    assert.equal((await app.call('DELETE', `/api/batches/${code}`, { token: reviewer.token })).status, 403);
    assert.equal((await app.call('DELETE', `/api/batches/${code}`, { token: admin.token })).status, 204);
    assert.equal(await stored(code), undefined);
    const audit = await lastAudit(pool, 'batch.delete', code);
    assert.equal(audit.before.code, code);
    assert.equal(audit.actor_id, admin.reviewer.id);
  });

  test('the audit log cannot be changed or emptied', async () => {
    await submit(submitter, GOOD);
    await assert.rejects(() => pool.query("UPDATE audit_log SET action = 'x' WHERE action = 'batch.submit'"), /append-only/);
    await assert.rejects(() => pool.query("DELETE FROM audit_log WHERE action = 'batch.submit'"), /append-only/);
    await assert.rejects(() => pool.query('TRUNCATE audit_log'), /append-only/);
  });
});
