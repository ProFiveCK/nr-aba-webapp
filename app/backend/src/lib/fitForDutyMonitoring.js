/**
 * Fit for Duty monitoring and evaluation for a reporting period, worked out
 * from what the programme already records: who took part and attended, who
 * left, the phases completed and passed, and who moved up; overall, by
 * level, by department and by month, and each objective against its target.
 *
 * Participation is the share of participants who attended at least once, of
 * those who had a session to attend; attendance is the share of sessions held
 * that they attended, excused days left out, as progress counts them. Retention is the share of participants
 * who did not leave in the period.
 */
import { PUBLIC_HEALTH_TIERS, addDays, levelProgress, levelRank, phaseRule, tally } from './fitForDutyRules.js';

/** What an objective can be measured by: the report's totals. */
export const INDICATORS = ['participants', 'participation', 'attendance', 'retention', 'pass_rate', 'sessions'];

const percent = (part, whole) => (whole > 0 ? Math.round((100 * part) / whole) : null);
const earlier = (a, b) => (b && b < a ? b : a);
const later = (a, b) => (b && b > a ? b : a);
const within = (date, from, to) => Boolean(date) && date >= from && date <= to;

/**
 * In the programme at some time from `from` to `to`: joined by `to` and not
 * gone before `from`. Someone inactive with no day of leaving is unknown,
 * so is left out.
 */
export function inProgramme(person, from, to) {
  if (person.enrolled_on && person.enrolled_on > to) return false;
  if (person.status === 'inactive' && !person.withdrawn_on) return false;
  return !person.withdrawn_on || person.withdrawn_on >= from;
}

/**
 * Each phase a participant completed at each level above LV0 they have held
 * (`spells`, oldest first, as `{ level, since, until }`, `until` being the
 * day the next level began). A phase completes after its last day; nothing
 * completes after they left (`leftOn`) or after `today`.
 */
export function phaseOutcomes({ spells, leftOn = null, today, rules, sessions, attended, excused = [] }) {
  const outcomes = [];
  for (const spell of spells) {
    if (spell.level === 'LV0') continue;
    const end = earlier(earlier(today, spell.until), leftOn);
    const { completed_phases: phases } = levelProgress({
      level: spell.level, since: spell.since, today: end, ...phaseRule(rules, spell.level), sessions, attended, excused,
    });
    for (const phase of phases) outcomes.push({ level: spell.level, end: phase.end, met: phase.met });
  }
  return outcomes;
}

/** Moves to a higher level, as `{ from, on }`. */
export function movesUp(spells) {
  return spells.slice(1).flatMap((spell, i) => (levelRank(spell.level) > levelRank(spells[i].level) ? [{ from: spells[i].level, on: spell.since }] : []));
}

/** The calendar months from `from` to `to`, each cut to the period. */
export function monthsOf(from, to) {
  const months = [];
  for (let start = from; start <= to;) {
    const next = addDays(`${start.slice(0, 7)}-01`, 32).slice(0, 7);
    const last = addDays(`${next}-01`, -1);
    months.push({ month: start.slice(0, 7), from: start, to: earlier(to, last) });
    start = `${next}-01`;
  }
  return months;
}

const blank = () => ({ participants: 0, offered: 0, attended: 0, held: 0, came: 0, withdrew: 0, phases: 0, passed: 0, moved_up: 0 });

function rates({ held, came, offered, ...counts }) {
  return {
    ...counts,
    participation: percent(counts.attended, offered),
    attendance: percent(came, held),
    retention: percent(counts.participants - counts.withdrew, counts.participants),
    pass_rate: percent(counts.passed, counts.phases),
  };
}

/**
 * The report. `people` carry `id`, `enrolled_on`, `status`, `withdrawn_on`,
 * `department_code` and `department_name`; `spells` maps a participant to
 * their levels (none means LV1 since joining); `sessions` are the sessions
 * that count, `attended` and `excused` map participants to their sessions
 * and excused days, `rules` are the levels' phase rules.
 */
export function monitoringReport({ from, to, today, people, spells, sessions, attended, excused, rules, objectives = [] }) {
  const inPeriod = sessions.filter((s) => within(s.held_on, from, to));
  const total = blank();
  const levels = new Map(PUBLIC_HEALTH_TIERS.map((level) => [level, { level, ...blank() }]));
  const departments = new Map();
  const months = monthsOf(from, to).map((m) => ({ ...m, sessions: inPeriod.filter((s) => within(s.held_on, m.from, m.to)), ...blank() }));

  for (const person of people) {
    const key = person.department_code ?? null;
    if (!departments.has(key)) departments.set(key, { department_code: key, department_name: person.department_name ?? null, ...blank() });
    const counted = [total, departments.get(key)];
    const mine = attended.get(person.id) || new Set();
    const away = excused.get(person.id) || [];
    const joined = person.enrolled_on || from;

    const take = (rows, start, end, list) => {
      if (!inProgramme(person, start, end)) return;
      const t = tally(list, mine, later(start, joined), earlier(end, person.withdrawn_on), away);
      for (const row of rows) {
        row.participants += 1;
        if (t.held) row.offered += 1;
        row.held += t.held;
        row.came += t.attended;
        if (t.attended) row.attended += 1;
        if (within(person.withdrawn_on, start, end)) row.withdrew += 1;
      }
    };
    take(counted, from, to, inPeriod);
    for (const m of months) take([m], m.from, m.to, m.sessions);

    if (person.status === 'inactive' && !person.withdrawn_on) continue;
    const mySpells = spells.get(person.id) ?? [{ level: 'LV1', since: joined, until: null }];
    for (const outcome of phaseOutcomes({ spells: mySpells, leftOn: person.withdrawn_on, today, rules, sessions, attended: mine, excused: away })) {
      if (!within(outcome.end, from, to)) continue;
      for (const row of [...counted, levels.get(outcome.level)]) {
        row.phases += 1;
        if (outcome.met) row.passed += 1;
      }
    }
    for (const move of movesUp(mySpells)) {
      if (within(move.on, from, to)) for (const row of [...counted, levels.get(move.from)]) row.moved_up += 1;
    }
  }

  const totals = { ...rates(total), sessions: inPeriod.length };
  return {
    from,
    to,
    totals,
    levels: [...levels.values()].map(({ level, phases, passed, moved_up: movedUp }) => ({
      level, phases, passed, pass_rate: percent(passed, phases), moved_up: movedUp,
    })),
    departments: [...departments.values()]
      .filter((d) => d.participants || d.phases || d.moved_up)
      .map(rates)
      .sort((a, b) => (a.department_code === null) - (b.department_code === null) || String(a.department_code).localeCompare(String(b.department_code))),
    months: months.map(({ month, sessions: list, from: _f, to: _t, ...counts }) => {
      const { participants, attended: people, participation, attendance } = rates(counts);
      return { month, participants, attended: people, participation, attendance, sessions: list.length };
    }),
    objectives: objectives.map((o) => {
      const actual = totals[o.indicator] ?? null;
      return { ...o, target: Number(o.target), actual, met: actual !== null && actual >= Number(o.target) };
    }),
  };
}
