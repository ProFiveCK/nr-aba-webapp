/**
 * Fit for Duty printouts. Each builds escaped HTML and hands it to the portal's
 * print window. They print in black and white, so status is in words, never
 * colour alone.
 */
import { escapeHtml, printReport } from '../../lib/print';
import { formatDate, todayIsoDate } from '../../lib/date';
import {
  LEVELS, LEVEL_CHANGE_TEXT, METHOD_TEXT, ageFrom, attendedText, averageText, money, percentText, phaseText, registrationGap, screeningText,
  share,
} from '../../features/public-health/format';
import { qrSvg } from './qr';
import type {
  PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthProgramme, PublicHealthSession, PublicHealthTier,
} from '../../features/public-health/types';

const e = (value: unknown) => escapeHtml(String(value ?? ''));

const STYLES = `
  h2 { font-size: 14px; margin: 20px 0 6px; padding-bottom: 3px; border-bottom: 1.5px solid #111827; }
  dl.grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px 18px; margin: 0; font-size: 12px; }
  dl.grid dt { color: #6b7280; font-size: 9.5px; text-transform: uppercase; letter-spacing: .05em; }
  dl.grid dd { margin: 0 0 7px; font-weight: 600; }
  .muted { color: #6b7280; }
  .callout { border: 1.5px solid #111827; border-radius: 4px; padding: 8px 10px; margin: 12px 0 4px; font-size: 12.5px; font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .sign { display: flex; gap: 36px; margin-top: 42px; font-size: 11px; }
  .sign div { flex: 1; border-top: 1px solid #111827; padding-top: 4px; }
  tr { page-break-inside: avoid; }
  thead { display: table-header-group; }
`;
const PORTRAIT = '@page { size: A4 portrait; margin: 14mm; }';
const LANDSCAPE = '@page { size: A4 landscape; margin: 10mm; }';

const printed = () => `Printed ${formatDate(todayIsoDate())}`;
const phaseCell = (p: PublicHealthParticipant) => `${attendedText(p.phase)}${p.phase.held ? ` (${percentText(share(p.phase))})` : ''}`;

/**
 * Participant cards, ten to an A4 sheet at bank-card size (85.6 × 54 mm),
 * with cut lines. The QR code holds only the card code.
 */
export function printCards(participants: Pick<PublicHealthParticipant, 'full_name' | 'participant_code' | 'department_label' | 'card'>[]) {
  const cards = participants.filter((p) => p.card).map((p) => `
    <div class="card">
      <div class="brand">Fit for Duty</div>
      <div class="id">${e(p.participant_code)}</div>
      <div class="who"><div class="name">${e(p.full_name)}</div><div class="sub">${e(p.department_label)}</div></div>
      <div class="code">${qrSvg(p.card as string, 'qr')}</div>
    </div>`).join('');
  printReport('Fit for Duty cards', `<div class="sheet">${cards}</div>`, undefined, `
    @page { size: A4 portrait; margin: 8mm 12mm; }
    body { margin: 0; }
    .sheet { display: grid; grid-template-columns: repeat(2, 85.6mm); grid-auto-rows: 54mm; gap: 2mm; justify-content: center; }
    .card { position: relative; box-sizing: border-box; border: 1px dashed #9ca3af; border-radius: 3mm; padding: 4mm; overflow: hidden; page-break-inside: avoid; }
    .brand { font-size: 9pt; font-weight: 800; letter-spacing: .04em; text-transform: uppercase; color: #1e3a6e; border-bottom: 1.5px solid #1e3a6e; padding-bottom: 1.5mm; width: 42mm; }
    .id { margin-top: 3mm; font: 700 14pt ui-monospace, monospace; letter-spacing: .02em; }
    .who { position: absolute; left: 4mm; bottom: 4mm; width: 42mm; }
    .name { font-size: 12pt; font-weight: 700; line-height: 1.15; }
    .sub { margin-top: 1mm; font-size: 8pt; color: #4b5563; }
    .code { position: absolute; right: 3mm; top: 50%; transform: translateY(-50%); width: 36mm; }
    .qr { width: 36mm; height: 36mm; display: block; }
  `);
}

/** A session's register: who came, when, and how they were recorded. */
export function printRegister(session: PublicHealthSession) {
  const rows = (session.attendance ?? []).slice().sort((a, b) => a.full_name.localeCompare(b.full_name)).map((a, i) =>
    `<tr><td class="num">${i + 1}</td><td>${e(a.participant_code)}</td><td>${e(a.full_name)}</td><td>${e(a.village)}</td><td>${a.current_level}</td>`
    + `<td>${new Date(a.recorded_at).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })}</td><td>${METHOD_TEXT[a.method]}</td><td>${e(a.recorded_by)}</td></tr>`).join('');
  const body = `<h1>${e(session.programme)} — ${formatDate(session.held_on)}</h1>`
    + `<div class="meta">${session.attended} attended${session.location ? ` · ${e(session.location)}` : ''} · ${session.points} point${session.points === 1 ? '' : 's'} each · ${printed()}</div>`
    + `<table><thead><tr><th>#</th><th>ID</th><th>Name</th><th>Village</th><th>Level</th><th>Time</th><th>Recorded</th><th>By</th></tr></thead><tbody>${rows}</tbody></table>`
    + '<div class="sign"><div>Session lead</div><div>Date</div></div>';
  printReport(`${session.programme} register`, body, undefined, STYLES + PORTRAIT);
}

/** One participant: details, level, this phase, completed phases, attendance and level changes. */
export function printParticipantReport(record: PublicHealthParticipantRecord, { showAllowance }: { showAllowance: boolean }) {
  const age = ageFrom(record.date_of_birth);
  const details: [string, string][] = [
    ['Participant ID', record.participant_code],
    ['Department', record.department_label || '—'],
    ['Reference', record.external_ref || '—'],
    ['Date of birth', record.date_of_birth ? `${formatDate(record.date_of_birth)}${age !== null ? ` (${age})` : ''}` : '—'],
    ['Phone', record.phone || '—'],
    ['Village', record.village || '—'],
    ['Enrolled', formatDate(record.enrolled_on)],
    ['Consent signed', formatDate(record.consent_on)],
    ['Level', `${record.current_level}${record.level_since ? ` since ${formatDate(record.level_since)}` : ''}`],
    ...(showAllowance ? [['Allowance', record.current_level === 'LV0' ? 'No payment' : `${money(record.allowance)} per fortnight`] as [string, string]] : []),
    ['Last attended', formatDate(record.last_attended_on)],
    ['Status', record.status === 'active' ? 'Active' : 'Inactive'],
    ['Registration', registrationGap(record) ?? 'Complete'],
    ...(record.screening.total ? [['Screening', screeningText(record.screening) ?? ''] as [string, string]] : []),
  ];
  const phases = record.completed_phases.slice().reverse().map((p) =>
    `<tr><td>${p.number}</td><td>${formatDate(p.start)} – ${formatDate(p.end)}</td><td class="num">${attendedText(p)}</td>`
    + `<td class="num">${p.earned} of ${p.available}</td><td>${p.met ? 'Met' : 'Not met'}</td></tr>`).join('');
  const attended = record.attendance.map((a) =>
    `<tr><td>${formatDate(a.held_on)}</td><td>${e(a.programme)}</td><td class="num">${a.points}</td><td>${METHOD_TEXT[a.method]}</td><td>${e(a.recorded_by)}</td></tr>`).join('');
  const levels = record.level_history.map((l) =>
    `<tr><td>${l.level}</td><td>${e(LEVEL_CHANGE_TEXT[l.reason ?? ''] ?? l.reason)}</td><td>${formatDate(l.effective_from)}${l.effective_to ? ` – ${formatDate(l.effective_to)}` : ' – now'}</td><td>${e(l.notes)}</td><td>${e(l.changed_by)}</td></tr>`).join('');
  const body = `<h1>${e(record.full_name)}</h1><div class="meta">Fit for Duty participant record · ${printed()}</div>`
    + (record.ready_level ? `<div class="callout">Ready to move up to ${record.ready_level}</div>` : '')
    + `<dl class="grid">${details.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join('')}</dl>`
    + `<h2>This phase</h2><p style="font-size:12px;margin:0">${e(phaseText(record.phase))}: ${phaseCell(record)} sessions, ${record.phase.earned} of ${record.phase.available} points`
    + `${record.phase_missed.length ? `. Missed: ${record.phase_missed.map((m) => `${e(m.programme)} ${formatDate(m.held_on)}`).join(', ')}` : ''}</p>`
    + (phases ? `<h2>Completed phases</h2><table><thead><tr><th>Phase</th><th>Dates</th><th class="num">Sessions</th><th class="num">Points</th><th>Result</th></tr></thead><tbody>${phases}</tbody></table>` : '')
    + `<h2>Attendance</h2>${attended ? `<table><thead><tr><th>Date</th><th>Programme</th><th class="num">Points</th><th>Recorded</th><th>By</th></tr></thead><tbody>${attended}</tbody></table>` : '<p class="muted">None yet.</p>'}`
    + `<h2>Level history</h2><table><thead><tr><th>Level</th><th>Change</th><th>Dates</th><th>Reason</th><th>By</th></tr></thead><tbody>${levels}</tbody></table>`;
  printReport(`${record.full_name} — Fit for Duty`, body, undefined, STYLES + PORTRAIT);
}

/** The programme picture: levels and cost, programmes, who is ready or not attending, and everyone's phase. */
export function printProgressReport(rows: PublicHealthParticipant[], programmes: PublicHealthProgramme[], { tiers, showAllowance, scope }: {
  tiers: PublicHealthTier[];
  showAllowance: boolean;
  scope: string;
}) {
  const byLevel = LEVELS.map((level) => {
    const people = rows.filter((p) => p.current_level === level);
    const each = Number(tiers.find((t) => t.code === level)?.monthly_amount ?? 0);
    return `<tr><td>${level}</td><td class="num">${people.length}</td>${showAllowance ? `<td class="num">${money(each)}</td><td class="num">${money(people.reduce((s, p) => s + p.allowance, 0))}</td>` : ''}</tr>`;
  }).join('');
  const progs = programmes.filter((p) => p.active || p.sessions_held).map((p) =>
    `<tr><td>${e(p.name)}</td><td class="num">${p.sessions_held}</td><td class="num">${averageText(p)}</td><td>${formatDate(p.last_held_on)}</td></tr>`).join('');
  const people = rows.map((p) =>
    `<tr><td>${e(p.participant_code)}</td><td>${e(p.full_name)}</td><td>${e(p.department_label)}</td><td>${p.current_level}</td>`
    + `<td>${p.phase.number}</td><td class="num">${phaseCell(p)}</td><td>${formatDate(p.last_attended_on)}</td>`
    + `<td>${p.ready_level ? `Ready for ${p.ready_level}` : p.not_attending ? 'Not attending' : ''}</td></tr>`).join('');
  const body = `<h1>Fit for Duty progress</h1><div class="meta">${rows.length} participants (${e(scope)}) · ${printed()}</div>`
    + `<h2>By level</h2><table><thead><tr><th>Level</th><th class="num">Participants</th>${showAllowance ? '<th class="num">Each</th><th class="num">Per fortnight</th>' : ''}</tr></thead><tbody>${byLevel}</tbody></table>`
    + (progs ? `<h2>Programmes</h2><table><thead><tr><th>Programme</th><th class="num">Sessions</th><th class="num">Average attendance</th><th>Last held</th></tr></thead><tbody>${progs}</tbody></table>` : '')
    + `<h2>Participants</h2><table><thead><tr><th>ID</th><th>Name</th><th>Department</th><th>Level</th><th>Phase</th><th class="num">This phase</th><th>Last attended</th><th></th></tr></thead><tbody>${people}</tbody></table>`;
  printReport('Fit for Duty progress', body, undefined, STYLES + LANDSCAPE);
}

/** The slip an officer hands a participant with their first portal password. */
export function printSignInSlip(p: Pick<PublicHealthParticipant, 'full_name' | 'participant_code'>, temporaryPassword: string, link: string) {
  const body = `<div class="slip"><h1>Fit for Duty portal</h1><p>${e(p.full_name)}</p>`
    + `<dl><dt>Sign in at</dt><dd>${e(link)}</dd><dt>Participant ID</dt><dd class="code">${e(p.participant_code)}</dd>`
    + `<dt>Temporary password</dt><dd class="code">${e(temporaryPassword)}</dd></dl>`
    + '<p class="muted">You will choose your own password when you first sign in.</p></div>';
  printReport('Fit for Duty portal sign-in', body, undefined, `
    @page { size: A4 portrait; margin: 14mm; }
    .slip { width: 110mm; border: 1px dashed #9ca3af; border-radius: 3mm; padding: 6mm; }
    .slip h1 { font-size: 15pt; }
    .slip dl { margin: 4mm 0; } .slip dt { color: #6b7280; font-size: 8.5pt; text-transform: uppercase; letter-spacing: .05em; margin-top: 3mm; }
    .slip dd { margin: 0; font-size: 11pt; } .slip .code { font: 700 15pt ui-monospace, monospace; }
    .muted { color: #6b7280; font-size: 9pt; }
  `);
}
