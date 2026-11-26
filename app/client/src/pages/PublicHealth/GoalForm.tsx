import { useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { formatDate, todayIsoDate } from '../../lib/date';
import { LEVELS, formatValue, healthyRangeText } from '../../features/public-health/format';
import { Field, INPUT } from './fields';
import type {
  PublicHealthKpi, PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthTierCode,
} from '../../features/public-health/types';

/**
 * Sets a milestone goal: a target on one measure, toward a level. The latest
 * reading becomes the baseline the progress bar starts from. "Save and add
 * another" keeps the level, since a milestone is usually several goals.
 */
export function GoalForm({ participant, kpis, onSaved, onClose }: {
  participant: PublicHealthParticipant;
  kpis: PublicHealthKpi[];
  onSaved: (record: PublicHealthParticipantRecord) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const choices = kpis.filter((kpi) => kpi.active && kpi.direction !== 'none');
  const levels = LEVELS.filter((level) => level !== 'LV0' && LEVELS.indexOf(level) > LEVELS.indexOf(participant.current_level));
  const [kpiCode, setKpiCode] = useState(choices[0]?.code ?? '');
  const [level, setLevel] = useState<PublicHealthTierCode | ''>(levels[0] ?? '');
  const [target, setTarget] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState(0);

  const kpi = choices.find((k) => k.code === kpiCode);
  const latest = kpi ? participant.latest?.[kpi.code] : undefined;
  const range = kpi ? healthyRangeText(kpi) : '';

  if (!levels.length) {
    return (
      <Modal title="Set a goal" onClose={onClose} size="sm">
        <p className="text-sm text-gray-700">{participant.full_name} is at the top level ({participant.current_level}). There is no higher level to set goals toward.</p>
        <ModalActions><Button onClick={onClose}>Close</Button></ModalActions>
      </Modal>
    );
  }

  const save = async (another: boolean) => {
    if (!kpi) { setError('Choose a measure.'); return; }
    if (!level) { setError('Choose the level this goal leads to.'); return; }
    if (target.trim() === '' || !Number.isFinite(Number(target))) { setError('Enter a target value.'); return; }
    setSaving(true);
    setError('');
    try {
      const record = await apiClient.post<PublicHealthParticipantRecord>(`/public-health/participants/${participant.id}/goals`, {
        kpi_code: kpi.code, target_level: level, target_value: Number(target), due_on: dueOn || null, notes: notes.trim() || null,
      });
      addToast(`Goal set: ${kpi.label} toward ${level}.`, 'success');
      if (another) {
        setAdded((n) => n + 1);
        setTarget('');
        setNotes('');
        const next = choices.find((k) => k.code !== kpi.code && !record.goals.some((g) => g.kpi_code === k.code));
        if (next) setKpiCode(next.code);
        onSaved(record);
      } else {
        onSaved(record);
        onClose();
      }
    } catch (err) {
      setError((err as Error)?.message || 'The goal could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Set a goal"
      description={<>{participant.full_name} is at {participant.current_level}.{added ? ` ${added} goal${added === 1 ? '' : 's'} added.` : ''}</>}
      onClose={onClose}
      closeDisabled={saving}
      closeLabel="Close goal form"
    >
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(false); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Measure *">
            <select value={kpiCode} onChange={(e) => setKpiCode(e.target.value)} className={INPUT} autoFocus>
              {choices.map((k) => <option key={k.code} value={k.code}>{k.label}</option>)}
            </select>
          </Field>
          <Field label="Leads to level *" hint="Meeting every goal for a level makes them ready to move up.">
            <select value={level} onChange={(e) => setLevel(e.target.value as PublicHealthTierCode)} className={INPUT}>
              {levels.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </Field>
        </div>

        {kpi && (
          <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700">
            {latest
              ? <>Latest {kpi.label.toLowerCase()}: <strong className="tabular-nums">{formatValue(kpi, latest.value)}</strong> on {formatDate(latest.assessed_on)}. This becomes the baseline.</>
              : <>No {kpi.label.toLowerCase()} recorded yet. Progress will show once it has been measured.</>}
            {range && <span className="block text-xs text-gray-500">Healthy range: {range}</span>}
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={`Target: ${kpi?.direction === 'higher' ? 'at least' : 'at most'} *`}>
            <div className="relative">
              <input
                type="number"
                inputMode="decimal"
                step={kpi?.decimals ? 1 / 10 ** kpi.decimals : 1}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className={`${INPUT} pr-16 tabular-nums`}
              />
              {kpi?.unit && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-gray-500">{kpi.unit}</span>}
            </div>
          </Field>
          <Field label="Aim to reach by">
            <AustralianDateInput value={dueOn} onChange={(e) => setDueOn(e.target.value)} className={INPUT} min={todayIsoDate()} name="due_on" />
          </Field>
        </div>
        <Field label="Notes" hint="How the participant plans to get there, or advice given.">
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className={INPUT} />
        </Field>

        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>{added ? 'Done' : 'Cancel'}</Button>
          <Button type="button" variant="secondary" onClick={() => save(true)} disabled={saving}>Save and add another</Button>
          <Button type="submit" loading={saving}>Save goal</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
