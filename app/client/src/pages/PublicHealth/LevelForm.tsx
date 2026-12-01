import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { LEVELS, attendedText, money, phaseText } from '../../features/public-health/format';
import { Field, INPUT, LevelBadge } from './fields';
import type {
  PublicHealthParticipant, PublicHealthParticipantRecord, PublicHealthTier, PublicHealthTierCode,
} from '../../features/public-health/types';

/**
 * Changes a participant's level, which changes their allowance. When they are
 * ready to move up, the level and the reason (the phase they completed, or
 * being verified) come filled in; the officer still confirms, because this
 * changes pay. Nobody leaves LV0 until verified.
 */
export function LevelForm({ participant, onSaved, onClose }: {
  participant: PublicHealthParticipant;
  onSaved: (record: PublicHealthParticipantRecord) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const ready = participant.ready_level;
  const metPhase = participant.completed_phases.find((p) => p.met);
  const [level, setLevel] = useState<PublicHealthTierCode>(ready ?? participant.current_level);
  const [reason, setReason] = useState(ready && metPhase
    ? `Attended ${attendedText(metPhase)} sessions in ${phaseText(metPhase)}`
    : ready ? 'Verified' : '');
  const unverified = participant.current_level === 'LV0' ? participant.verification_missing : [];
  const [tiers, setTiers] = useState<PublicHealthTier[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiClient.get<PublicHealthTier[]>('/public-health/tiers').then((rows) => setTiers(rows || [])).catch(() => setTiers([]));
  }, []);

  const allowance = (code: PublicHealthTierCode) => {
    if (code === 'LV0') return <span className="text-gray-500">No payment</span>;
    if (!tiers) return null;
    const amount = Number(tiers.find((t) => t.code === code)?.monthly_amount ?? 0);
    return amount > 0 ? money(amount) : <span className="text-gray-400">Not set</span>;
  };

  const unchanged = level === participant.current_level;
  const save = async () => {
    if (!reason.trim()) { setError('Enter a reason.'); return; }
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
      title={ready ? `Move up to ${ready}` : 'Change level'}
      description={participant.full_name}
      onClose={onClose}
      closeDisabled={saving}
      closeLabel="Close level form"
      size="sm"
    >
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (!unchanged) save(); }}>
        {unverified.length > 0 && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">Not verified. Missing {unverified.join(', ')}.</p>
        )}
        <fieldset className="overflow-hidden rounded-xl border border-gray-200">
          <legend className="sr-only">Level</legend>
          <div className="flex justify-between bg-gray-50 px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-gray-500" aria-hidden="true">
            <span>Level</span><span>Per fortnight</span>
          </div>
          {LEVELS.map((code) => {
            const selected = level === code;
            const locked = unverified.length > 0 && code !== 'LV0';
            return (
              <label
                key={code}
                className={`flex items-center gap-3 border-t border-gray-100 px-4 py-3 text-sm transition-colors ${locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'} ${selected ? 'bg-[#eef3fb]' : locked ? '' : 'hover:bg-gray-50'}`}
              >
                <input type="radio" name="level" value={code} checked={selected} disabled={locked} onChange={() => setLevel(code)} className="h-4 w-4 shrink-0 accent-brand" />
                <LevelBadge level={code} />
                {code === participant.current_level && <span className="text-xs font-medium text-gray-500">Current</span>}
                <span className="ml-auto font-medium tabular-nums text-gray-900">{allowance(code)}</span>
              </label>
            );
          })}
        </fieldset>

        <Field label="Reason" error={error || undefined}>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className={INPUT} placeholder="e.g. Attended every session in phase 1" />
        </Field>

        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={unchanged}>{unchanged ? 'Save' : `Move to ${level}`}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
