import assert from 'node:assert/strict';
import test from 'node:test';
import { usesAccountBudget } from './employeeApiLimit.js';

test('HR and Fit for Duty are budgeted per account, everything else per address', () => {
  for (const path of ['/api/hr', '/api/hr/leave', '/hr/leave', '/api/public-health/sessions', '/public-health/participants']) {
    assert.equal(usesAccountBudget(path), true, path);
  }
  for (const path of ['/api/batches', '/api/hrx', '/api/public-healthy', '/api', '', null]) {
    assert.equal(usesAccountBudget(path), false, String(path));
  }
});
