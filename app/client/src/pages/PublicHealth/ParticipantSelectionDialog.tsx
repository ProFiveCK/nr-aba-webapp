import { useState } from 'react';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { matchesSearch } from '../../features/public-health/format';
import type { PublicHealthPersonAtDoor } from '../../features/public-health/types';
import { Field, INPUT, LevelBadge } from './fields';

export function ParticipantSelectionDialog({
  participants, title, description, searchLabel, actionLabel, allowSelectAll = false, onSubmit, onClose,
}: {
  participants: PublicHealthPersonAtDoor[];
  title: string;
  description: string;
  searchLabel: string;
  actionLabel: string;
  allowSelectAll?: boolean;
  onSubmit: (ids: string[]) => Promise<void>;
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

  const save = async () => {
    setError('');
    setSaving(true);
    try {
      await onSubmit([...selected]);
    } catch (err) {
      setError((err as Error)?.message || 'The selection could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={title} description={description} size="xl"
      onClose={onClose} closeDisabled={saving} footer={
        <ModalActions>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={() => void save()} loading={saving} disabled={!selected.size || overLimit}>
            {selected.size ? actionLabel + ' (' + selected.size + ')' : actionLabel}
          </Button>
        </ModalActions>
      }>
      <fieldset className="space-y-3" disabled={saving}>
        <legend className="sr-only">Choose participants</legend>
        <Field label={searchLabel}>
          <input type="search" className={INPUT} value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Name, participant ID or department" />
        </Field>
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        {overLimit && <p className="text-sm font-semibold text-rose-700">Select up to 300 participants at a time.</p>}
        {shown.length ? (
          <>
            {allowSelectAll && (
              <label className="flex items-center gap-2 text-sm font-semibold text-gray-700">
                <input type="checkbox" checked={allShownSelected} onChange={(e) => select(shown.map(({ id }) => id), e.target.checked)} />
                Select all shown ({shown.length})
              </label>
            )}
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
        ) : <p className="text-sm text-gray-600">No participants match this search.</p>}
      </fieldset>
    </Modal>
  );
}
