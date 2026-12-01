import { describe, expect, it } from 'vitest';
import { parseCsv } from '../../lib/csv';
import { readUpdateSheet, updateSheetCsv } from './updateSheet';
import type { DepartmentProfile, PublicHealthParticipant } from './types';

const today = '2026-12-01';
const departments = [
  { id: 'finance', name: 'Finance', department_code: '21', division_code: '00' },
  { id: 'health', name: 'Public Health', department_code: '30', division_code: '02' },
] as DepartmentProfile[];
const person = (no: number, fields: Partial<PublicHealthParticipant> = {}) => ({
  id: `p${no}`, participant_no: no, participant_code: `FFD-${String(no).padStart(4, '0')}`, full_name: `Person ${no}`,
  registration_missing: [], department_label: null, ...fields,
}) as PublicHealthParticipant;
const ana = person(1, { full_name: 'Ana Example', phone: '557 1234', sex: 'female', department_profile_id: 'finance', department_label: '21 · Finance' });
const ben = person(2, { full_name: 'Ben Example', registration_missing: ['date of birth', 'phone'] });

describe('the update sheet', () => {
  it('downloads one row per participant by FFD ID, with what each registration is missing', () => {
    const csv = updateSheetCsv([ana, ben]);
    expect(csv.startsWith('﻿')).toBe(true);
    const [header, first, second] = parseCsv(csv.slice(1));
    expect(header).toEqual(['FFD ID', 'Name', 'Date of birth', 'Sex', 'Phone', 'Email', 'Village / district', 'Job title', 'Department',
      'Emergency contact name', 'Emergency contact phone', 'Missing']);
    expect(first.slice(0, 5)).toEqual(['FFD-0001', 'Ana Example', '', 'Female', '557 1234']);
    expect(first[8]).toBe('21 · Finance');
    expect(second.at(-1)).toBe('date of birth, phone');
  });

  it('reads back only what differs, leaving blank cells alone', () => {
    const sheet = parseCsv(updateSheetCsv([ana, ben]).slice(1));
    sheet[1][4] = '5571234'; // the same phone without the space: unchanged
    sheet[1][8] = '30-02 · Public Health';
    sheet[2][2] = '6/05/1990';
    sheet[2][3] = 'm';
    sheet[2][4] = '558 0000';
    const [first, second] = readUpdateSheet([sheet], [ana, ben], departments, today);
    expect(first.errors).toEqual([]);
    expect(first.changes).toEqual([
      { field: 'department_profile_id', label: 'Department', from: '21 · Finance', to: '30-02 · Public Health', value: 'health' },
    ]);
    expect(second.changes.map((c) => [c.field, c.value])).toEqual([['date_of_birth', '1990-05-06'], ['sex', 'male'], ['phone', '558 0000']]);
    expect(second.changes[0]).toMatchObject({ from: '', to: '06/05/1990' });
  });

  it('reads an Excel sheet with dates, numbers and its header lower down', () => {
    const rows = readUpdateSheet([[
      ['Fit for Duty update'],
      ['ffd id', 'name', 'DOB', 'Phone'],
      ['ffd2', 'Example, Ben', new Date('1990-05-06T00:00:00Z'), 5580000],
    ]], [ana, ben], departments, today);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ row: 3, errors: [] });
    expect(rows[0].changes.map((c) => [c.field, c.value])).toEqual([['date_of_birth', '1990-05-06'], ['phone', '5580000']]);
  });

  it('flags rows it cannot match or trust, and values it cannot read', () => {
    const rows = readUpdateSheet([[
      ['FFD ID', 'Name', 'Date of birth', 'Sex', 'Email', 'Department'],
      ['FFD-0009', 'Nobody', '', '', '', ''],
      ['', 'No ID', '', '', '', ''],
      ['FFD-0001', 'Ben Example', '', '', '', ''],
      ['FFD-0002', '', '31/02/1990', 'x', 'not-an-email', 'Treasury'],
      ['2', '', '', '', '', ''],
    ]], [ana, ben], departments, today);
    expect(rows.map((r) => r.errors)).toEqual([
      ['No participant FFD-0009.'],
      ['FFD ID missing.'],
      ['The name does not match FFD-0001.'],
      ['Check the date of birth.', 'Check the sex.', 'Check the email.', 'Department not found: Treasury.'],
      ['FFD-0002 is also on row 5.'],
    ]);
  });

  it('needs an FFD ID column and something to update', () => {
    expect(() => readUpdateSheet([[['Name', 'Phone']]], [ana], departments, today)).toThrow('FFD ID column');
    expect(() => readUpdateSheet([[['FFD ID', 'Name'], ['FFD-0001', 'Ana Example']]], [ana], departments, today)).toThrow('No columns to update');
  });
});
