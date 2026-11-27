import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { todayIsoDate } from '../../lib/date';
import { Field, FieldSet, INPUT } from './fields';
import { LEVELS, departmentText, formatBsbInput } from '../../features/public-health/format';
import { EmployeePicker } from './EmployeePicker';
import type {
  DepartmentProfile, PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthTierCode,
} from '../../features/public-health/types';

const FIELDS = [
  'full_name', 'date_of_birth', 'sex', 'phone', 'village', 'department_profile_id', 'employee_id', 'emergency_contact',
  'enrolled_on', 'consent_on', 'external_ref',
  'bank_bsb', 'bank_account', 'bank_account_name',
] as const;
type FormState = Record<(typeof FIELDS)[number], string>;

/**
 * Registers a participant, at the level the officer assigns, or edits their
 * master record. Officers only: it carries bank details. Blank fields are
 * sent as blank so a value can be cleared. Nothing about health is kept here.
 */
export function ParticipantForm({ participant, onSaved, onClose }: {
  participant: PublicHealthParticipant | null;
  onSaved: (record: PublicHealthParticipantRecord) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const [form, setForm] = useState<FormState>(() => {
    const initial = Object.fromEntries(FIELDS.map((key) => [key, String(participant?.[key as keyof PublicHealthParticipant] ?? '')])) as FormState;
    if (!participant) initial.enrolled_on = todayIsoDate();
    return initial;
  });
  const [level, setLevel] = useState<PublicHealthTierCode>('LV1');
  const [departments, setDepartments] = useState<DepartmentProfile[]>([]);

  useEffect(() => {
    apiClient.get<DepartmentProfile[]>('/department-profiles/active').then((rows) => setDepartments(rows || [])).catch(() => setDepartments([]));
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (key: keyof FormState) => (value: string) => setForm((prev) => ({ ...prev, [key]: value }));
  const text = (key: keyof FormState) => ({
    value: form[key],
    onChange: (e: { target: { value: string } }) => set(key)(e.target.value),
    className: INPUT,
  });

  const save = async () => {
    if (!form.full_name.trim()) {
      setError('Enter the participant’s full name.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = Object.fromEntries(FIELDS.map((key) => [key, form[key].trim() || null]));
      const record = participant
        ? await apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${participant.id}`, payload)
        : await apiClient.post<PublicHealthParticipantRecord>('/public-health/participants', { ...payload, level });
      addToast(participant ? 'Participant details saved.' : `${record.full_name} registered at ${record.current_level}.`, 'success');
      onSaved(record);
      onClose();
    } catch (err) {
      setError((err as Error)?.message || 'The participant could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={participant ? `Edit ${participant.full_name}` : 'Register participant'}
      onClose={onClose}
      closeDisabled={saving}
      closeLabel="Close participant form"
      size="lg"
    >
      <form className="space-y-6" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <FieldSet title="Personal">
          {/* Not a <label>: a label passes clicks on to the first control inside it, which would undo the choice. */}
          <div className="text-sm font-medium text-gray-700">
            Employee record
            <div className="mt-1">
            <EmployeePicker
              value={form.employee_id}
              label={participant?.employee_name ?? null}
              onChange={(match) => setForm((prev) => ({
                ...prev,
                employee_id: match?.id ?? '',
                full_name: prev.full_name || match?.display_name || '',
                department_profile_id: prev.department_profile_id || match?.department_profile_id || '',
              }))}
            />
            </div>
          </div>
          <Field label="Full name">
            <input {...text('full_name')} autoFocus placeholder="e.g. Jane Doe" autoComplete="off" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Date of birth">
              <AustralianDateInput value={form.date_of_birth} onChange={(e) => set('date_of_birth')(e.target.value)} className={INPUT} max={todayIsoDate()} name="date_of_birth" />
            </Field>
            <Field label="Sex">
              <select {...text('sex')}>
                <option value="">Not recorded</option>
                <option value="female">Female</option>
                <option value="male">Male</option>
              </select>
            </Field>
            <Field label="Phone">
              <input {...text('phone')} inputMode="tel" placeholder="e.g. 557 1234" />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Village / district">
              <input {...text('village')} placeholder="e.g. Aiwo" />
            </Field>
            <Field label="Department">
              <select {...text('department_profile_id')}>
                <option value="">Not set</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{departmentText(d)}</option>)}
              </select>
            </Field>
          </div>
          <Field label="Emergency contact">
            <input {...text('emergency_contact')} placeholder="e.g. John Doe (husband) 557 9876" />
          </Field>
        </FieldSet>

        <FieldSet title="Programme">
          <div className={`grid gap-3 ${participant ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
            {!participant && (
              <Field label="Level">
                <select value={level} onChange={(e) => setLevel(e.target.value as PublicHealthTierCode)} className={INPUT}>
                  {LEVELS.map((code) => <option key={code} value={code}>{code}</option>)}
                </select>
              </Field>
            )}
            <Field label="Enrolled on">
              <AustralianDateInput value={form.enrolled_on} onChange={(e) => set('enrolled_on')(e.target.value)} className={INPUT} name="enrolled_on" />
            </Field>
            <Field label="Consent signed on">
              <AustralianDateInput value={form.consent_on} onChange={(e) => set('consent_on')(e.target.value)} className={INPUT} max={todayIsoDate()} name="consent_on" />
            </Field>
            <Field label="Reference">
              <input {...text('external_ref')} placeholder="Optional ID" />
            </Field>
          </div>
        </FieldSet>

        <FieldSet title="Bank details">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="BSB">
              <input value={form.bank_bsb} onChange={(e) => set('bank_bsb')(formatBsbInput(e.target.value))} className={`${INPUT} font-mono`} placeholder="000-000" maxLength={7} inputMode="numeric" />
            </Field>
            <Field label="Account number" className="sm:col-span-2">
              <input {...text('bank_account')} className={`${INPUT} font-mono`} placeholder="5 to 9 digits" inputMode="numeric" />
            </Field>
          </div>
          <Field label="Account name">
            <input {...text('bank_account_name')} placeholder="As held by the bank" />
          </Field>
        </FieldSet>

        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{participant ? 'Save details' : 'Register'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
