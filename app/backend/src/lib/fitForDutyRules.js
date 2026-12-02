/**
 * Fit for Duty rules, in one place: which sessions count (and which days an
 * absence excuses), when a participant has done enough at their level to move
 * up, who a pay run leaves out by
 * default, what a card code looks like, when bank details are good enough
 * to pay, what a complete registration needs, when screening is done, and
 * which registrations look like the same person.
 *
 * The server applies these and sends the answers; the screens and printouts
 * show what they are given and never work any of it out again.
 */
import { randomInt } from 'node:crypto';

/**
 * Fit for Duty levels, lowest first. LV0 = demoted, no payment. Defined here
 * so this module needs nothing else; config.js re-exports it.
 */
export const PUBLIC_HEALTH_TIERS = ['LV0', 'LV1', 'LV2', 'LV3'];

/** LV0 < LV1 < LV2 < LV3; anything unknown sorts after them. */
export function levelRank(level) {
  const index = PUBLIC_HEALTH_TIERS.indexOf(level);
  return index === -1 ? PUBLIC_HEALTH_TIERS.length : index;
}

/** The level above `level`, or null at the top. */
export function nextLevel(level) {
  return PUBLIC_HEALTH_TIERS[levelRank(level) + 1] ?? null;
}

// ===== Dates (YYYY-MM-DD, calendar days in Nauru) =====

const dayNumber = (date) => {
  const [y, m, d] = String(date).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
};

/** The date `days` after `date` (before it, when negative). */
export function addDays(date, days) {
  return new Date((dayNumber(date) + days) * 86400000).toISOString().slice(0, 10);
}

// ===== Participant IDs =====

/** A participant's ID from their number: FFD-0001. */
export function participantCode(number) {
  return number ? `FFD-${String(number).padStart(4, '0')}` : null;
}

/** The number in a participant ID however it was typed (FFD-0012, ffd12, 0012), or null. */
export function readParticipantNumber(text) {
  const match = /^(?:FFD)?[\s-]*(\d{1,9})$/i.exec(String(text ?? '').trim());
  return match ? Number(match[1]) || null : null;
}

/**
 * A department from Administration > Department Heads, as shown and printed:
 * "21 · Finance", with the division when it is not the head office ("21-03").
 */
export function departmentLabel(code, division, name) {
  if (!code) return null;
  const unit = division && division !== '00' ? `${code}-${division}` : code;
  return name ? `${unit} · ${name}` : unit;
}

// ===== Cards =====

// No 0/O, 1/I/L: a code read aloud or typed from a worn card is not misread.
const CARD_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CARD_CODE = /^[2-9A-HJKMNP-Z]{8}$/;

/** A new random card code, as stored: eight characters. */
export function newCardCode() {
  return Array.from({ length: 8 }, () => CARD_ALPHABET[randomInt(CARD_ALPHABET.length)]).join('');
}

/** The code as printed on the card and held in its QR code: FFD-K7QM-2XPA. */
export function cardLabel(code) {
  return code ? `FFD-${code.slice(0, 4)}-${code.slice(4)}` : null;
}

/**
 * The stored code from whatever a scanner or a person typed — with or
 * without the FFD prefix, dashes, spaces or lower case — or null when it
 * cannot be a card code at all.
 */
export function readCardCode(text) {
  let code = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length === 11 && code.startsWith('FFD')) code = code.slice(3);
  return CARD_CODE.test(code) ? code : null;
}

// ===== Portal sign-in =====

/** A temporary portal password, printed for the participant: K7QM-2XPA-9RTD. */
export function newTemporaryPassword() {
  const code = Array.from({ length: 12 }, () => CARD_ALPHABET[randomInt(CARD_ALPHABET.length)]).join('');
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

/** A temporary password as typed, in lower case or without dashes, put back in its printed form. */
export function normaliseTemporaryPassword(text) {
  const code = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === 12 ? `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}` : String(text ?? '');
}

// ===== Attendance =====

/** Whether an approved absence or medical exemption (`{ starts_on, ends_on }`) covers `date`. */
export const excusedOn = (excused, date) => excused.some((range) => range.starts_on <= date && date <= range.ends_on);

/**
 * What a participant attended between two dates, inclusive.
 *
 * `sessions` are the sessions that count: ones somebody attended (a session
 * opened by mistake, with nobody in it, never counts against anyone), as
 * `{ id, held_on, points }`. `attended` is the set of session ids this
 * participant attended. A session they missed on a day covered by one of
 * their approved absences or medical exemptions (`excused`) counts neither
 * for nor against them; one they came to anyway still counts.
 */
export function tally(sessions, attended, from, to, excused = []) {
  const result = { held: 0, attended: 0, available: 0, earned: 0, excused: 0 };
  for (const session of sessions) {
    if (session.held_on < from || session.held_on > to) continue;
    const came = attended.has(session.id);
    if (!came && excusedOn(excused, session.held_on)) {
      result.excused += 1;
      continue;
    }
    result.held += 1;
    result.available += session.points;
    if (came) {
      result.attended += 1;
      result.earned += session.points;
    }
  }
  return result;
}

/** Sessions were held and the participant came to none of them. */
export const attendedNothing = (t) => t.held > 0 && t.attended === 0;

/** Enough of the points on offer earned. With nothing on offer, nothing is met. */
export function phaseMet(t, percent) {
  return t.available > 0 && t.earned * 100 >= t.available * percent;
}

/** The points still to earn to reach `percent` of the points on offer so far. */
export function pointsNeeded(t, percent) {
  return Math.max(0, Math.ceil((t.available * percent) / 100) - t.earned);
}

/**
 * The phase length and attendance share for `level`, from the levels as set
 * in Settings (`tiers`, with `code`, `phase_weeks`, `attendance_percent`).
 */
export function phaseRule(tiers, level) {
  const tier = tiers.find((t) => t.code === level);
  return { phaseWeeks: tier?.phase_weeks ?? 12, percent: tier?.attendance_percent ?? 100 };
}

/**
 * Where a participant stands at their level.
 *
 * Time at a level runs in phases of `phaseWeeks`, the first starting the day
 * they reached it. A completed phase in which they earned `percent` of the
 * points on offer (100 = every session of every programme) makes them ready
 * for the next level. An officer still confirms the move, because it changes
 * pay; moving them starts the phases again. Each level has its own phase
 * length and share (phaseRule). Days they were excused (`excused`) count
 * neither for nor against them.
 */
export function levelProgress({ level, since, today, phaseWeeks, percent, sessions, attended, excused = [] }) {
  const length = phaseWeeks * 7;
  const number = Math.floor(Math.max(0, dayNumber(today) - dayNumber(since)) / length) + 1;
  const phaseAt = (n) => {
    const start = addDays(since, (n - 1) * length);
    return { number: n, start, end: addDays(start, length - 1) };
  };
  const completed = [];
  for (let n = 1; n < number; n += 1) {
    const phase = phaseAt(n);
    const t = tally(sessions, attended, phase.start, phase.end, excused);
    completed.push({ ...phase, ...t, met: phaseMet(t, percent) });
  }
  const current = phaseAt(number);
  const sofar = tally(sessions, attended, current.start, today, excused);
  const next = nextLevel(level);
  const met = completed.find((phase) => phase.met) ?? null;
  return {
    phase: { ...current, ...sofar, percent, needed: pointsNeeded(sofar, percent), on_track: sofar.held === 0 || phaseMet(sofar, percent) },
    completed_phases: completed,
    ready_level: next && met ? next : null,
  };
}

// ===== Pay =====

/** The days one pay run pays for: the fortnight before its pay date. */
const PAY_WINDOW_DAYS = 14;

/** The 14 days before a pay date: attendance in them decides who is paid by default. */
export function payWindow(paidDate) {
  return { from: addDays(paidDate, -PAY_WINDOW_DAYS), to: addDays(paidDate, -1) };
}

/**
 * The pay dates no other pay run may have: a run within 13 days of
 * `paidDate` pays for some of the same days, so both would pay them.
 */
export function clashingPayDates(paidDate) {
  return { from: addDays(paidDate, 1 - PAY_WINDOW_DAYS), to: addDays(paidDate, PAY_WINDOW_DAYS - 1) };
}

/**
 * Whether a pay run includes a participant unless the officer says
 * otherwise: never at LV0 or while their payment is held, and not when
 * sessions were held in the pay window and they came to none.
 */
export function paidByDefault(level, t, held = false) {
  return level !== 'LV0' && !held && !attendedNothing(t);
}

/** What a pay run row pays: the allowance when included, plus any repayment of returned payments. */
export function entryPays(entry) {
  return (entry.active ? Number(entry.amount) : 0) + Number(entry.repayment || 0);
}

/** The last day of the financial year (1 July to 30 June) that `today` is in. */
export function financialYearEnd(today) {
  const [year, month] = String(today).split('-').map(Number);
  return `${month >= 7 ? year + 1 : year}-06-30`;
}

/**
 * The pay dates from `today` to the end of the financial year, a fortnight
 * apart and in step with `anchor` (the latest pay run's date, or today).
 */
export function payDatesLeft(anchor, today) {
  let date = anchor || today;
  while (date < today) date = addDays(date, PAY_WINDOW_DAYS);
  while (addDays(date, -PAY_WINDOW_DAYS) >= today) date = addDays(date, -PAY_WINDOW_DAYS);
  const end = financialYearEnd(today);
  const dates = [];
  for (; date <= end; date = addDays(date, PAY_WINDOW_DAYS)) dates.push(date);
  return dates;
}

// ===== Calendar =====

/** Sessions are planned at most this many days ahead in one go. */
export const PLAN_DAYS = 366;

/**
 * The days a programme meets: just `from`, or with `until`, every day from
 * `from` to `until` that falls on one of `weekdays` (0 Sunday to 6 Saturday).
 */
export function plannedDates(from, until = null, weekdays = []) {
  if (!until) return [from];
  const dates = [];
  for (let date = from; date <= until; date = addDays(date, 1)) {
    if (weekdays.includes((dayNumber(date) + 4) % 7)) dates.push(date);
  }
  return dates;
}

/** `counts` scaled to add up to `target`, each keeping its share (largest remainder). */
export function scaleCounts(counts, target) {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (!total) return counts.map(() => 0);
  const exact = counts.map((n) => (n * target) / total);
  const scaled = exact.map(Math.floor);
  const short = target - scaled.reduce((sum, n) => sum + n, 0);
  exact.map((x, i) => [x - scaled[i], i]).sort((a, b) => b[0] - a[0]).slice(0, short).forEach(([, i]) => { scaled[i] += 1; });
  return scaled;
}

/**
 * Whether a participant can be paid by ABA: the same checks the ABA builder
 * makes (client/src/lib/generator-utils.ts), asked before the pay run, so the
 * officer is told who is missing details instead of "Row 12: BSB must be 6
 * digits".
 */
export function bankDetailsComplete(bsb, account) {
  const bsbDigits = String(bsb || '').replace(/[^0-9]/g, '');
  const accountText = String(account || '');
  const accountDigits = accountText.replace(/[^0-9]/g, '');
  return bsbDigits.length === 6
    && !/[^\d\s-]/.test(accountText)
    && accountDigits.length >= 5
    && accountDigits.length <= 9;
}

const filledIn = (value) => String(value ?? '').trim() !== '';

/**
 * What a complete registration needs, in the order officers are told what is
 * missing. Registering is the participant's consent, so no separate consent
 * is asked for. An emergency contact entered before it had its own name and
 * phone fields still counts.
 */
const REGISTRATION_NEEDS = [
  ['date of birth', (p) => filledIn(p.date_of_birth)],
  ['phone', (p) => filledIn(p.phone)],
  ['department', (p) => filledIn(p.department_profile_id)],
  ['emergency contact', (p) => (filledIn(p.emergency_contact_name) && filledIn(p.emergency_contact_phone)) || filledIn(p.emergency_contact)],
  ['bank details', (p) => bankDetailsComplete(p.bank_bsb, p.bank_account)],
];

/** What a participant's registration is missing, with `bank_account` decrypted. Nothing missing: complete. */
export function registrationMissing(participant) {
  return REGISTRATION_NEEDS.filter(([, met]) => !met(participant)).map(([item]) => item);
}

/** A name as compared for duplicates: case, punctuation, spacing and word order ignored. */
export function nameKey(value) {
  return (String(value ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).sort().join(' ');
}

const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');

/**
 * What two registrations of the same person would share: the name and date
 * of birth, the phone number (its last 7 digits, so +674 makes no
 * difference) or the bank account. `bank_account` is decrypted. Blank or
 * partial details match nothing.
 */
export function duplicateKeys(p) {
  const keys = [];
  const name = nameKey(p.full_name);
  if (name && p.date_of_birth) keys.push({ reason: 'name and date of birth', value: `${name}|${p.date_of_birth}` });
  const phone = digitsOf(p.phone);
  if (phone.length >= 7) keys.push({ reason: 'phone', value: phone.slice(-7) });
  const bsb = digitsOf(p.bank_bsb);
  const account = digitsOf(p.bank_account);
  if (bsb.length === 6 && account.length >= 5) keys.push({ reason: 'bank account', value: `${bsb}|${account}` });
  return keys;
}

/**
 * Participants who share a name and date of birth, a phone or a bank
 * account, one group for each thing shared. A group's key names its reason
 * and members, so a group dismissed as "not a duplicate" comes back if
 * someone else joins it.
 */
export function possibleDuplicates(participants) {
  const groups = new Map();
  for (const p of participants) {
    for (const { reason, value } of duplicateKeys(p)) {
      const shared = `${reason}|${value}`;
      if (!groups.has(shared)) groups.set(shared, { reason, ids: [] });
      groups.get(shared).ids.push(p.id);
    }
  }
  return [...groups.values()]
    .filter((group) => group.ids.length > 1)
    .map(({ reason, ids }) => ({ key: `${reason}:${[...ids].sort().join(',')}`, reason, ids }));
}

/** The participants a new registration (`draft`) may duplicate, with what they share. */
export function duplicatesOf(draft, participants) {
  const wanted = new Set(duplicateKeys(draft).map(({ reason, value }) => `${reason}|${value}`));
  return participants.flatMap((p) => duplicateKeys(p)
    .filter(({ reason, value }) => wanted.has(`${reason}|${value}`))
    .map(({ reason }) => ({ id: p.id, reason })));
}

/**
 * Where a participant's screening stands against the current checklist
 * (`items`), given the items already completed or not applicable for them
 * (`checkedItemIds`). With no checklist, nobody is screened.
 */
export function screeningStatus(items, checkedItemIds) {
  const pending = items.filter((item) => !checkedItemIds.has(item.id)).length;
  return { total: items.length, pending, complete: items.length > 0 && pending === 0 };
}

// ===== Level 0 until verified =====

/** Every new registration starts here, unpaid, until verified. */
export const STARTING_LEVEL = 'LV0';

/**
 * What stands between a participant at LV0 and LV1: the registration details
 * still missing, and screening while any checklist item is pending. Until
 * there is a checklist, a complete registration is enough.
 */
export function verificationMissing(missingDetails, screening) {
  return screening.total > 0 && !screening.complete ? [...missingDetails, 'screening'] : missingDetails;
}

/**
 * The level a participant is ready to move up to. At LV0, LV1 once verified.
 * Above LV0, a completed phase (`phaseReady`, from levelProgress) is enough.
 */
export function readyLevel({ level, phaseReady, unverified }) {
  if (level !== 'LV0') return phaseReady;
  return unverified.length ? null : 'LV1';
}
