import { useState } from 'react';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { matchesSearch } from '../../features/public-health/format';
import type { PublicHealthParticipant } from '../../features/public-health/types';
import { apiClient } from '../../lib/api';
import { Field, INPUT, LevelBadge } from './fields';

interface BulkActivationResult {
  activated: number;
  skipped: number;
}

export function ParticipantBulkActivation({ participants, onActivated, onClose }: {
  participants: PublicHealthParticipant[];
  onActivated: (result: BulkActivationResult) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const shown = participants.filter((participant) => matchesSearch(participant, search));
  const allShownSelected = shown.length > 0 && shown.every(({ id }) => selected.has(id));
  const overLimit = selected.size > 300;

  const select = (ids: string[], checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const activate = async () => {
    setError('');
    setSaving(true);
    try {
      const result = await apiClient.post<BulkActivationResult>('/public-health/participants/bulk-activate', {
        participant_ids: [...selected],
      });
      onActivated(result);
    } catch (err) {
      setError((err as Error).message || 'The participants could not be activated.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Bulk activate participants" description="Select the inactive participants to activate." size="xl"
      onClose={onClose} closeDisabled={saving} footer={
        <ModalActions>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={() => void activate()} loading={saving} disabled={!selected.size || overLimit}>
            {selected.size ? 'Activate ' + selected.size : 'Activate selected'}
          </Button>
        </ModalActions>
      }>
      <fieldset className="space-y-3" disabled={saving}>
        <legend className="sr-only">Inactive participants</legend>
        <Field label="Search inactive participants">
          <input type="search" className={INPUT} value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Name, participant ID or department" />
        </Field>
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        {overLimit && <p className="text-sm font-semibold text-rose-700">Select up to 300 participants at a time.</p>}
        {shown.length ? (
          <>
            <label className="flex items-center gap-2 text-sm font-semibold text-gray-700">
              <input type="checkbox" checked={allShownSelected} onChange={(e) => select(shown.map(({ id }) => id), e.target.checked)} />
              Select all shown ({shown.length})
            </label>
            <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200">
              {shown.map((participant) => (
                <li key={participant.id}>
                  <label className="flex items-center gap-3 p-3 text-sm">
                    <input type="checkbox" checked={selected.has(participant.id)}
                      onChange={(e) => select([participant.id], e.target.checked)} />
                    <span className="min-w-0 flex-1 break-words">
                      <span className="block font-semibold text-gray-900">{participant.full_name}</span>
                      <span className="block text-xs text-gray-600">
                        {[participant.participant_code, participant.department_label].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <LevelBadge level={participant.current_level} />
                  </label>
                </li>
              ))}
            </ul>
          </>
        ) : <p className="text-sm text-gray-600">No inactive participants match this search.</p>}
      </fieldset>
    </Modal>
  );
}
