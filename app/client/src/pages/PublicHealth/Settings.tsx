import { useCallback, useEffect, useState } from 'react';
import { Printer } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { HEADER_PRESETS } from '../../lib/constants';
import { LEVELS, healthyRangeText } from '../../features/public-health/format';
import { Field, INPUT, LevelBadge } from './fields';
import { printKpiCatalogue } from './printing';
import type { PublicHealthKpi, PublicHealthSettings, PublicHealthTier, PublicHealthTierCode } from '../../features/public-health/types';

const SOURCE = HEADER_PRESETS['CBA-RON'];
const BETTER: Record<PublicHealthKpi['direction'], string> = { lower: 'Lower is better', higher: 'Higher is better', none: 'Record only' };

export function SettingsPanel() {
  const { addToast } = useToast();
  const [tiers, setTiers] = useState<PublicHealthTier[]>([]);
  const [kpis, setKpis] = useState<PublicHealthKpi[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<PublicHealthKpi | 'new' | null>(null);
  const [deptCode, setDeptCode] = useState('');
  const [savedDept, setSavedDept] = useState('');
  const [savingDept, setSavingDept] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [tierRows, kpiRows, settings] = await Promise.all([
        apiClient.get<PublicHealthTier[]>('/public-health/tiers'),
        apiClient.get<PublicHealthKpi[]>('/public-health/kpis'),
        apiClient.get<PublicHealthSettings>('/public-health/settings'),
      ]);
      setTiers(tierRows || []);
      setKpis(kpiRows || []);
      setDeptCode(settings?.department_code ?? '');
      setSavedDept(settings?.department_code ?? '');
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to load settings.', 'error');
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  useEffect(() => {
    load();
  }, [load]);

  const saveTiers = async () => {
    setSaving(true);
    try {
      for (const t of tiers) {
        if (t.code === 'LV0') continue; // LV0 is always $0
        await apiClient.put(`/public-health/tiers/${t.code}`, { monthly_amount: Number(t.monthly_amount) });
      }
      addToast('Allowances saved. New pay runs use these amounts.', 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to save allowances.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const saveDept = async () => {
    setSavingDept(true);
    try {
      const saved = await apiClient.put<PublicHealthSettings>('/public-health/settings', { department_code: deptCode || null });
      setSavedDept(saved.department_code ?? '');
      addToast('Department code saved.', 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'The department code could not be saved.', 'error');
    } finally {
      setSavingDept(false);
    }
  };

  const setTier = (code: PublicHealthTierCode, value: string) => {
    setTiers((prev) => prev.map((t) => (t.code === code ? { ...t, monthly_amount: Number(value) || 0 } : t)));
  };

  const saved = (kpi: PublicHealthKpi) => {
    setKpis((prev) => (prev.some((k) => k.id === kpi.id) ? prev.map((k) => (k.id === kpi.id ? kpi : k)) : [...prev, kpi])
      .sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label)));
    setEditing(null);
  };

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading settings…" /></div>;

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <h2 className="wellness-section-title">Programme settings</h2>
      </section>

      <section className="app-panel p-6">
        <h2 className="text-lg font-semibold text-gray-900">Allowance per level</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {LEVELS.map((code) => {
            const tier = tiers.find((t) => t.code === code);
            const locked = code === 'LV0';
            return (
              <div key={code} className="rounded-xl border border-gray-200 bg-gray-50/50 p-4">
                <div className="flex items-center justify-between">
                  <LevelBadge level={code} />
                  {tier?.description && <span className="text-xs text-gray-500">{tier.description}</span>}
                </div>
                <label className="mt-3 block text-xs font-medium text-gray-600">
                  Per fortnight
                  <div className="mt-1 flex items-center gap-2">
                    <span className="text-gray-500">$</span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      disabled={locked}
                      value={locked ? 0 : tier?.monthly_amount ?? 0}
                      onChange={(e) => setTier(code, e.target.value)}
                      className={`${INPUT} tabular-nums disabled:bg-gray-100 disabled:text-gray-400`}
                    />
                  </div>
                </label>
              </div>
            );
          })}
        </div>
        <div className="mt-4 flex justify-end">
          <button onClick={saveTiers} disabled={saving} className="toolbar-button wellness-primary">{saving ? 'Saving…' : 'Save allowances'}</button>
        </div>
      </section>

      <section className="app-panel p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Health measures</h2>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2 self-start">
            <button onClick={() => printKpiCatalogue(kpis)} className="toolbar-button"><Printer size={16} aria-hidden="true" />Print for specialist</button>
            <button onClick={() => setEditing('new')} className="toolbar-button wellness-primary">Add measure</button>
          </div>
        </div>
        <div className="data-table-wrap mt-4">
          <div className="data-table-scroll relative">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="px-3 py-2">Measure</th>
                  <th className="px-3 py-2">Unit</th>
                  <th className="px-3 py-2">Better</th>
                  <th className="px-3 py-2">Healthy range</th>
                  <th className="px-3 py-2">Accepted entries</th>
                  <th className="px-3 py-2">In use</th>
                  <th className="px-3 py-2"><span className="sr-only">Edit</span></th>
                </tr>
              </thead>
              <tbody>
                {kpis.map((kpi) => (
                  <tr key={kpi.id} className={kpi.active ? '' : 'text-gray-400'}>
                    <td className="px-3 py-2">
                      <span className={`font-medium ${kpi.active ? 'text-gray-900' : ''}`}>{kpi.label}</span>
                      {kpi.calculation && <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-semibold text-gray-600">Calculated</span>}
                      {kpi.description && <div className="max-w-sm whitespace-normal text-xs text-gray-500">{kpi.description}</div>}
                    </td>
                    <td className="px-3 py-2">{kpi.unit || '—'}</td>
                    <td className="px-3 py-2 text-sm">{BETTER[kpi.direction]}</td>
                    <td className="px-3 py-2 tabular-nums">{healthyRangeText(kpi) || '—'}</td>
                    <td className="px-3 py-2 tabular-nums">{kpi.min_value !== null || kpi.max_value !== null ? `${kpi.min_value ?? '…'} to ${kpi.max_value ?? '…'}` : '—'}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${kpi.active ? 'bg-emerald-50 text-emerald-700' : 'bg-gray-100 text-gray-500'}`}>{kpi.active ? 'In use' : 'Retired'}</span>
                    </td>
                    <td className="px-3 py-2 text-right"><button onClick={() => setEditing(kpi)} className="wellness-row-action">Edit</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="app-panel p-6">
        <h2 className="text-lg font-semibold text-gray-900">Payment details</h2>
        <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className={`rounded-lg border p-3 ${savedDept ? 'border-gray-200 bg-gray-50/50' : 'border-amber-300 bg-amber-50/60'}`}>
            <dt><label htmlFor="ffd-department-code" className="text-xs uppercase tracking-wide text-gray-500">Department code</label></dt>
            <dd className="mt-1 flex items-center gap-2">
              <input
                id="ffd-department-code"
                value={deptCode}
                onChange={(e) => setDeptCode(e.target.value.replace(/\D/g, '').slice(0, 2))}
                inputMode="numeric"
                maxLength={2}
                placeholder="00"
                className="wellness-input w-16 text-center font-mono"
              />
              <button onClick={saveDept} disabled={savingDept || deptCode === savedDept || deptCode.length === 1} className="toolbar-button">
                {savingDept ? 'Saving…' : 'Save'}
              </button>
            </dd>
          </div>
          <div className="rounded-lg border border-gray-200 bg-gray-50/50 p-3">
            <dt className="text-xs uppercase tracking-wide text-gray-500">Source BSB</dt>
            <dd className="mt-1 font-mono text-sm font-medium text-gray-900">{SOURCE.trace_bsb}</dd>
          </div>
          <div className="rounded-lg border border-gray-200 bg-gray-50/50 p-3">
            <dt className="text-xs uppercase tracking-wide text-gray-500">Source account</dt>
            <dd className="mt-1 font-mono text-sm font-medium text-gray-900">{SOURCE.trace_acct}</dd>
          </div>
          <div className="rounded-lg border border-gray-200 bg-gray-50/50 p-3">
            <dt className="text-xs uppercase tracking-wide text-gray-500">Description</dt>
            <dd className="mt-1 text-sm font-medium text-gray-900">ALLOW-HEALTH</dd>
          </div>
        </dl>
      </section>

      {editing && <KpiForm kpi={editing === 'new' ? null : editing} onSaved={saved} onClose={() => setEditing(null)} />}
    </div>
  );
}

function KpiForm({ kpi, onSaved, onClose }: { kpi: PublicHealthKpi | null; onSaved: (kpi: PublicHealthKpi) => void; onClose: () => void }) {
  const { addToast } = useToast();
  const num = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v));
  const [form, setForm] = useState({
    label: kpi?.label ?? '',
    code: kpi?.code ?? '',
    unit: kpi?.unit ?? '',
    decimals: String(kpi?.decimals ?? 1),
    direction: kpi?.direction ?? 'lower',
    healthy_min: num(kpi?.healthy_min),
    healthy_max: num(kpi?.healthy_max),
    min_value: num(kpi?.min_value),
    max_value: num(kpi?.max_value),
    description: kpi?.description ?? '',
    active: kpi?.active ?? true,
    sort_order: String(kpi?.sort_order ?? 200),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((prev) => ({ ...prev, [key]: value }));
  const suggestCode = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'm_$1').slice(0, 40);
  const toNumber = (v: string) => (v.trim() === '' ? null : Number(v));

  const save = async () => {
    if (!form.label.trim()) { setError('Give the measure a name.'); return; }
    setSaving(true);
    setError('');
    const payload = {
      label: form.label.trim(),
      unit: form.unit.trim() || null,
      decimals: Number(form.decimals),
      direction: form.direction,
      healthy_min: toNumber(form.healthy_min),
      healthy_max: toNumber(form.healthy_max),
      min_value: toNumber(form.min_value),
      max_value: toNumber(form.max_value),
      description: form.description.trim() || null,
      active: form.active,
      sort_order: Number(form.sort_order) || 0,
    };
    try {
      const result = kpi
        ? await apiClient.put<PublicHealthKpi>(`/public-health/kpis/${kpi.id}`, payload)
        : await apiClient.post<PublicHealthKpi>('/public-health/kpis', { ...payload, code: form.code || suggestCode(form.label) });
      addToast(kpi ? 'Measure saved.' : 'Measure added. It now appears on new check-ins.', 'success');
      onSaved(result);
    } catch (err) {
      setError((err as Error)?.message || 'The measure could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={kpi ? `Edit ${kpi.label}` : 'Add a health measure'} onClose={onClose} closeDisabled={saving} closeLabel="Close measure form" size="lg">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Name" className="sm:col-span-2">
            <input value={form.label} onChange={(e) => set('label', e.target.value)} className={INPUT} autoFocus placeholder="e.g. Waist circumference" />
          </Field>
          <Field label="Unit">
            <input value={form.unit} onChange={(e) => set('unit', e.target.value)} className={INPUT} placeholder="e.g. cm" />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Better when">
            <select value={form.direction} onChange={(e) => set('direction', e.target.value as PublicHealthKpi['direction'])} className={INPUT}>
              <option value="lower">Lower</option>
              <option value="higher">Higher</option>
              <option value="none">Record only</option>
            </select>
          </Field>
          <Field label="Decimal places">
            <select value={form.decimals} onChange={(e) => set('decimals', e.target.value)} className={INPUT}>
              {[0, 1, 2, 3].map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </Field>
          <Field label="Order">
            <input type="number" value={form.sort_order} onChange={(e) => set('sort_order', e.target.value)} className={INPUT} />
          </Field>
        </div>
        <fieldset className="rounded-xl border border-gray-200 p-3">
          <legend className="px-1 text-sm font-medium text-gray-700">Healthy range</legend>
          <div className="grid grid-cols-2 gap-3">
            <Field label="From"><input type="number" step="any" value={form.healthy_min} onChange={(e) => set('healthy_min', e.target.value)} className={INPUT} /></Field>
            <Field label="To"><input type="number" step="any" value={form.healthy_max} onChange={(e) => set('healthy_max', e.target.value)} className={INPUT} /></Field>
          </div>
        </fieldset>
        {!kpi?.calculation && (
          <fieldset className="rounded-xl border border-gray-200 p-3">
            <legend className="px-1 text-sm font-medium text-gray-700">Accepted entries</legend>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Lowest"><input type="number" step="any" value={form.min_value} onChange={(e) => set('min_value', e.target.value)} className={INPUT} /></Field>
              <Field label="Highest"><input type="number" step="any" value={form.max_value} onChange={(e) => set('max_value', e.target.value)} className={INPUT} /></Field>
            </div>
          </fieldset>
        )}
        <Field label="How to measure">
          <textarea value={form.description} onChange={(e) => set('description', e.target.value)} rows={2} className={INPUT} />
        </Field>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={form.active} onChange={(e) => set('active', e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
          In use
        </label>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{kpi ? 'Save measure' : 'Add measure'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
