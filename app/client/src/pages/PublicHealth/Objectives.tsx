import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, Modal, ModalActions } from '../../components/Ui';
import { INDICATORS, indicatorText } from '../../features/public-health/format';
import type { PublicHealthIndicator, PublicHealthObjective } from '../../features/public-health/types';
import { Field, INPUT } from './fields';

/** The programme's objectives, each measured on Monitoring against its target. */
export function Objectives() {
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [objectives, setObjectives] = useState<PublicHealthObjective[]>([]);
  const [editing, setEditing] = useState<PublicHealthObjective | 'new' | null>(null);

  useEffect(() => {
    apiClient.get<PublicHealthObjective[]>('/public-health/objectives')
      .then((rows) => setObjectives(rows || []))
      .catch((err) => addToast((err as Error)?.message || 'Objectives could not be loaded.', 'error'));
  }, [addToast]);

  const remove = async (o: PublicHealthObjective) => {
    if (!(await confirm({ title: 'Remove objective?', message: o.objective, confirmLabel: 'Remove', tone: 'danger' }))) return;
    try {
      await apiClient.delete(`/public-health/objectives/${o.id}`);
      setObjectives((prev) => prev.filter((x) => x.id !== o.id));
    } catch (err) {
      addToast((err as Error)?.message || 'The objective could not be removed.', 'error');
    }
  };

  return (
    <section id="objectives" className="app-panel scroll-mt-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-gray-900">Objectives</h2>
        <button onClick={() => setEditing('new')} className="toolbar-button wellness-primary">Add objective</button>
      </div>
      {objectives.length > 0 && (
        <ul className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
          {objectives.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
              <span className="min-w-0 flex-1 font-medium text-gray-900">{o.objective}</span>
              <span className="text-sm text-gray-600">{INDICATORS[o.indicator].label} · target {indicatorText(o.indicator, o.target)}</span>
              <button onClick={() => setEditing(o)} className="wellness-row-action">Edit</button>
              <button onClick={() => remove(o)} className="text-xs font-semibold text-rose-700 hover:underline">Remove</button>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <ObjectiveForm objective={editing === 'new' ? null : editing} onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setObjectives((prev) => (prev.some((x) => x.id === saved.id) ? prev.map((x) => (x.id === saved.id ? saved : x)) : [...prev, saved]));
            setEditing(null);
          }} />
      )}
    </section>
  );
}

function ObjectiveForm({ objective, onSaved, onClose }: {
  objective: PublicHealthObjective | null;
  onSaved: (objective: PublicHealthObjective) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState({
    objective: objective?.objective ?? '',
    indicator: objective?.indicator ?? ('' as PublicHealthIndicator | ''),
    target: objective ? String(objective.target) : '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const rate = form.indicator ? INDICATORS[form.indicator].rate : false;

  const save = async () => {
    setSaving(true);
    setError('');
    const payload = { objective: form.objective.trim(), indicator: form.indicator, target: Number(form.target) };
    try {
      onSaved(objective
        ? await apiClient.put<PublicHealthObjective>(`/public-health/objectives/${objective.id}`, payload)
        : await apiClient.post<PublicHealthObjective>('/public-health/objectives', payload));
    } catch (err) {
      setError((err as Error)?.message || 'The objective could not be saved.');
      setSaving(false);
    }
  };

  return (
    <Modal title={objective ? 'Edit objective' : 'Add objective'} onClose={onClose} closeDisabled={saving} closeLabel="Close objective" size="sm">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Field label="Objective">
          <input value={form.objective} onChange={(e) => setForm({ ...form, objective: e.target.value })} maxLength={200} className={INPUT} autoFocus />
        </Field>
        <Field label="Measured by">
          <select value={form.indicator} onChange={(e) => setForm({ ...form, indicator: e.target.value as PublicHealthIndicator })} className={INPUT}>
            <option value="">Choose…</option>
            {(Object.keys(INDICATORS) as PublicHealthIndicator[]).map((key) => <option key={key} value={key}>{INDICATORS[key].label}</option>)}
          </select>
        </Field>
        <Field label={rate ? 'Target (%)' : 'Target'}>
          <input type="number" min={0} max={rate ? 100 : undefined} step="any" inputMode="decimal" value={form.target}
            onChange={(e) => setForm({ ...form, target: e.target.value })} className={`${INPUT} sm:w-32`} />
        </Field>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={!form.objective.trim() || !form.indicator || form.target === ''}>Save</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
