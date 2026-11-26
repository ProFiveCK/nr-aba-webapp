import { useMemo, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { formatDate, toIsoDate, todayIsoDate } from '../../lib/date';
import { formatValue, healthyRangeText } from '../../features/public-health/format';
import { Field, INPUT } from './fields';
import type {
  PublicHealthAssessment, PublicHealthKpi, PublicHealthParticipant, PublicHealthParticipantRecord,
} from '../../features/public-health/types';

/** The next check-in, offered four weeks after this one; the specialist can change it. */
const NEXT_CHECK_IN_DAYS = 28;

function addDays(iso: string, days: number) {
  const [y, m, d] = iso.split('-').map(Number);
  return toIsoDate(new Date(y, m - 1, d + days));
}

/**
 * Records a check-in, or corrects one. One box per measure, with the last
 * reading beside it so a mistyped value stands out; anything left blank was
 * not measured. BMI is worked out on save from weight and height.
 */
export function CheckInForm({ participant, kpis, assessment, onSaved, onClose }: {
  participant: PublicHealthParticipant;
  kpis: PublicHealthKpi[];
  /** Given to correct an existing check-in. */
  assessment?: PublicHealthAssessment | null;
  onSaved: (record: PublicHealthParticipantRecord) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const editing = Boolean(assessment);
  // A retired measure that this check-in recorded still shows, so it can be corrected.
  const fields = useMemo(
    () => kpis.filter((kpi) => !kpi.calculation && (kpi.active || (assessment && assessment.values[kpi.code] !== undefined))),
    [kpis, assessment]
  );
  const bmi = kpis.find((kpi) => kpi.calculation === 'bmi' && kpi.active);
  const today = todayIsoDate();
  const [assessedOn, setAssessedOn] = useState(assessment?.assessed_on ?? today);
  const [nextDueOn, setNextDueOn] = useState(assessment ? assessment.next_due_on ?? '' : addDays(today, NEXT_CHECK_IN_DAYS));
  const [assessor, setAssessor] = useState(assessment?.assessor ?? localStorage.getItem('ffd.assessor') ?? '');
  const [notes, setNotes] = useState(assessment?.notes ?? '');
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((kpi) => [kpi.code, assessment?.values[kpi.code] !== undefined ? String(assessment.values[kpi.code]) : ''])));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const outOfRange = (kpi: PublicHealthKpi, raw: string) => {
    if (raw.trim() === '') return '';
    const value = Number(raw);
    if (!Number.isFinite(value)) return 'Enter a number.';
    if ((kpi.min_value !== null && value < kpi.min_value) || (kpi.max_value !== null && value > kpi.max_value)) {
      return `Expected ${kpi.min_value ?? '…'} to ${formatValue(kpi, kpi.max_value)}. Check the value.`;
    }
    return '';
  };
  const filled = fields.filter((kpi) => values[kpi.code]?.trim()).length;
  const invalid = fields.some((kpi) => outOfRange(kpi, values[kpi.code] ?? ''));

  const changeDate = (iso: string) => {
    // Keep the gap to the next check-in when the date moves, unless it was cleared.
    if (!editing && nextDueOn && assessedOn) setNextDueOn(addDays(iso || today, NEXT_CHECK_IN_DAYS));
    setAssessedOn(iso);
  };

  const save = async () => {
    if (!assessedOn) { setError('Enter the check-in date.'); return; }
    if (!filled) { setError('Enter at least one measurement.'); return; }
    if (invalid) { setError('Some values are outside the expected range. Correct them before saving.'); return; }
    setSaving(true);
    setError('');
    const payload = {
      assessed_on: assessedOn,
      next_due_on: nextDueOn || null,
      assessor: assessor.trim() || null,
      notes: notes.trim() || null,
      // When correcting, a cleared box clears the reading; when adding, it was not taken.
      values: Object.fromEntries(fields
        .filter((kpi) => editing || values[kpi.code]?.trim())
        .map((kpi) => [kpi.code, values[kpi.code]?.trim() ? Number(values[kpi.code]) : null])),
    };
    try {
      const record = editing
        ? await apiClient.put<PublicHealthParticipantRecord>(`/public-health/assessments/${assessment!.id}`, payload)
        : await apiClient.post<PublicHealthParticipantRecord>(`/public-health/participants/${participant.id}/assessments`, payload);
      if (assessor.trim()) localStorage.setItem('ffd.assessor', assessor.trim());
      addToast(editing ? 'Check-in corrected.' : `Check-in recorded for ${participant.full_name}.`, 'success');
      onSaved(record);
      onClose();
    } catch (err) {
      setError((err as Error)?.message || 'The check-in could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={editing ? `Correct check-in of ${formatDate(assessment!.assessed_on)}` : 'Record check-in'}
      description={<>{participant.full_name}{participant.last_assessed_on && !editing ? <> · last check-in {formatDate(participant.last_assessed_on)}</> : null}</>}
      onClose={onClose}
      closeDisabled={saving}
      closeLabel="Close check-in form"
      size="lg"
    >
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Check-in date *">
            <AustralianDateInput value={assessedOn} onChange={(e) => changeDate(e.target.value)} className={INPUT} max={today} name="assessed_on" />
          </Field>
          <Field label="Measured by">
            <input value={assessor} onChange={(e) => setAssessor(e.target.value)} className={INPUT} placeholder="Specialist’s name" />
          </Field>
          <Field label="Next check-in">
            <AustralianDateInput value={nextDueOn} onChange={(e) => setNextDueOn(e.target.value)} className={INPUT} min={assessedOn || undefined} name="next_due_on" />
          </Field>
        </div>

        <div>
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="text-sm font-semibold text-gray-900">Measurements</h3>
            <p className="text-xs text-gray-500">{filled} of {fields.length} entered · leave blank if not measured</p>
          </div>
          <div className="mt-2 grid gap-x-4 gap-y-3 sm:grid-cols-2">
            {fields.map((kpi) => {
              const last = participant.latest?.[kpi.code];
              const problem = outOfRange(kpi, values[kpi.code] ?? '');
              const range = healthyRangeText(kpi);
              return (
                <Field
                  key={kpi.code}
                  label={<>{kpi.label}{!kpi.active && <span className="ml-1 text-xs font-normal text-gray-500">(retired)</span>}</>}
                  error={problem || undefined}
                  hint={[
                    last && !editing ? `Last: ${formatValue(kpi, last.value)} on ${formatDate(last.assessed_on)}` : '',
                    range ? `Healthy: ${range}` : '',
                  ].filter(Boolean).join(' · ') || undefined}
                >
                  <div className="relative">
                    <input
                      type="number"
                      inputMode="decimal"
                      step={kpi.decimals ? 1 / 10 ** kpi.decimals : 1}
                      value={values[kpi.code] ?? ''}
                      onChange={(e) => setValues((prev) => ({ ...prev, [kpi.code]: e.target.value }))}
                      aria-invalid={Boolean(problem)}
                      className={`${INPUT} pr-16 tabular-nums ${problem ? 'border-rose-400' : ''}`}
                    />
                    {kpi.unit && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-gray-500">{kpi.unit}</span>}
                  </div>
                </Field>
              );
            })}
          </div>
          {bmi && <p className="mt-3 text-xs text-gray-500">BMI is worked out from weight and height when you save. If height is not measured today, the last recorded height is used.</p>}
        </div>

        <Field label="Notes" hint="Observations, advice given, or why a measure was not taken.">
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className={INPUT} />
        </Field>

        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{editing ? 'Save correction' : 'Save check-in'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

