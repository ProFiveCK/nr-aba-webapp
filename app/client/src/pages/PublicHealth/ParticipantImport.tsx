import { useRef, useState } from 'react';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { apiClient } from '../../lib/api';
import { formatDate, todayIsoDate } from '../../lib/date';
import { departmentText, LEVELS } from '../../features/public-health/format';
import {
  existingRegistrationMatch, mapRegistrationWorkbook, registrationDepartment, registrationNameKey,
} from '../../features/public-health/registrationWorkbook';
import type { RegistrationWorkbookRow } from '../../features/public-health/registrationWorkbook';
import type { DepartmentProfile, PublicHealthParticipant } from '../../features/public-health/types';
import { Field, INPUT } from './fields';

export interface RegistrationImportResult {
  created: number;
  inactive: number;
  skippedRows: number[];
}

interface PreviewRow extends RegistrationWorkbookRow {
  match: string;
  include: boolean;
  consent_on: string;
  activate: boolean;
}

export function ParticipantImport({ participants, onImported, onClose }: {
  participants: PublicHealthParticipant[];
  onImported: (result: RegistrationImportResult) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<PreviewRow[]>([]);
  const [departments, setDepartments] = useState<DepartmentProfile[]>([]);
  const [departmentIds, setDepartmentIds] = useState<Record<string, string>>({});
  const [fileName, setFileName] = useState('');
  const [includeBank, setIncludeBank] = useState(false);
  const [busy, setBusy] = useState<'reading' | 'saving' | null>(null);
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const today = todayIsoDate();

  const read = async (file: File) => {
    setRows([]);
    setFileName('');
    setError('');
    setIncludeBank(false);
    if (!/\.xlsx$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
      setError('Choose an .xlsx workbook up to 5 MB.');
      return;
    }
    setBusy('reading');
    try {
      const [{ default: readWorkbook }, profiles] = await Promise.all([
        import('read-excel-file/browser'),
        apiClient.get<DepartmentProfile[]>('/department-profiles/active'),
      ]);
      const sheets = await readWorkbook(file).catch(() => { throw new Error('This file could not be read as an Excel workbook.'); });
      const mapped = mapRegistrationWorkbook(sheets, today);
      const firstRow = new Map<string, number>();
      setRows(mapped.map((item) => {
        const existing = existingRegistrationMatch(item, participants);
        const identity = JSON.stringify([registrationNameKey(item.full_name), item.date_of_birth]);
        const first = firstRow.get(identity);
        const match = existing ? `Possible match to ${existing.participant_code}` : first ? `Matches workbook row ${first}` : '';
        if (!item.errors.length && !match) firstRow.set(identity, item.row);
        return { ...item, match, include: !item.errors.length && !match, consent_on: '', activate: false };
      }));
      setDepartments(profiles);
      setDepartmentIds(Object.fromEntries(mapped.map(({ department }) => [department, registrationDepartment(department, profiles)])));
      setFileName(file.name);
    } catch (err) {
      setError((err as Error).message || 'The workbook could not be opened.');
    } finally {
      setBusy(null);
    }
  };

  const update = (row: number, changes: Partial<PreviewRow>) => {
    setRows((current) => current.map((item) => item.row === row ? { ...item, ...changes } : item));
  };
  const selected = rows.filter((item) => item.include);
  const departmentNames = [...new Set(selected.map((item) => item.department))];
  const missingDepartment = departmentNames.some((name) => !departmentIds[name]);

  const save = async () => {
    setError('');
    setBusy('saving');
    try {
      const result = await apiClient.post<RegistrationImportResult>('/public-health/participants/excel-import', {
        participants: selected.map((item) => ({
          row: item.row,
          full_name: item.full_name,
          date_of_birth: item.date_of_birth,
          enrolled_on: item.enrolled_on,
          sex: item.sex,
          phone: item.phone,
          village: item.village,
          email: item.email,
          job_title: item.job_title,
          emergency_contact: item.emergency_contact,
          emergency_contact_name: item.emergency_contact_name,
          emergency_contact_phone: item.emergency_contact_phone,
          department_profile_id: departmentIds[item.department],
          status: item.activate ? 'active' : 'inactive',
          consent_on: item.consent_on || null,
          level: item.level || null,
          bank_bsb: includeBank ? item.bank_bsb || null : null,
          bank_account: includeBank ? item.bank_account || null : null,
          bank_account_name: includeBank && item.bank_account ? item.bank_account_name || null : null,
        })),
      });
      onImported(result);
    } catch (err) {
      setError((err as Error).message || 'The participants could not be imported.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Import Excel registrations" size="2xl" onClose={onClose} closeDisabled={busy === 'saving'} footer={
      <ModalActions>
        <Button variant="secondary" onClick={onClose} disabled={busy === 'saving'}>Cancel</Button>
        <Button onClick={() => void save()} loading={busy === 'saving'}
          disabled={Boolean(busy) || !selected.length || missingDepartment}>
          {selected.length === 0 ? 'Import participants' : selected.length === 1 ? 'Import 1 participant' : `Import ${selected.length} participants`}
        </Button>
      </ModalActions>
    }>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => fileInput.current?.click()} disabled={Boolean(busy)}>
            {fileName ? 'Change workbook' : 'Choose Excel workbook'}
          </Button>
          <input ref={fileInput} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden" onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void read(file);
            }} />
          {!rows.length && <span className="text-sm text-gray-600">Use an .xlsx file with a Master sheet.</span>}
        </div>
        {busy === 'reading' && <p className="text-sm text-gray-600" role="status">Reading workbook…</p>}
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        {rows.length > 0 && (
          <fieldset disabled={Boolean(busy)} className="space-y-4">
            <legend className="sr-only">Review registrations</legend>
            <p className="break-words text-sm font-semibold text-gray-900">{fileName} · {rows.length} candidate rows</p>
            {departmentNames.length > 0 && (
              <div className="grid gap-3 sm:grid-cols-2">
                {departmentNames.map((name) => (
                  <Field key={name} label={name ? `Department for ${name}` : 'Department for blank cells'}>
                    <select className={INPUT} value={departmentIds[name] || ''} onChange={(e) => setDepartmentIds((ids) => ({ ...ids, [name]: e.target.value }))}>
                      <option value="">Choose a department</option>
                      {departments.map((department) => <option key={department.id} value={department.id}>{departmentText(department)}</option>)}
                    </select>
                  </Field>
                ))}
              </div>
            )}
            <p className="text-sm text-gray-600">
              Rows are imported as inactive unless you record signed consent, confirm the starting level, and choose to activate them.
              Rows with no starting level use LV0.
            </p>
            {rows.some((item) => item.bank_account) && (
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
                <input type="checkbox" checked={includeBank} onChange={(e) => setIncludeBank(e.target.checked)} />
                Include verified CommBank BSB and account numbers
              </label>
            )}
            <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200">
              {rows.map((item) => (
                <li key={item.row} className="grid grid-cols-[auto_1fr] items-start gap-3 p-3">
                  <input type="checkbox" className="mt-1" aria-label={`Include row ${item.row}`}
                    checked={item.include} disabled={Boolean(item.match) || Boolean(item.errors.length)}
                    onChange={(e) => update(item.row, { include: e.target.checked })} />
                  <details className="min-w-0 text-sm">
                    <summary className="cursor-pointer break-words font-semibold text-gray-900">
                      {item.full_name || 'Name missing'} <span className="font-normal text-gray-600">· Row {item.row}</span>
                      {item.include && <span className="ml-2 font-normal text-gray-600">{item.activate ? 'Active' : 'Inactive'}</span>}
                    </summary>
                    <dl className="mt-2 grid gap-2 text-sm text-gray-700 sm:grid-cols-2">
                      {[
                        ['Date of birth', formatDate(item.date_of_birth)], ['Registration date', formatDate(item.enrolled_on)],
                        ['Gender', item.sex === 'female' ? 'Female' : item.sex === 'male' ? 'Male' : ''],
                        ['District', item.village], ['Phone', item.phone], ['Email', item.email], ['Job title', item.job_title],
                        ['Emergency contact', item.emergency_contact], ['Workbook status', item.source_status],
                        ['CommBank', item.bank_account ? `${item.bank_bsb} · ••••${item.bank_account.slice(-4)}` : ''],
                      ].map(([label, value]) => (
                        <div key={label} className="break-words"><dt className="font-semibold">{label}</dt><dd>{value || '—'}</dd></div>
                      ))}
                    </dl>
                    {item.include && (
                      <div className="mt-3 grid gap-3 sm:grid-cols-2">
                        <Field label="Consent signed on">
                          <AustralianDateInput name={`consent-${item.row}`} className={INPUT} max={today}
                            value={item.consent_on} onChange={(e) => update(item.row, { consent_on: e.target.value, ...(!e.target.value && { activate: false }) })} />
                        </Field>
                        <Field label="Starting level">
                          <select className={INPUT} value={item.level} onChange={(e) => {
                            const level = e.target.value as PreviewRow['level'];
                            update(item.row, { level, ...(!level && { activate: false }) });
                          }}>
                            <option value="">Unassigned (imports at LV0)</option>
                            {LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}
                          </select>
                        </Field>
                        {includeBank && item.bank_account && (
                          <Field label="Verified account holder name">
                            <input className={INPUT} maxLength={120} value={item.bank_account_name}
                              onChange={(e) => update(item.row, { bank_account_name: e.target.value })} />
                          </Field>
                        )}
                        <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
                          <input type="checkbox" checked={item.activate} disabled={!item.consent_on || !item.level}
                            onChange={(e) => update(item.row, { activate: e.target.checked })} />
                          Activate on import
                        </label>
                      </div>
                    )}
                  </details>
                  {(item.match || item.errors.length > 0 || item.issues.length > 0) && (
                    <div className="col-start-2 space-y-1 text-xs">
                      {item.match && <p className="font-semibold text-amber-800">{item.match}</p>}
                      {item.errors.map((message) => <p key={message} className="font-semibold text-rose-700">{message}</p>)}
                      {item.issues.length > 0 && <p className="text-gray-600">{item.issues.join(' ')}</p>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
        )}
      </div>
    </Modal>
  );
}
