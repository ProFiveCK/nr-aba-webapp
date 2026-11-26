/**
 * Fit for Duty printouts. Each builds escaped HTML and hands it to the portal's
 * print window. They print in black and white, so changes and flags are words
 * and arrows, never colour alone.
 */
import { escapeHtml, printReport } from '../../lib/print';
import { formatDate, todayIsoDate } from '../../lib/date';
import {
  LEVELS, LEVEL_CHANGE_TEXT, ageFrom, change, formatNumber, formatValue, goalText, healthyRangeText, kpiByCode, money, rangeFlag,
} from '../../features/public-health/format';
import type {
  PublicHealthKpi, PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthTier,
} from '../../features/public-health/types';

const e = (value: unknown) => escapeHtml(String(value ?? ''));

const STYLES = `
  h2 { font-size: 14px; margin: 20px 0 6px; padding-bottom: 3px; border-bottom: 1.5px solid #111827; }
  dl.grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px 18px; margin: 0; font-size: 12px; }
  dl.grid dt { color: #6b7280; font-size: 9.5px; text-transform: uppercase; letter-spacing: .05em; }
  dl.grid dd { margin: 0 0 7px; font-weight: 600; }
  .muted { color: #6b7280; }
  .small { font-size: 10.5px; }
  .callout { border: 1.5px solid #111827; border-radius: 4px; padding: 8px 10px; margin: 12px 0 4px; font-size: 12.5px; font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .sign { display: flex; gap: 36px; margin-top: 42px; font-size: 11px; }
  .sign div { flex: 1; border-top: 1px solid #111827; padding-top: 4px; }
  .sheet td { height: 30px; }
  .notes { white-space: pre-wrap; font-size: 12px; }
  tr { page-break-inside: avoid; }
  thead { display: table-header-group; }
`;
const PORTRAIT = '@page { size: A4 portrait; margin: 14mm; }';
const LANDSCAPE = '@page { size: A4 landscape; margin: 10mm; }';

function printed() {
  return `Printed ${formatDate(todayIsoDate())}`;
}

function changeCell(kpi: PublicHealthKpi, from: number | undefined, to: number | undefined) {
  const c = change(kpi, from, to);
  if (!c) return '—';
  const arrow = c.delta > 0 ? '▲' : c.delta < 0 ? '▼' : '';
  const word = c.better === null ? '' : c.better ? ' better' : ' worse';
  return `${arrow} ${e(c.text)}${word}`;
}

function flagText(kpi: PublicHealthKpi, value: number | undefined) {
  const flag = rangeFlag(kpi, value);
  return flag === 'above' ? 'Above healthy range' : flag === 'below' ? 'Below healthy range' : '';
}

/** One participant: details, level, goals, results, every check-in and level change. */
export function printParticipantReport(record: PublicHealthParticipantRecord, kpis: PublicHealthKpi[], { showAllowance }: { showAllowance: boolean }) {
  const byCode = kpiByCode(kpis);
  const age = ageFrom(record.date_of_birth);
  const details: [string, string][] = [
    ['Reference', record.external_ref || '—'],
    ['Date of birth', record.date_of_birth ? `${formatDate(record.date_of_birth)}${age !== null ? ` (${age})` : ''}` : '—'],
    ['Sex', record.sex ? record.sex[0].toUpperCase() + record.sex.slice(1) : '—'],
    ['Phone', record.phone || '—'],
    ['Village', record.village || '—'],
    ['Workplace', record.workplace || '—'],
    ['Enrolled', formatDate(record.enrolled_on)],
    ['Consent signed', formatDate(record.consent_on)],
    ['Level', `${record.current_level}${record.level_since ? ` since ${formatDate(record.level_since)}` : ''}`],
    ...(showAllowance ? [['Allowance', record.current_level === 'LV0' ? 'No payment' : `${money(record.allowance)} per fortnight`] as [string, string]] : []),
    ['Last check-in', formatDate(record.last_assessed_on)],
    ['Next check-in', record.next_due_on ? `${formatDate(record.next_due_on)}${record.check_in_status === 'overdue' ? ' (overdue)' : ''}` : '—'],
    ['Status', record.status === 'active' ? 'Active' : 'Inactive'],
  ];

  const goals = record.all_goals.map((goal) => {
    const kpi = byCode.get(goal.kpi_code);
    const status = goal.status === 'open' ? (goal.met ? 'Met' : 'In progress') : goal.status === 'achieved' ? `Achieved ${formatDate(goal.closed_on)}` : `Withdrawn ${formatDate(goal.closed_on)}`;
    const progress = goal.status !== 'open' ? '' : goal.met ? '100%' : goal.progress === null ? '—' : `${Math.round(goal.progress * 100)}%`;
    return `<tr><td>${e(kpi?.label ?? goal.kpi_code)}</td><td>${goal.target_level}</td><td>${e(goalText(goal, kpi))}</td>`
      + `<td class="num">${kpi ? e(formatValue(kpi, goal.baseline_value)) : ''}</td>`
      + `<td class="num">${kpi && goal.latest_value !== null ? e(formatValue(kpi, goal.latest_value)) : '—'}</td>`
      + `<td class="num">${progress}</td><td>${e(status)}</td><td>${formatDate(goal.due_on)}</td></tr>`;
  }).join('');

  const measured = kpis.filter((kpi) => record.latest[kpi.code]);
  const results = measured.map((kpi) => {
    const first = record.baseline[kpi.code];
    const last = record.latest[kpi.code];
    return `<tr><td>${e(kpi.label)}</td>`
      + `<td class="num">${e(formatValue(kpi, first?.value))}<div class="muted small">${formatDate(first?.assessed_on)}</div></td>`
      + `<td class="num">${e(formatValue(kpi, last.value))}<div class="muted small">${formatDate(last.assessed_on)}</div></td>`
      + `<td class="num">${first && first.assessed_on !== last.assessed_on ? changeCell(kpi, first.value, last.value) : '—'}</td>`
      + `<td>${e(healthyRangeText(kpi)) || '—'}</td><td>${e(flagText(kpi, last.value))}</td></tr>`;
  }).join('');

  const used = kpis.filter((kpi) => record.assessments.some((a) => a.values[kpi.code] !== undefined));
  const history = record.assessments.map((a) => `<tr><td>${formatDate(a.assessed_on)}</td>`
    + used.map((kpi) => `<td class="num">${a.values[kpi.code] !== undefined ? e(formatNumber(kpi, a.values[kpi.code])) : ''}</td>`).join('')
    + `<td>${e(a.assessor)}</td><td class="small">${e(a.notes)}</td></tr>`).join('');

  const levels = record.level_history.map((l) => `<tr><td>${formatDate(l.effective_from)}</td><td>${l.effective_to ? formatDate(l.effective_to) : 'Current'}</td>`
    + `<td>${l.level}</td><td>${e(LEVEL_CHANGE_TEXT[l.reason ?? ''] ?? l.reason)}</td><td>${e(l.notes)}</td><td>${e(l.changed_by)}</td></tr>`).join('');

  const body = `
    <h1>${e(record.full_name)}</h1>
    <div class="meta">Fit for Duty progress report · ${printed()}</div>
    <dl class="grid">${details.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join('')}</dl>
    ${record.ready_level ? `<div class="callout">Ready to move up to ${record.ready_level}: every goal toward it is met.</div>` : ''}
    <h2>Goals</h2>
    ${goals ? `<table><thead><tr><th>Measure</th><th>Toward</th><th>Target</th><th class="right">Baseline</th><th class="right">Latest</th><th class="right">Progress</th><th>Status</th><th>Aim by</th></tr></thead><tbody>${goals}</tbody></table>` : '<p class="muted">No goals set.</p>'}
    <h2>Results: enrolment and latest</h2>
    ${results ? `<table><thead><tr><th>Measure</th><th class="right">First</th><th class="right">Latest</th><th class="right">Change</th><th>Healthy range</th><th>Flag</th></tr></thead><tbody>${results}</tbody></table>` : '<p class="muted">No check-ins recorded.</p>'}
    ${history ? `<h2>Check-in history</h2><table><thead><tr><th>Date</th>${used.map((kpi) => `<th class="right">${e(kpi.label)}${kpi.unit ? `<div class="muted small">${e(kpi.unit)}</div>` : ''}</th>`).join('')}<th>Measured by</th><th>Notes</th></tr></thead><tbody>${history}</tbody></table>` : ''}
    <h2>Level history</h2>
    <table><thead><tr><th>From</th><th>To</th><th>Level</th><th>Change</th><th>Reason</th><th>By</th></tr></thead><tbody>${levels}</tbody></table>
    ${record.health_notes ? `<h2>Health notes</h2><div class="notes">${e(record.health_notes)}</div>` : ''}
    <div class="sign"><div>Participant</div><div>Health specialist</div><div>Fit for Duty officer</div></div>`;
  printReport(`${record.full_name} — Fit for Duty progress`, body, undefined, STYLES + PORTRAIT);
}

/** The whole programme: a summary by level, then everyone's latest results against their first. */
export function printProgressReport(participants: PublicHealthParticipant[], kpis: PublicHealthKpi[], {
  tiers, showAllowance, scope,
}: { tiers: PublicHealthTier[]; showAllowance: boolean; scope: string }) {
  const shown = kpis.filter((kpi) => kpi.active);
  const active = participants.filter((p) => p.status === 'active');
  const levelRows = LEVELS.map((level) => {
    const people = active.filter((p) => p.current_level === level);
    const each = tiers.find((t) => t.code === level)?.monthly_amount ?? 0;
    return `<tr><td>${level}</td><td class="num">${people.length}</td>${showAllowance ? `<td class="num">${level === 'LV0' ? 'No payment' : money(each)}</td><td class="num">${money(people.reduce((sum, p) => sum + p.allowance, 0))}</td>` : ''}</tr>`;
  }).join('');
  const totalCost = active.reduce((sum, p) => sum + p.allowance, 0);
  const counts = [
    ['Active participants', active.length],
    ['Ready to move up', active.filter((p) => p.ready_level).length],
    ['Check-in overdue', active.filter((p) => p.check_in_status === 'overdue').length],
    ['No check-in yet', active.filter((p) => p.check_in_status === 'none').length],
  ];
  const rows = participants.map((p) => `<tr><td>${e(p.full_name)}${p.external_ref ? `<div class="muted small">${e(p.external_ref)}</div>` : ''}</td>`
    + `<td>${e(p.village)}</td><td>${p.current_level}${p.ready_level ? `<div class="small">Ready for ${p.ready_level}</div>` : ''}</td>`
    + `<td>${formatDate(p.last_assessed_on)}${p.check_in_status === 'overdue' ? '<div class="small">Overdue</div>' : ''}</td>`
    + `<td class="num">${p.goals_open ? `${p.goals_met} of ${p.goals_open}` : '—'}</td>`
    + shown.map((kpi) => {
      const last = p.latest[kpi.code];
      const first = p.baseline[kpi.code];
      if (!last) return '<td class="num muted">—</td>';
      const moved = first && first.assessed_on !== last.assessed_on ? `<div class="small">${changeCell(kpi, first.value, last.value)}</div>` : '';
      return `<td class="num">${e(formatNumber(kpi, last.value))}${moved}</td>`;
    }).join('')
    + '</tr>').join('');
  const body = `
    <h1>Fit for Duty programme progress</h1>
    <div class="meta">${e(scope)} · ${participants.length} participant${participants.length === 1 ? '' : 's'} · ${printed()}</div>
    <dl class="grid">${counts.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
    <h2>By level (active participants)</h2>
    <table style="width:auto;min-width:50%"><thead><tr><th>Level</th><th class="right">Participants</th>${showAllowance ? '<th class="right">Allowance each</th><th class="right">Per fortnight</th>' : ''}</tr></thead>
      <tbody>${levelRows}</tbody>
      ${showAllowance ? `<tfoot><tr><th>Total</th><th class="right">${active.length}</th><th></th><th class="right">${money(totalCost)}</th></tr></tfoot>` : ''}</table>
    <h2>Latest results <span class="muted small">(change since first check-in underneath)</span></h2>
    <table><thead><tr><th>Participant</th><th>Village</th><th>Level</th><th>Last check-in</th><th class="right">Goals met</th>${shown.map((kpi) => `<th class="right">${e(kpi.label)}${kpi.unit ? `<div class="muted small">${e(kpi.unit)}</div>` : ''}</th>`).join('')}</tr></thead>
      <tbody>${rows}</tbody></table>`;
  printReport('Fit for Duty programme progress', body, undefined, STYLES + LANDSCAPE);
}

/** A blank sheet for a clinic day: one row per participant, one column per measure. */
export function printCheckInSheet(participants: PublicHealthParticipant[], kpis: PublicHealthKpi[]) {
  const shown = kpis.filter((kpi) => kpi.active && !kpi.calculation);
  const rows = participants.map((p, i) => `<tr><td class="num">${i + 1}</td><td>${e(p.full_name)}${p.external_ref ? `<div class="muted small">${e(p.external_ref)}</div>` : ''}</td>`
    + `<td>${p.current_level}</td><td class="small">${formatDate(p.last_assessed_on)}</td>${shown.map(() => '<td></td>').join('')}<td style="min-width:120px"></td></tr>`).join('');
  const body = `
    <h1>Fit for Duty check-in sheet</h1>
    <div class="meta">Date: ______________________ &nbsp;&nbsp; Measured by: __________________________________ &nbsp;&nbsp; ${printed()}</div>
    <table class="sheet"><thead><tr><th>#</th><th>Participant</th><th>Level</th><th>Last check-in</th>${shown.map((kpi) => `<th>${e(kpi.label)}${kpi.unit ? `<div class="muted small">${e(kpi.unit)}</div>` : ''}</th>`).join('')}<th>Notes</th></tr></thead>
      <tbody>${rows}</tbody></table>
    <p class="muted small">Enter the results on screen afterwards: open the participant and choose Record check-in. BMI is worked out from weight and height.</p>`;
  printReport('Fit for Duty check-in sheet', body, undefined, STYLES + LANDSCAPE);
}

/** The measures catalogue, to take to the specialist to confirm. */
export function printKpiCatalogue(kpis: PublicHealthKpi[]) {
  const better = { lower: 'Lower', higher: 'Higher', none: 'Record only' } as const;
  const rows = kpis.map((kpi) => `<tr><td><strong>${e(kpi.label)}</strong>${kpi.calculation ? '<div class="small muted">Calculated</div>' : ''}</td><td>${e(kpi.unit)}</td>`
    + `<td>${better[kpi.direction]}</td><td>${e(healthyRangeText(kpi)) || '—'}</td>`
    + `<td>${kpi.min_value !== null || kpi.max_value !== null ? `${kpi.min_value ?? '…'} to ${kpi.max_value ?? '…'}` : '—'}</td>`
    + `<td>${kpi.active ? 'Yes' : 'No'}</td><td class="small">${e(kpi.description)}</td><td style="min-width:110px"></td></tr>`).join('');
  const body = `
    <h1>Fit for Duty health measures</h1>
    <div class="meta">For the specialist to confirm: which measures, units, healthy ranges and accepted entry ranges · ${printed()}</div>
    <table><thead><tr><th>Measure</th><th>Unit</th><th>Better</th><th>Healthy range</th><th>Accepted entry range</th><th>In use</th><th>Notes</th><th>Specialist’s changes</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="sign"><div>Confirmed by (specialist)</div><div>Date</div></div>`;
  printReport('Fit for Duty health measures', body, undefined, STYLES + LANDSCAPE);
}

