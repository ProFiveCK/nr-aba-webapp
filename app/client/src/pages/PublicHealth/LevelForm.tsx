import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { LEVELS, money } from '../../features/public-health/format';
import { Field, INPUT, LevelBadge } from './fields';
import type {
  PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthTier, PublicHealthTierCode,
} from '../../features/public-health/types';

/**
 * Changes a participant's level, which changes their allowance. When they are
 * ready to move up, the level and the reason come filled in; the officer
 * still confirms, because this changes pay.
 */
export function LevelForm({ participant, onSaved, onClose }: {
  participant: PublicHealthParticipant;
  onSaved: (record: PublicHealthParticipantRecord) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const ready = participant.ready_level;
  const metGoals = participant.goals.filter((g) => g.met && ready && LEVELS.indexOf(g.target_level) <= LEVELS.indexOf(ready));
  const lastMet = metGoals.map((g) => g.latest_on).filter(Boolean).sort().at(-1);
  const [level, setLevel] = useState<PublicHealthTierCode>(ready ?? participant.current_level);
  const [reason, setReason] = useState(ready
    ? `Met all ${ready} goals${lastMet ? ` at the check-in on ${formatDate(lastMet)}` : ''}.`
    : '');
  const [tiers, setTiers] = useState<PublicHealthTier[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiClient.get<PublicHealthTier[]>('/public-health/tiers').then((rows) => setTiers(rows || [])).catch(() => setTiers([]));
  }, []);
  const amount = (code: string) => tiers.find((t) => t.code === code)?.monthly_amount;
  const openGoalsReached = participant.goals.filter((g) => LEVELS.indexOf(g.target_level) <= LEVELS.indexOf(level));

  const save = async () => {
    if (level === participant.current_level) { setError(`${participant.full_name} is already at ${level}.`); return; }
    if (!reason.trim()) { setError('Give a reason. It is kept in the level history.'); return; }
    setSaving(true);
    setError('');
    try {
      const record = await apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${participant.id}/level`, { level, reason: reason.trim() });
      addToast(`${participant.full_name} moved to ${level}.`, 'success');
      onSaved(record);
      onClose();
    } catch (err) {
      setError((err as Error)?.message || 'The level could not be changed.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={ready ? `Move ${participant.full_name} up to ${ready}` : `Change level for ${participant.full_name}`}
      description={<>Currently <LevelBadge level={participant.current_level} /> {amount(participant.current_level) !== undefined && <>at {money(amount(participant.current_level))} per fortnight</>}</>}
      onClose={onClose}
      closeDisabled={saving}
      closeLabel="Close level form"
    >
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <fieldset>
          <legend className="text-sm font-medium text-gray-700">New level</legend>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {LEVELS.map((code) => {
              const selected = level === code;
              return (
                <label
                  key={code}
                  className={`flex cursor-pointer flex-col items-start gap-1 rounded-lg border p-3 text-sm transition focus-within:ring-2 focus-within:ring-brand/40 ${selected ? 'border-brand bg-[#eef3fb] ring-1 ring-brand' : 'border-gray-200 hover:border-gray-300'}`}
                >
                  <input type="radio" name="level" value={code} checked={selected} onChange={() => setLevel(code)} className="sr-only" />
                  <span className="flex items-center gap-1.5"><LevelBadge level={code} />{code === participant.current_level && <span className="text-xs text-gray-500">current</span>}</span>
                  <span className="tabular-nums text-gray-700">{code === 'LV0' ? 'No payment' : amount(code) !== undefined ? `${money(amount(code))} / fn` : '…'}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
        <Field label="Reason *" hint="Kept in the participant’s level history and the audit log.">
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} className={INPUT} placeholder="e.g. Met milestone 2 goals" />
        </Field>
        <ul className="space-y-1 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
          <li>The new allowance applies from the next pay run created. A draft pay run keeps the level it was created with.</li>
          {level !== participant.current_level && openGoalsReached.length > 0 && (
            <li>{openGoalsReached.length} open goal{openGoalsReached.length === 1 ? '' : 's'} toward {level} or below will close: met goals as achieved, the rest as withdrawn.</li>
          )}
        </ul>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={level === participant.current_level}>Move to {level}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
