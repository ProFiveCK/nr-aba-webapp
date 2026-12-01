import { useEffect, useRef, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { todayIsoDate } from '../../lib/date';
import { Field, FieldSet, INPUT } from './fields';
import { LEVELS, departmentText, formatBsbInput } from '../../features/public-health/format';
import type {
  DepartmentProfile, PublicHealthDuplicateMatch, PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthTierCode,
} from '../../features/public-health/types';

const FIELDS = [
  'full_name', 'date_of_birth', 'sex', 'phone', 'email', 'job_title', 'village', 'department_profile_id',
  'emergency_contact', 'emergency_contact_name', 'emergency_contact_phone',
  'enrolled_on', 'consent_on', 'external_ref',
  'bank_bsb', 'bank_account', 'bank_account_name',
] as const;
type FormState = Record<(typeof FIELDS)[number], string>;

/**
 * Registers a participant, at the level the officer assigns, or edits their
 * master record. Officers only: it carries bank details. Blank fields are
 * sent as blank so a value can be cleared. Nothing about health is kept here.
 * A new registration is first checked for possible duplicates; the officer
 * sees who it matches and may register anyway.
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
  // Null until checked; any change to the details means checking again.
  const [matches, setMatches] = useState<PublicHealthDuplicateMatch[] | null>(null);
  const warning = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (matches?.length) warning.current?.scrollIntoView({ block: 'nearest' });
  }, [matches]);
  const set = (key: keyof FormState) => (value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setMatches(null);
  };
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
      if (!participant && matches === null) {
        const found = await apiClient.post<PublicHealthDuplicateMatch[]>('/public-health/participants/matches', payload);
        setMatches(found);
        if (found.length) return;
      }
      const record = participant
        ? await apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${participant.id}`, payload)
        : await apiClient.post<PublicHealthParticipantRecord>('/public-health/participants', { ...payload, level });
      addToast(participant ? 'Participant details saved.' : `${record.full_name} registered as ${record.status} at ${record.current_level}.`, 'success');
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
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Email address">
              <input {...text('email')} type="email" maxLength={254} />
            </Field>
            <Field label="Job title / position">
              <input {...text('job_title')} maxLength={120} />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Emergency contact name">
              <input {...text('emergency_contact_name')} maxLength={120} />
            </Field>
            <Field label="Emergency contact phone">
              <input {...text('emergency_contact_phone')} inputMode="tel" maxLength={40} />
            </Field>
          </div>
          {participant?.emergency_contact && (
            <Field label="Original emergency contact entry">
              <input {...text('emergency_contact')} maxLength={200} />
            </Field>
          )}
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

        {matches && matches.length > 0 && (
          <div ref={warning} role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <p className="font-semibold">Possible duplicate</p>
            <ul className="mt-1 space-y-0.5">
              {matches.map((m) => (
                <li key={`${m.id}-${m.reason}`}>
                  <span className="font-mono">{m.participant_code}</span> {m.full_name}{m.status === 'inactive' ? ' (inactive)' : ''} · same {m.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{participant ? 'Save details' : matches?.length ? 'Register anyway' : 'Register'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
