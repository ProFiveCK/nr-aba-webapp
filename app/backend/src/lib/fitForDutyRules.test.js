import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  addDays, attendedNothing, bankDetailsComplete, cardLabel, clashingPayDates, duplicatesOf, levelProgress, nameKey, newCardCode, nextLevel,
  entryPays, financialYearEnd, paidByDefault, payDatesLeft, phaseRule, plannedDates, pointsNeeded, possibleDuplicates, scaleCounts,
  payWindow, phaseMet, readCardCode, readyLevel, registrationMissing, screeningStatus, tally, verificationMissing,
} from './fitForDutyRules.js';

// Two programmes a week, each session worth a point, from Monday 2 November 2026.
const weeklySessions = (weeks, start = '2026-11-02') => Array.from({ length: weeks }, (_, w) => [
  { id: `mon${w}`, held_on: addDays(start, w * 7), points: 1 },
  { id: `thu${w}`, held_on: addDays(start, w * 7 + 3), points: 1 },
]).flat();

describe('dates', () => {
  test('adding days crosses months and years', () => {
    assert.equal(addDays('2026-11-30', 1), '2026-12-01');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  });
});

describe('cards', () => {
  test('a new code reads back from its printed label', () => {
    const code = newCardCode();
    assert.match(code, /^[2-9A-HJKMNP-Z]{8}$/);
    assert.equal(cardLabel(code), `FFD-${code.slice(0, 4)}-${code.slice(4)}`);
    assert.equal(readCardCode(cardLabel(code)), code);
  });

  test('a code is read however it was scanned or typed', () => {
    assert.equal(readCardCode('FFD-K7QM-2XPA'), 'K7QM2XPA');
    assert.equal(readCardCode('ffd k7qm 2xpa'), 'K7QM2XPA');
    assert.equal(readCardCode('K7QM2XPA'), 'K7QM2XPA');
  });

  test('anything else is not a card', () => {
    assert.equal(readCardCode('https://example.com'), null);
    assert.equal(readCardCode('FFD-K7QM-2XP'), null);
    assert.equal(readCardCode('FFD-K7QM-2XP0'), null, '0 is never used on a card');
    assert.equal(readCardCode(''), null);
    assert.equal(readCardCode(null), null);
  });
});

describe('attendance', () => {
  const sessions = [
    { id: 'a', held_on: '2026-11-02', points: 1 },
    { id: 'b', held_on: '2026-11-05', points: 2 },
    { id: 'c', held_on: '2026-11-09', points: 1 },
  ];

  test('a tally counts sessions and points between two dates, inclusive', () => {
    assert.deepEqual(tally(sessions, new Set(['a', 'b']), '2026-11-02', '2026-11-05'), { held: 2, attended: 2, available: 3, earned: 3, excused: 0 });
    assert.deepEqual(tally(sessions, new Set(['a']), '2026-11-01', '2026-11-30'), { held: 3, attended: 1, available: 4, earned: 1, excused: 0 });
  });

  test('a session missed while excused counts neither for nor against them; one they came to anyway still counts', () => {
    const away = [{ starts_on: '2026-11-04', ends_on: '2026-11-09' }];
    assert.deepEqual(tally(sessions, new Set(['a']), '2026-11-01', '2026-11-30', away), { held: 1, attended: 1, available: 1, earned: 1, excused: 2 });
    assert.deepEqual(tally(sessions, new Set(['a', 'c']), '2026-11-01', '2026-11-30', away), { held: 2, attended: 2, available: 2, earned: 2, excused: 1 });
    assert.equal(attendedNothing(tally(sessions, new Set(), '2026-11-05', '2026-11-09', away)), false, 'a fortnight fully excused is not a fortnight missed');
  });

  test('points needed are what is still to earn for the share of points on offer so far', () => {
    assert.equal(pointsNeeded({ available: 10, earned: 6 }, 80), 2);
    assert.equal(pointsNeeded({ available: 10, earned: 9 }, 80), 0);
    assert.equal(pointsNeeded({ available: 3, earned: 2 }, 75), 1, 'part points round up');
    assert.equal(pointsNeeded({ available: 0, earned: 0 }, 100), 0);
  });

  test('attending nothing needs sessions to have been held', () => {
    assert.equal(attendedNothing({ held: 2, attended: 0 }), true);
    assert.equal(attendedNothing({ held: 0, attended: 0 }), false);
    assert.equal(attendedNothing({ held: 2, attended: 1 }), false);
  });

  test('a phase is met by the share of points earned, never with nothing on offer', () => {
    assert.equal(phaseMet({ available: 4, earned: 4 }, 100), true);
    assert.equal(phaseMet({ available: 4, earned: 3 }, 100), false);
    assert.equal(phaseMet({ available: 4, earned: 3 }, 75), true);
    assert.equal(phaseMet({ available: 0, earned: 0 }, 100), false);
  });
});

describe('moving up', () => {
  const progress = (attended, today, overrides = {}) => levelProgress({
    level: 'LV1', since: '2026-11-02', today, phaseWeeks: 4, percent: 100,
    sessions: weeklySessions(12), attended: new Set(attended), ...overrides,
  });
  const all = (weeks) => weeklySessions(weeks).map((s) => s.id);

  test('the first phase runs from the day the level was reached', () => {
    const { phase, completed_phases: done, ready_level: ready } = progress([], '2026-11-10');
    assert.deepEqual([phase.number, phase.start, phase.end], [1, '2026-11-02', '2026-11-29']);
    assert.deepEqual([phase.held, phase.attended], [3, 0], 'only sessions held so far count');
    assert.equal(phase.on_track, false);
    assert.deepEqual([done.length, ready], [0, null]);
  });

  test('attending every session of a completed phase makes them ready for the next level', () => {
    const result = progress(all(4), '2026-12-01');
    assert.equal(result.phase.number, 2);
    assert.equal(result.completed_phases[0].met, true);
    assert.deepEqual([result.completed_phases[0].held, result.completed_phases[0].attended], [8, 8]);
    assert.equal(result.ready_level, 'LV2');
  });

  test('missing one session in a phase leaves them where they are at 100%', () => {
    const missedOne = all(4).filter((id) => id !== 'thu2');
    assert.equal(progress(missedOne, '2026-12-01').ready_level, null);
    assert.equal(progress(missedOne, '2026-12-01', { percent: 85 }).ready_level, 'LV2', '7 of 8 is 87.5%');
  });

  test('a phase still running never makes anyone ready, however well it goes', () => {
    const { phase, ready_level: ready } = progress(all(4), '2026-11-24');
    assert.deepEqual([phase.number, phase.attended, phase.held, phase.on_track], [1, 7, 7, true]);
    assert.equal(ready, null);
  });

  test('a met phase stays to their credit while the move waits for an officer', () => {
    const firstOnly = all(4);
    const result = progress(firstOnly, '2027-01-04');
    assert.equal(result.completed_phases.length, 2);
    assert.deepEqual(result.completed_phases.map((p) => p.met), [true, false]);
    assert.equal(result.ready_level, 'LV2');
  });

  test('a phase with no sessions held is not met', () => {
    const quiet = progress([], '2026-12-01', { sessions: [] });
    assert.equal(quiet.completed_phases[0].met, false);
    assert.equal(quiet.phase.on_track, true, 'nothing held yet, nothing missed');
  });

  test('each level has its own phase length and share, 12 weeks and 100% unless set', () => {
    const tiers = [{ code: 'LV1', phase_weeks: 4, attendance_percent: 75 }, { code: 'LV2', phase_weeks: 8, attendance_percent: 90 }];
    assert.deepEqual(phaseRule(tiers, 'LV2'), { phaseWeeks: 8, percent: 90 });
    assert.deepEqual(phaseRule(tiers, 'LV3'), { phaseWeeks: 12, percent: 100 });
    const missedTwo = all(4).filter((id) => !['mon1', 'thu2'].includes(id));
    assert.equal(progress(missedTwo, '2026-12-01', phaseRule(tiers, 'LV1')).ready_level, 'LV2', '6 of 8 is 75%');
  });

  test('an excused week leaves the phase met, and the current phase says what is still needed', () => {
    const away = [{ starts_on: '2026-11-16', ends_on: '2026-11-22' }];
    const skippedWeek = all(4).filter((id) => !['mon2', 'thu2'].includes(id));
    assert.equal(progress(skippedWeek, '2026-12-01').ready_level, null);
    const excused = progress(skippedWeek, '2026-12-01', { excused: away });
    assert.equal(excused.ready_level, 'LV2');
    assert.deepEqual([excused.completed_phases[0].held, excused.completed_phases[0].excused], [6, 2]);
    const running = progress(['mon0'], '2026-11-10', { percent: 50 });
    assert.deepEqual([running.phase.available, running.phase.earned, running.phase.needed, running.phase.percent], [3, 1, 1, 50]);
  });

  test('the top level has nowhere to move, and LV0 earns its way back to LV1', () => {
    assert.equal(progress(all(4), '2026-12-01', { level: 'LV3' }).ready_level, null);
    assert.equal(progress(all(4), '2026-12-01', { level: 'LV0' }).ready_level, 'LV1');
    assert.equal(nextLevel('LV2'), 'LV3');
  });
});

describe('registration', () => {
  const complete = {
    date_of_birth: '1990-05-06', phone: '557 1234', department_profile_id: 'dept',
    emergency_contact_name: 'Kin', emergency_contact_phone: '557 9876', bank_bsb: '064-000', bank_account: '12345678',
  };

  test('a registration with every needed detail is complete, with no consent date asked for', () => {
    assert.deepEqual(registrationMissing({ ...complete, consent_on: null }), []);
  });

  test('what is missing is listed in a fixed order', () => {
    assert.deepEqual(registrationMissing({ full_name: 'Only A Name' }),
      ['date of birth', 'phone', 'department', 'emergency contact', 'bank details']);
    assert.deepEqual(registrationMissing({ ...complete, phone: '  ', bank_account: '1234' }), ['phone', 'bank details']);
  });

  test('an emergency contact needs a name and a phone, or the entry made before they were separate', () => {
    assert.deepEqual(registrationMissing({ ...complete, emergency_contact_phone: null }), ['emergency contact']);
    assert.deepEqual(registrationMissing({ ...complete, emergency_contact_name: null, emergency_contact_phone: null, emergency_contact: 'Kin 557 9876' }), []);
  });
});

describe('duplicates', () => {
  const jane = { id: 'j1', full_name: 'Jane DOE', date_of_birth: '1990-05-06', phone: '+674 557 1234', bank_bsb: '064-000', bank_account: '1234 5678' };

  test('names match whatever their case, punctuation, spacing or word order', () => {
    assert.equal(nameKey('  Doe,  Jane '), nameKey('jane doe'));
    assert.notEqual(nameKey('Jane Doe'), nameKey('Jane Dow'));
  });

  test('the same name and birthday, phone or bank account is a possible duplicate', () => {
    const others = [
      { id: 'a', full_name: 'Doe Jane', date_of_birth: '1990-05-06' },
      { id: 'b', full_name: 'Someone Else', phone: '5571234' },
      { id: 'c', full_name: 'Another', bank_bsb: '064000', bank_account: '12345678' },
      { id: 'd', full_name: 'Jane Doe', date_of_birth: '1991-05-06', phone: '557 12', bank_account: '12345678' },
    ];
    assert.deepEqual(duplicatesOf(jane, others), [
      { id: 'a', reason: 'name and date of birth' }, { id: 'b', reason: 'phone' }, { id: 'c', reason: 'bank account' },
    ]);
  });

  test('a group is keyed by what is shared and who shares it', () => {
    const groups = possibleDuplicates([jane, { id: 'j2', full_name: 'Other', phone: '557-1234' }, { id: 'x', full_name: 'Alone' }]);
    assert.deepEqual(groups, [{ key: 'phone:j1,j2', reason: 'phone', ids: ['j1', 'j2'] }]);
  });
});

describe('screening', () => {
  const items = [{ id: 'bp' }, { id: 'eyes' }, { id: 'bloods' }];

  test('screening is complete when every item on the checklist is done or not applicable', () => {
    assert.deepEqual(screeningStatus(items, new Set(['bp', 'eyes', 'bloods'])), { total: 3, pending: 0, complete: true });
    assert.deepEqual(screeningStatus(items, new Set(['bp'])), { total: 3, pending: 2, complete: false });
  });

  test('checks against items no longer on the checklist do not count, and no checklist screens nobody', () => {
    assert.deepEqual(screeningStatus(items.slice(0, 1), new Set(['retired'])), { total: 1, pending: 1, complete: false });
    assert.deepEqual(screeningStatus([], new Set()), { total: 0, pending: 0, complete: false });
  });
});

describe('pay', () => {
  test('the pay window is the 14 days before the pay date', () => {
    assert.deepEqual(payWindow('2026-12-04'), { from: '2026-11-20', to: '2026-12-03' });
  });

  test('a pay run within 13 days of another would pay some of the same days', () => {
    assert.deepEqual(clashingPayDates('2026-12-04'), { from: '2026-11-21', to: '2026-12-17' });
    // The next fortnightly run starts paying the day after this one stops.
    assert.equal(payWindow('2026-12-18').from, addDays(payWindow('2026-12-04').to, 1));
  });

  test('a pay run leaves out LV0 and anyone who came to none of the sessions held', () => {
    assert.equal(paidByDefault('LV1', { held: 4, attended: 1 }), true);
    assert.equal(paidByDefault('LV1', { held: 4, attended: 0 }), false);
    assert.equal(paidByDefault('LV1', { held: 0, attended: 0 }), true, 'no sessions held, nobody is left out');
    assert.equal(paidByDefault('LV0', { held: 4, attended: 4 }), false);
    assert.equal(paidByDefault('LV1', { held: 4, attended: 4 }, 'Under review'), false, 'a held payment is left out');
  });

  test('a row pays its allowance when included, plus any repayment', () => {
    assert.equal(entryPays({ active: true, amount: '100.00', repayment: '0' }), 100);
    assert.equal(entryPays({ active: false, amount: '100.00', repayment: '100.00' }), 100);
    assert.equal(entryPays({ active: true, amount: '150.00', repayment: '100.00' }), 250);
  });

  test('pay dates left run a fortnight apart, in step with the latest run, to 30 June', () => {
    assert.equal(financialYearEnd('2026-12-02'), '2027-06-30');
    assert.equal(financialYearEnd('2027-06-30'), '2027-06-30');
    assert.equal(financialYearEnd('2027-07-01'), '2028-06-30');
    const left = payDatesLeft('2026-11-20', '2026-12-02');
    assert.deepEqual(left.slice(0, 2), ['2026-12-04', '2026-12-18']);
    assert.equal(left.at(-1), '2027-06-18');
    assert.equal(left.length, 15);
    assert.deepEqual(payDatesLeft('2027-01-15', '2026-12-02').slice(0, 1), ['2026-12-04'], 'a later draft still counts the dates before it');
    assert.equal(payDatesLeft(null, '2027-06-30').length, 1);
  });

  test('a programme meets once, or on its weekdays up to the last day', () => {
    assert.deepEqual(plannedDates('2027-02-15'), ['2027-02-15']);
    // Mondays and Thursdays from Monday 15 February to Monday 1 March 2027.
    assert.deepEqual(plannedDates('2027-02-15', '2027-03-01', [1, 4]), ['2027-02-15', '2027-02-18', '2027-02-22', '2027-02-25', '2027-03-01']);
    assert.deepEqual(plannedDates('2027-02-15', '2027-02-20', [0]), []);
  });

  test('a level mix scales to the target and still adds up to it', () => {
    assert.deepEqual(scaleCounts([10, 20, 10, 0], 640), [160, 320, 160, 0]);
    assert.deepEqual(scaleCounts([1, 1, 1], 640), [214, 213, 213]);
    assert.deepEqual(scaleCounts([0, 0], 640), [0, 0]);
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

describe('Level 0 until verified', () => {
  const none = { total: 0, pending: 0, complete: false };
  const pending = { total: 2, pending: 1, complete: false };
  const done = { total: 2, pending: 0, complete: true };

  test('verification needs a complete registration, and screening once there is a checklist', () => {
    assert.deepEqual(verificationMissing([], none), [], 'with no checklist, a complete registration is enough');
    assert.deepEqual(verificationMissing(['phone'], none), ['phone']);
    assert.deepEqual(verificationMissing(['phone'], pending), ['phone', 'screening']);
    assert.deepEqual(verificationMissing([], done), []);
  });

  test('someone at LV0 is ready for LV1 once verified', () => {
    assert.equal(readyLevel({ level: 'LV0', phaseReady: null, unverified: [] }), 'LV1');
    assert.equal(readyLevel({ level: 'LV0', phaseReady: 'LV1', unverified: ['screening'] }), null);
    assert.equal(readyLevel({ level: 'LV1', phaseReady: 'LV2', unverified: ['phone'] }), 'LV2', 'above LV0 the phase decides');
    assert.equal(readyLevel({ level: 'LV1', phaseReady: null, unverified: [] }), null);
  });
});
