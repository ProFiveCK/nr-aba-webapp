import type { CellValue, Row, Sheet } from 'read-excel-file/browser';
import { isCalendarDate, parseAustralianDate } from '../../lib/date';
import type { DepartmentProfile, PublicHealthParticipant, PublicHealthTierCode } from './types';

export const MAX_REGISTRATION_ROWS = 300;

export interface RegistrationWorkbookRow {
  row: number;
  full_name: string;
  date_of_birth: string;
  enrolled_on: string;
  sex: 'female' | 'male' | null;
  phone: string;
  village: string;
  email: string;
  job_title: string;
  department: string;
  emergency_contact: string;
  emergency_contact_name: string;
  emergency_contact_phone: string;
  bank_bsb: string;
  bank_account: string;
  bank_account_name: string;
  source_status: string;
  level: PublicHealthTierCode | '';
  issues: string[];
  errors: string[];
}

const text = (value: CellValue | null | undefined) => value == null || value instanceof Date || typeof value === 'boolean'
  ? ''
  : String(value).trim();

const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function excelDate(value: CellValue | null, shortYear = false): string {
  // The spreadsheet reader decodes Excel dates as midnight UTC.
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
  const raw = text(value);
  if (isCalendarDate(raw)) return raw;
  const expanded = shortYear ? raw.replace(/^(\d{1,2}\/\d{1,2}\/)\d{2}$/, (date, prefix: string) => prefix + '20' + date.slice(-2)) : raw;
  return parseAustralianDate(expanded);
}

function table(sheet: Sheet, required: string[]) {
  const headers = sheet.data.findIndex((row) => {
    const fields = row.map((cell) => key(text(cell)));
    return required.every((name) => fields.includes(name));
  });
  if (headers < 0) throw new Error(`The ${sheet.sheet.trim()} sheet is missing its registration headers.`);
  const columns = sheet.data[headers].map((cell) => key(text(cell)));
  return {
    firstRow: headers + 2,
    rows: sheet.data.slice(headers + 1),
    cell: (row: Row, ...names: string[]) => {
      const column = names.map((name) => columns.indexOf(name)).find((index) => index >= 0);
      return column === undefined ? null : row[column] ?? null;
    },
  };
}

function nameParts(given: string, surname: string) {
  const name = key(given);
  const last = key(surname);
  if (!last || name === last || name.startsWith(last + ' ') || name.endsWith(' ' + last)) return given;
  return [given, surname].filter(Boolean).join(' ');
}

export function registrationNameKey(name: string) {
  return key(name).split(' ').sort().join(' ');
}

export function existingRegistrationMatch(row: RegistrationWorkbookRow, participants: PublicHealthParticipant[]) {
  const name = registrationNameKey(row.full_name);
  return participants.find((person) => registrationNameKey(person.full_name) === name
    && (!person.date_of_birth || person.date_of_birth.slice(0, 10) === row.date_of_birth));
}

export function registrationDepartment(name: string, departments: DepartmentProfile[]) {
  const normalized = key(name);
  if (!normalized) return '';
  const matches = departments.filter((d) => key(d.name || '') === normalized
    || key(d.department_code + '-' + d.division_code) === normalized
    || (d.division_code === '00' && d.department_code === normalized));
  return matches.length === 1 ? matches[0].id : '';
}

function rosterTitles(sheet: Sheet | undefined) {
  const titles = new Map<string, string | null>();
  if (!sheet) return titles;
  const { rows, cell } = table(sheet, ['legal last name', 'legal first name', 'date of birth', 'title']);
  for (const row of rows) {
    const given = text(cell(row, 'legal first name'));
    const surname = text(cell(row, 'legal last name'));
    const dob = excelDate(cell(row, 'date of birth'));
    if (!given || !surname || !dob) continue;
    const identity = JSON.stringify([key(given), key(surname), dob]);
    titles.set(identity, titles.has(identity) ? null : text(cell(row, 'title')));
  }
  return titles;
}

function contactParts(raw: string): [string, string] {
  const phone = /(?:^|[^\p{L}\p{N}])((?:\+?\d)[\d ()-]*)$/u.exec(raw)?.[1]?.trim() || '';
  if (!phone || phone.replace(/\D/g, '').length < 5) return [raw, ''];
  return [raw.slice(0, -phone.length).replace(/[\s,;:/-]+$/, ''), phone];
}

export function mapRegistrationWorkbook(sheets: Sheet[], today: string): RegistrationWorkbookRow[] {
  const master = sheets.find(({ sheet }) => key(sheet) === 'master');
  if (!master) throw new Error('The workbook needs a Master sheet.');
  const { rows, cell, firstRow } = table(master, ['surname', 'full name', 'dob', 'department', 'registration date']);
  const titles = rosterTitles(sheets.find(({ sheet }) => key(sheet) === 'participation list'));
  const result: RegistrationWorkbookRow[] = [];
  for (const [index, row] of rows.entries()) {
    const get = (...names: string[]) => text(cell(row, ...names));
    const surname = get('surname');
    const given = get('full name');
    if (!surname && !given && !get('contact') && !get('department') && !get('registration date')) continue;

    const date_of_birth = excelDate(cell(row, 'dob'));
    const enrolled_on = excelDate(cell(row, 'registration date'), true);
    const full_name = nameParts(given, surname);
    const gender = key(get('gender'));
    const sex = gender === 'male' || gender === 'm' ? 'male' : gender === 'female' || gender === 'f' ? 'female' : null;
    const rawLevel = key(get('current tiers')).replace(/^((lv|level|tier)\s*)?([0-3])$/, 'lv$3');
    const level = /^lv[0-3]$/.test(rawLevel) ? rawLevel.toUpperCase() as PublicHealthTierCode : '';
    const rawAccount = get('commbank');
    const bank = /^(\d{3})[\s-]*(\d{3})[\s/-]+(\d{5,9})$/.exec(rawAccount);
    const emergency_contact = get('emergency contact');
    const [emergency_contact_name, emergency_contact_phone] = contactParts(emergency_contact);
    const email = get('email');
    const job_title = get('job title', 'position') || titles.get(JSON.stringify([key(given), key(surname), date_of_birth])) || '';

    const issues = [];
    const errors = [];
    if (!given || !surname || !key(full_name)) errors.push('Check the given name and surname in Master.');
    if (!date_of_birth || date_of_birth > today) errors.push('Check the date of birth in Master.');
    if (!enrolled_on || enrolled_on < date_of_birth || enrolled_on > today) errors.push('Check the registration date in Master.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('Check the email address in Master.');
    if (gender && !sex) errors.push('Check the gender in Master.');
    if (rawAccount && !bank) issues.push('CommBank format needs review.');
    if (rawLevel && !level) issues.push('Current tier needs review.');
    if (!job_title) issues.push('Job title missing.');
    if (!email) issues.push('Email missing.');
    if (!emergency_contact_name || !emergency_contact_phone) issues.push('Emergency contact incomplete.');

    result.push({
      row: firstRow + index, full_name, date_of_birth, enrolled_on, sex, email, job_title,
      phone: get('contact'), village: get('district'), department: get('department'),
      emergency_contact, emergency_contact_name, emergency_contact_phone,
      bank_bsb: bank ? bank[1] + '-' + bank[2] : '', bank_account: bank?.[3] || '',
      bank_account_name: get('account name', 'account holder'),
      source_status: get('registration status'), level, issues, errors,
    });
  }
  if (!result.length) throw new Error('No participant rows were found in Master.');
  if (result.length > MAX_REGISTRATION_ROWS) throw new Error(`Import up to ${MAX_REGISTRATION_ROWS} participants at a time.`);
  return result;
}
