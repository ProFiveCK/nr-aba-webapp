import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { addDays } from './fitForDutyRules.js';
import { inProgramme, monitoringReport, monthsOf, movesUp } from './fitForDutyMonitoring.js';

// Mondays and Thursdays from Monday 2 November 2026 to Monday 30 November.
const sessions = Array.from({ length: 5 }, (_, w) => [
  { id: `mon${w}`, held_on: addDays('2026-11-02', w * 7), points: 1 },
  { id: `thu${w}`, held_on: addDays('2026-11-05', w * 7), points: 1 },
]).flat().filter((s) => s.held_on <= '2026-11-30');
const rules = [
  { code: 'LV1', phase_weeks: 2, attendance_percent: 100 },
  { code: 'LV2', phase_weeks: 2, attendance_percent: 50 },
];
const person = (id, over = {}) => ({ id, enrolled_on: '2026-11-02', status: 'active', withdrawn_on: null, department_code: '12', department_name: 'Treasury', ...over });

describe('fit for duty monitoring', () => {
  test('who was in the programme in a period', () => {
    assert.equal(inProgramme(person('a'), '2026-11-01', '2026-11-30'), true);
    assert.equal(inProgramme(person('a', { enrolled_on: '2026-12-01' }), '2026-11-01', '2026-11-30'), false);
    assert.equal(inProgramme(person('a', { status: 'inactive', withdrawn_on: '2026-10-31' }), '2026-11-01', '2026-11-30'), false);
    assert.equal(inProgramme(person('a', { status: 'inactive', withdrawn_on: '2026-11-01' }), '2026-11-01', '2026-11-30'), true);
    assert.equal(inProgramme(person('a', { status: 'inactive' }), '2026-11-01', '2026-11-30'), false, 'left on an unknown day');
  });

  test('months are cut to the period, and moves up are counted from the level left', () => {
    assert.deepEqual(monthsOf('2026-11-15', '2027-01-10'), [
      { month: '2026-11', from: '2026-11-15', to: '2026-11-30' },
      { month: '2026-12', from: '2026-12-01', to: '2026-12-31' },
      { month: '2027-01', from: '2027-01-01', to: '2027-01-10' },
    ]);
    assert.deepEqual(movesUp([{ level: 'LV0' }, { level: 'LV1', since: '2026-11-09' }, { level: 'LV2', since: '2026-12-01' }, { level: 'LV1', since: '2027-01-04' }]),
      [{ from: 'LV0', on: '2026-11-09' }, { from: 'LV1', on: '2026-12-01' }]);
  });

  test('participation, attendance, retention, phases passed and moves up for a period', () => {
    const all = new Set(sessions.map((s) => s.id));
    const report = monitoringReport({
      from: '2026-11-01',
      to: '2026-12-31',
      today: '2026-12-02',
      people: [
        person('ana'), // every session; passed LV1 and moved up to LV2 on 16 November, then passed that phase too
        person('ben', { status: 'inactive', withdrawn_on: '2026-11-20' }), // came to nothing and left
        person('cat', { status: 'inactive', department_code: '21' }), // left on an unknown day: not counted
        person('dan', { enrolled_on: '2026-11-25', department_code: null, department_name: null }), // new, at LV0
      ],
      spells: new Map([
        ['ana', [{ level: 'LV1', since: '2026-11-02', until: '2026-11-16' }, { level: 'LV2', since: '2026-11-16', until: null }]],
        ['dan', [{ level: 'LV0', since: '2026-11-25', until: null }]],
      ]),
      sessions,
      attended: new Map([['ana', all], ['dan', new Set(['thu3', 'mon4'])]]),
      excused: new Map(),
      rules,
      objectives: [{ id: 'o1', objective: 'Keep people in', indicator: 'retention', target: '90.00' }, { id: 'o2', objective: 'Run sessions', indicator: 'sessions', target: '8.00' }],
    });

    assert.deepEqual(report.totals, {
      participants: 3, attended: 2, withdrew: 1, phases: 3, passed: 2, moved_up: 1,
      participation: 67, attendance: 65, retention: 67, pass_rate: 67, sessions: 9,
    });
    assert.deepEqual(report.levels.map(({ level, phases, passed, pass_rate: rate, moved_up: up }) => [level, phases, passed, rate, up]), [
      ['LV0', 0, 0, null, 0], ['LV1', 2, 1, 50, 1], ['LV2', 1, 1, 100, 0], ['LV3', 0, 0, null, 0],
    ]);
    assert.deepEqual(report.departments.map((d) => [d.department_code, d.participants, d.participation, d.retention, d.phases, d.pass_rate]), [
      ['12', 2, 50, 50, 3, 67], [null, 1, 100, 100, 0, null],
    ]);
    assert.deepEqual(report.months, [
      { month: '2026-11', participants: 3, attended: 2, participation: 67, attendance: 65, sessions: 9 },
      { month: '2026-12', participants: 2, attended: 0, participation: null, attendance: null, sessions: 0 }, // nothing held yet
    ]);
    assert.deepEqual(report.objectives.map(({ id, actual, met, target }) => [id, actual, met, target]), [['o1', 67, false, 90], ['o2', 9, true, 8]]);
  });
});
