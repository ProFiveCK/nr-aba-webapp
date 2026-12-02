import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ChevronRight, ScanLine } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { averageText, categoriesOf, useFitForDutyAccess } from '../../features/public-health/format';
import { Field, INPUT } from './fields';
import type { PublicHealthProgramme } from '../../features/public-health/types';

/** The programmes participants attend, and how well each is attended. */
export function Programmes() {
  const navigate = useNavigate();
  const { isManager } = useFitForDutyAccess();
  const [programmes, setProgrammes] = useState<PublicHealthProgramme[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<PublicHealthProgramme | 'new' | null>(null);

  useEffect(() => {
    apiClient.get<PublicHealthProgramme[]>('/public-health/programmes')
      .then((rows) => setProgrammes(rows || []))
      .catch((err) => setError((err as Error)?.message || 'Programmes could not be loaded.'))
      .finally(() => setLoading(false));
  }, []);

  const saved = (programme: PublicHealthProgramme) => {
    setProgrammes((prev) => (prev.some((p) => p.id === programme.id) ? prev.map((p) => (p.id === programme.id ? programme : p)) : [...prev, programme])
      .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name)));
  };

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <h2 className="wellness-section-title">Programmes</h2>
          <div className="flex flex-wrap gap-2 self-start">
            <Link to="/fit-for-duty/check-in" className="toolbar-button"><ScanLine size={16} aria-hidden="true" />Check-in</Link>
            {isManager && <button onClick={() => setEditing('new')} className="toolbar-button wellness-primary">Add programme</button>}
          </div>
        </div>

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        {loading ? <LoadingState label="Loading programmes…" /> : !programmes.length ? (
          <div className="mt-4"><EmptyState title="No programmes yet." /></div>
        ) : (
          <div className="data-table-wrap mt-4">
            <div className="data-table-scroll relative">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="px-3 py-2">Programme</th>
                    <th className="px-3 py-2 text-right">Points</th>
                    <th className="px-3 py-2 text-right">Sessions</th>
                    <th className="px-3 py-2 text-right">Average</th>
                    <th className="px-3 py-2">Last held</th>
                    <th className="px-3 py-2"><span className="sr-only">Open</span></th>
                  </tr>
                </thead>
                <tbody>
                  {programmes.map((p) => (
                    <tr key={p.id} className={`cursor-pointer hover:bg-[#f5f8fc] ${p.active ? '' : 'text-gray-400'}`} onClick={() => navigate(`/fit-for-duty/programmes/${p.id}`)}>
                      <td className="px-3 py-2">
                        <Link to={`/fit-for-duty/programmes/${p.id}`} onClick={(e) => e.stopPropagation()} className={`font-semibold hover:text-brand hover:underline ${p.active ? 'text-gray-900' : ''}`}>{p.name}</Link>
                        {!p.active && <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-500">Ended</span>}
                        <div className="text-xs text-gray-500">{[p.category, p.schedule, p.location].filter(Boolean).join(' · ')}</div>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{p.points}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{p.sessions_held}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{averageText(p)}</td>
                      <td className="px-3 py-2 tabular-nums">{formatDate(p.last_held_on)}</td>
                      <td className="px-3 py-2 text-right text-gray-400"><ChevronRight size={18} aria-hidden="true" /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
      {editing && (
        <ProgrammeForm programme={editing === 'new' ? null : editing} categories={categoriesOf(programmes)} onSaved={(p) => { saved(p); setEditing(null); }} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

export function ProgrammeForm({ programme, categories = [], onSaved, onClose }: {
  programme: PublicHealthProgramme | null;
  categories?: string[];
  onSaved: (programme: PublicHealthProgramme) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const [form, setForm] = useState({
    name: programme?.name ?? '',
    category: programme?.category ?? '',
    schedule: programme?.schedule ?? '',
    location: programme?.location ?? '',
    points: String(programme?.points ?? 1),
    checkout: programme?.checkout ?? false,
    active: programme?.active ?? true,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((prev) => ({ ...prev, [key]: value }));

  const save = async () => {
    if (!form.name.trim()) { setError('Give the programme a name.'); return; }
    setSaving(true);
    setError('');
    const payload = {
      name: form.name.trim(),
      category: form.category.trim() || null,
      schedule: form.schedule.trim() || null,
      location: form.location.trim() || null,
      points: Number(form.points),
      checkout: form.checkout,
      ...(programme ? { active: form.active } : {}),
    };
    try {
      const result = programme
        ? await apiClient.patch<PublicHealthProgramme>(`/public-health/programmes/${programme.id}`, payload)
        : await apiClient.post<PublicHealthProgramme>('/public-health/programmes', payload);
      addToast(programme ? 'Programme saved.' : `${result.name} added.`, 'success');
      onSaved(result);
    } catch (err) {
      setError((err as Error)?.message || 'The programme could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={programme ? `Edit ${programme.name}` : 'Add programme'} onClose={onClose} closeDisabled={saving} closeLabel="Close programme form" size="sm">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Field label="Name">
          <input value={form.name} onChange={(e) => set('name', e.target.value)} className={INPUT} autoFocus placeholder="e.g. Walking group" />
        </Field>
        <Field label="Category">
          <input value={form.category} onChange={(e) => set('category', e.target.value)} className={INPUT} list="programme-categories" maxLength={80} placeholder="e.g. Exercise" />
          <datalist id="programme-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
        </Field>
        <Field label="When">
          <input value={form.schedule} onChange={(e) => set('schedule', e.target.value)} className={INPUT} placeholder="e.g. Mon & Thu 5 pm" />
        </Field>
        <Field label="Where">
          <input value={form.location} onChange={(e) => set('location', e.target.value)} className={INPUT} placeholder="e.g. Linkbelt Oval" />
        </Field>
        <Field label="Points per session">
          <select value={form.points} onChange={(e) => set('points', e.target.value)} className={`${INPUT} sm:w-28`}>
            {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </Field>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={form.checkout} onChange={(e) => set('checkout', e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
          Check-out
        </label>
        {programme && (
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={form.active} onChange={(e) => set('active', e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
            Running
          </label>
        )}
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{programme ? 'Save' : 'Add programme'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
