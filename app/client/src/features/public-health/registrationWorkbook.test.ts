import { describe, expect, it } from 'vitest';
import type { Sheet } from 'read-excel-file/browser';
import { mapRegistrationWorkbook, registrationDepartment, registrationNameKey } from './registrationWorkbook';

const headers = [
  'MRID-ID', 'Surname', 'Full Name', 'Gender', 'CommBank', 'DOB', 'AGE', 'Department', 'District',
  'Contact', 'Email', 'Registration Date', 'Registration Status', 'Emergency Contact', 'Current Tiers',
];
const today = '2026-11-30';

describe('Fit for Duty workbook mapping', () => {
  it('uses Master registration rows and enriches only an exact roster match', () => {
    const dob = new Date(Date.UTC(1985, 9, 16));
    const sheets: Sheet[] = [
      { sheet: 'BaseLine Screening', data: [['Surname', 'Full Name'], ['Ignored', 'Clinical']] },
      { sheet: 'Master ', data: [
        [],
        headers,
        ['CLINIC-01', 'Example', 'Alex', 'FEMALE', '062-000/00012345', dob, 41, 'Wellness', 'District A',
          5550123, 'alex@example.test', '27/11/26', 'Registered', 'Sam Example 5550124', 'Tier 2'],
        [null, 'Next', 'Taylor Next', 'M', null, '16/10/1986', 40, 'Wellness', null, null, null, '28/11/2026', null, 5550125],
        [null, null, null, null, null, null, 126],
      ] },
      { sheet: 'Participation LIst', data: [
        ['Legal Last Name', 'Legal First Name', 'Date of Birth', 'Employee ID', 'Title'],
        ['Example', 'Alex', '16/10/1985', 'EMP-01', 'Programme Officer'],
        ['Next', 'Taylor Next', '16/10/1988', 'EMP-02', 'Another person'],
      ] },
    ];
    const [alex, taylor, ...others] = mapRegistrationWorkbook(sheets, today);
    expect(others).toHaveLength(0);
    expect(alex).toMatchObject({
      row: 3, full_name: 'Alex Example', date_of_birth: '1985-10-16', enrolled_on: '2026-11-27',
      sex: 'female', phone: '5550123', department: 'Wellness', village: 'District A', email: 'alex@example.test',
      job_title: 'Programme Officer', level: 'LV2', source_status: 'Registered',
      bank_bsb: '062-000', bank_account: '00012345', bank_account_name: '',
      emergency_contact: 'Sam Example 5550124', emergency_contact_name: 'Sam Example', emergency_contact_phone: '5550124',
      errors: [],
    });
    expect(alex).not.toHaveProperty('external_ref');
    expect(taylor).toMatchObject({ row: 4, full_name: 'Taylor Next', job_title: '', emergency_contact_name: '', emergency_contact_phone: '5550125' });
  });

  it('keeps row numbers and flags invalid or ambiguous source values', () => {
    const data: Sheet[] = [{ sheet: 'Master', data: [
      headers,
      [],
      [null, 'Example', 'Alex', 'unknown', 'invalid', '31/02/1985', null, 'Wellness', null, null, null, '11/27/26'],
    ] }];
    const [row] = mapRegistrationWorkbook(data, today);
    expect(row.row).toBe(3);
    expect(row.errors).toEqual(expect.arrayContaining([
      'Check the date of birth in Master.', 'Check the registration date in Master.', 'Check the gender in Master.',
    ]));
    expect(row.issues).toContain('CommBank format needs review.');
    expect(row.bank_account).toBe('');
  });

  it('resolves one department and normalizes name order for duplicate review', () => {
    const profiles = [
      { id: 'head', name: 'Health & Medical Services', department_code: '21', division_code: '00' },
      { id: 'division', name: 'Public Health', department_code: '21', division_code: '01' },
    ];
    expect(registrationDepartment(' Health & medical services ', profiles)).toBe('head');
    expect(registrationDepartment('21', profiles)).toBe('head');
    expect(registrationDepartment('21-01', profiles)).toBe('division');
    expect(registrationDepartment('Health', profiles)).toBe('');
    expect(registrationNameKey('Example,  ALEX')).toBe(registrationNameKey('Alex Example'));
  });
});
