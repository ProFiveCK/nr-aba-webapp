/**
 * Updating existing participants from a spreadsheet. Officers download the
 * update sheet (one row per participant, by FFD ID), fill in what is missing
 * or wrong, and upload it. Blank cells leave a value as it is, and bank
 * details are not in the sheet: they change on the participant's record.
 */
import type { CellValue } from 'read-excel-file/browser';
import { csvCell } from '../../lib/csv';
import { formatDate } from '../../lib/date';
import { departmentText, idNumber } from './format';
import { excelDate, key, registrationDepartment, registrationNameKey, text } from './registrationWorkbook';
import type { DepartmentProfile, PublicHealthParticipant } from './types';

export const MAX_UPDATE_ROWS = 1000;

const COLUMNS = [
  { field: 'date_of_birth', label: 'Date of birth', headings: ['date of birth', 'dob'], max: 10 },
  { field: 'sex', label: 'Sex', headings: ['sex', 'gender'], max: 6 },
  { field: 'phone', label: 'Phone', headings: ['phone', 'contact'], max: 40 },
  { field: 'email', label: 'Email', headings: ['email', 'email address'], max: 254 },
  { field: 'village', label: 'Village / district', headings: ['village district', 'village', 'district'], max: 120 },
  { field: 'job_title', label: 'Job title', headings: ['job title', 'position'], max: 120 },
  { field: 'department_profile_id', label: 'Department', headings: ['department'], max: 200 },
  { field: 'emergency_contact_name', label: 'Emergency contact name', headings: ['emergency contact name'], max: 120 },
  { field: 'emergency_contact_phone', label: 'Emergency contact phone', headings: ['emergency contact phone'], max: 40 },
] as const;

export type UpdateField = (typeof COLUMNS)[number]['field'];

export interface UpdateChange {
  field: UpdateField;
  label: string;
  from: string;
  to: string;
  /** As sent to the server. */
  value: string;
}

export interface UpdateSheetRow {
  row: number;
  participant: PublicHealthParticipant | null;
  /** The ID as typed, for a row that matched nobody. */
  id: string;
  changes: UpdateChange[];
  errors: string[];
}

type Grid = (CellValue | null)[][];

const SEX: Record<string, 'female' | 'male'> = { female: 'female', f: 'female', male: 'male', m: 'male' };
const sexText = (value?: string | null) => (value === 'female' ? 'Female' : value === 'male' ? 'Male' : '');
const digits = (value: string) => value.replace(/\D/g, '');

/** The update sheet for `participants`, as CSV that Excel opens with names intact. */
export function updateSheetCsv(participants: PublicHealthParticipant[]): string {
  const header = ['FFD ID', 'Name', ...COLUMNS.map((c) => c.label), 'Missing'];
  const lines = participants.map((p) => [
    p.participant_code, p.full_name, p.date_of_birth?.slice(0, 10), sexText(p.sex), p.phone, p.email, p.village, p.job_title,
    p.department_label, p.emergency_contact_name, p.emergency_contact_phone, p.registration_missing.join(', '),
  ].map(csvCell).join(','));
  return '﻿' + [header.map(csvCell).join(','), ...lines].join('\r\n');
}

/**
 * Reads an uploaded update sheet: the first sheet with an FFD ID column.
 * Each row is matched to a participant by ID (and checked against the name,
 * when there is one), and lists the values that differ from what is held.
 */
export function readUpdateSheet(sheets: Grid[], participants: PublicHealthParticipant[], departments: DepartmentProfile[], today: string): UpdateSheetRow[] {
  const isId = (cell: CellValue | null) => ['ffd id', 'participant id', 'id'].includes(key(text(cell)));
  const sheet = sheets.find((rows) => rows.some((row) => row.some(isId)));
  if (!sheet) throw new Error('The sheet needs an FFD ID column.');
  const headerIndex = sheet.findIndex((row) => row.some(isId));
  const headings = sheet[headerIndex].map((cell) => key(text(cell)));
  const idColumn = headings.findIndex((h) => ['ffd id', 'participant id', 'id'].includes(h));
  const nameColumn = headings.findIndex((h) => h === 'name' || h === 'full name');
  const columns = COLUMNS.map((column) => ({
    ...column,
    index: column.headings.map((h) => headings.indexOf(h)).find((i) => i >= 0) ?? -1,
  })).filter((column) => column.index >= 0);
  if (!columns.length) throw new Error('No columns to update were found.');

  const byNumber = new Map(participants.map((p) => [p.participant_no, p]));
  const seen = new Map<number, number>();
  const result: UpdateSheetRow[] = [];
  for (const [offset, cells] of sheet.slice(headerIndex + 1).entries()) {
    if (cells.every((cell) => !text(cell) && !(cell instanceof Date))) continue;
    const row = headerIndex + 2 + offset;
    const id = text(cells[idColumn]);
    const number = idNumber(id);
    const participant = number ? byNumber.get(number) ?? null : null;
    const item: UpdateSheetRow = { row, participant, id, changes: [], errors: [] };
    result.push(item);
    if (!participant) {
      item.errors.push(id ? `No participant ${id}.` : 'FFD ID missing.');
      continue;
    }
    const name = nameColumn >= 0 ? text(cells[nameColumn]) : '';
    if (name && registrationNameKey(name) !== registrationNameKey(participant.full_name)) {
      item.errors.push(`The name does not match ${participant.participant_code}.`);
    }
    if (seen.has(participant.participant_no)) item.errors.push(`${participant.participant_code} is also on row ${seen.get(participant.participant_no)}.`);
    else seen.set(participant.participant_no, row);

    for (const column of columns) {
      const cell = cells[column.index] ?? null;
      const raw = text(cell);
      if (!raw && !(column.field === 'date_of_birth' && cell instanceof Date)) continue;
      const problem = `Check the ${column.label.toLowerCase()}.`;
      const current = String(participant[column.field] ?? '');
      let value = raw;
      let from = current;
      let to = raw;
      if (column.field === 'date_of_birth') {
        value = excelDate(cell);
        if (!value || value > today) { item.errors.push(problem); continue; }
        from = current ? formatDate(current) : '';
        to = formatDate(value);
        if (value === current.slice(0, 10)) continue;
      } else if (column.field === 'sex') {
        const sex = SEX[key(raw)];
        if (!sex) { item.errors.push(problem); continue; }
        value = sex;
        from = sexText(current);
        to = sexText(sex);
        if (value === current) continue;
      } else if (column.field === 'department_profile_id') {
        const found = departments.find((d) => key(departmentText(d)) === key(raw))
          ?? departments.find((d) => d.id === registrationDepartment(raw, departments));
        if (!found) { item.errors.push(`Department not found: ${raw}.`); continue; }
        value = found.id;
        from = participant.department_label ?? '';
        to = departmentText(found);
        if (value === current) continue;
      } else {
        if (raw.length > column.max) { item.errors.push(problem); continue; }
        if (column.field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) { item.errors.push(problem); continue; }
        const isPhone = column.field === 'phone' || column.field === 'emergency_contact_phone';
        if (raw === current.trim() || (isPhone && digits(raw) && digits(raw) === digits(current))) continue;
      }
      item.changes.push({ field: column.field, label: column.label, from, to, value });
    }
  }
  if (!result.length) throw new Error('No participant rows were found.');
  if (result.length > MAX_UPDATE_ROWS) throw new Error(`Update up to ${MAX_UPDATE_ROWS} participants at a time.`);
  return result;
}
