import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { accountBudget, usesAccountBudget } from './employeeApiLimit.js';

test('HR and Fit for Duty are budgeted per account, everything else per address', () => {
  for (const path of ['/api/hr', '/api/hr/leave', '/hr/leave', '/api/public-health/sessions', '/public-health/participants']) {
    assert.equal(usesAccountBudget(path), true, path);
  }
  for (const path of ['/api/batches', '/api/hrx', '/api/public-healthy', '/api', '', null]) {
    assert.equal(usesAccountBudget(path), false, String(path));
  }
});

test('one Fit for Duty login can scan a whole session of 640; HR keeps its own 300', async () => {
  const app = express();
  app.use((req, _res, next) => { req.user = { id: 'limit-test' }; next(); });
  app.use((req, res, next) => accountBudget(req.path)(req, res, next));
  app.use((_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const statuses = async (path, times) => {
    const seen = [];
    for (let i = 0; i < times; i += 1) seen.push((await fetch(base + path, { method: 'POST' })).status);
    return seen;
  };
  try {
    assert.ok((await statuses('/api/public-health/sessions/s/attendance', 700)).every((status) => status === 200));
    const hr = await statuses('/api/hr/leave', 301);
    assert.equal(hr.lastIndexOf(200), 299, 'the same login still has its full HR budget');
    assert.equal(hr.at(-1), 429);
  } finally {
    server.close();
  }
});
