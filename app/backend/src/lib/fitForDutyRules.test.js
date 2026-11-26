import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  bankDetailsComplete, calculateBmi, defaultComparator, goalProgress, meetsTarget, nextLevel, readyLevel,
} from './fitForDutyRules.js';

const goal = (overrides = {}) => ({
  comparator: 'at_most', target_value: '90', baseline_value: '100', set_on: '2026-11-01', status: 'open', target_level: 'LV2', ...overrides,
});

describe('goal progress', () => {
  test('a value at the target meets an at-most goal, one above it does not', () => {
    assert.equal(meetsTarget('at_most', 90, 90), true);
    assert.equal(meetsTarget('at_most', 90.1, 90), false);
    assert.equal(meetsTarget('at_least', 400, 400), true);
    assert.equal(meetsTarget('at_least', 399, 400), false);
  });

  test('progress runs from the baseline to the target', () => {
    const halfway = goalProgress(goal(), { value: '95', assessed_on: '2026-11-15' });
    assert.deepEqual(halfway, { latest_value: 95, latest_on: '2026-11-15', met: false, progress: 0.5 });
    const there = goalProgress(goal(), { value: '89.5', assessed_on: '2026-11-20' });
    assert.equal(there.met, true);
    assert.equal(there.progress, 1);
  });

  test('going the wrong way shows no progress rather than a negative bar', () => {
    assert.equal(goalProgress(goal(), { value: '104', assessed_on: '2026-11-15' }).progress, 0);
  });

  test('a measurement from before the goal was set is the baseline, not progress', () => {
    const result = goalProgress(goal(), { value: '85', assessed_on: '2026-10-30' });
    assert.equal(result.met, false);
    assert.equal(result.latest_value, null);
    assert.equal(result.progress, 0);
  });

  test('a measurement on the day the goal was set counts', () => {
    assert.equal(goalProgress(goal(), { value: '90', assessed_on: '2026-11-01' }).met, true);
  });

  test('at-least goals move upward', () => {
    const walk = goal({ comparator: 'at_least', baseline_value: '300', target_value: '400' });
    assert.equal(goalProgress(walk, { value: '350', assessed_on: '2026-11-15' }).progress, 0.5);
  });

  test('with no baseline, progress is unknown until the goal is met', () => {
    const noBaseline = goal({ baseline_value: null });
    assert.equal(goalProgress(noBaseline, { value: '95', assessed_on: '2026-11-15' }).progress, null);
    assert.equal(goalProgress(noBaseline, null).met, false);
  });
});

describe('ready to move up', () => {
  const met = (level) => ({ status: 'open', target_level: level, met: true });
  const unmet = (level) => ({ status: 'open', target_level: level, met: false });

  test('every open goal toward the next level must be met', () => {
    assert.equal(readyLevel('LV1', [met('LV2'), met('LV2')]), 'LV2');
    assert.equal(readyLevel('LV1', [met('LV2'), unmet('LV2')]), null);
  });

  test('no goals means nothing to move up to', () => {
    assert.equal(readyLevel('LV1', []), null);
  });

  test('a higher level needs the goals for the levels in between too', () => {
    assert.equal(readyLevel('LV1', [met('LV2'), met('LV3')]), 'LV3');
    assert.equal(readyLevel('LV1', [unmet('LV2'), met('LV3')]), null);
    assert.equal(readyLevel('LV1', [met('LV2'), unmet('LV3')]), 'LV2');
  });

  test('goals can skip a level', () => {
    assert.equal(readyLevel('LV1', [met('LV3')]), 'LV3');
  });

  test('goals toward a level already held are ignored', () => {
    assert.equal(readyLevel('LV2', [unmet('LV2'), met('LV3')]), 'LV3');
    assert.equal(readyLevel('LV3', [met('LV3')]), null);
  });

  test('closed goals do not count', () => {
    assert.equal(readyLevel('LV1', [{ status: 'withdrawn', target_level: 'LV2', met: true }]), null);
  });

  test('LV0 can earn its way back to LV1', () => {
    assert.equal(readyLevel('LV0', [met('LV1')]), 'LV1');
  });
});

describe('helpers', () => {
  test('BMI from kilograms and centimetres, to one decimal place', () => {
    assert.equal(calculateBmi(80, 180), 24.7);
    assert.equal(calculateBmi('95.5', '172'), 32.3);
    assert.equal(calculateBmi(80, null), null);
    assert.equal(calculateBmi(0, 180), null);
  });

  test('comparators follow the direction a measure improves', () => {
    assert.equal(defaultComparator('lower'), 'at_most');
    assert.equal(defaultComparator('higher'), 'at_least');
    assert.equal(defaultComparator('none'), null);
  });

  test('levels step up one at a time and stop at the top', () => {
    assert.equal(nextLevel('LV0'), 'LV1');
    assert.equal(nextLevel('LV2'), 'LV3');
    assert.equal(nextLevel('LV3'), null);
  });

  test('bank details are complete only when an ABA line could be built from them', () => {
    assert.equal(bankDetailsComplete('064-000', '12345678'), true);
    assert.equal(bankDetailsComplete('064000', '1234 5678'), true);
    assert.equal(bankDetailsComplete('', '12345678'), false);
    assert.equal(bankDetailsComplete('064-000', '1234'), false);
    assert.equal(bankDetailsComplete('064-000', '12345O78'), false);
    assert.equal(bankDetailsComplete(null, null), false);
  });
});
