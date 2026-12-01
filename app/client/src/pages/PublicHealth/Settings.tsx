import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { LoadingState } from '../../components/Ui';
import { HEADER_PRESETS } from '../../lib/constants';
import { LEVELS, portalLink } from '../../features/public-health/format';
import { INPUT, LevelBadge } from './fields';
import type { PublicHealthScreeningItem, PublicHealthSettings, PublicHealthTier, PublicHealthTierCode } from '../../features/public-health/types';

const SOURCE = HEADER_PRESETS['CBA-RON'];

export function SettingsPanel() {
  const { addToast } = useToast();
  const { hash } = useLocation();
  const [tiers, setTiers] = useState<PublicHealthTier[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rule, setRule] = useState({ phase_weeks: '12', attendance_percent: '100' });
  const [savedRule, setSavedRule] = useState(rule);
  const [savingRule, setSavingRule] = useState(false);
  const [deptCode, setDeptCode] = useState('');
  const [savedDept, setSavedDept] = useState('');
  const [savingDept, setSavingDept] = useState(false);
  const [reference, setReference] = useState('');
  const [savedReference, setSavedReference] = useState('');
  const [savingReference, setSavingReference] = useState(false);
  const [screeningItems, setScreeningItems] = useState<PublicHealthScreeningItem[]>([]);
  const [expected, setExpected] = useState('');
  const [savedExpected, setSavedExpected] = useState('');
  const [savingExpected, setSavingExpected] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [tierRows, settings, items] = await Promise.all([
        apiClient.get<PublicHealthTier[]>('/public-health/tiers'),
        apiClient.get<PublicHealthSettings>('/public-health/settings'),
        apiClient.get<PublicHealthScreeningItem[]>('/public-health/screening-items'),
      ]);
      setTiers(tierRows || []);
      setScreeningItems(items || []);
      setDeptCode(settings?.department_code ?? '');
      setSavedDept(settings?.department_code ?? '');
      setReference(settings?.funding_account_reference ?? '');
      setSavedReference(settings?.funding_account_reference ?? '');
      setExpected(String(settings.participant_target));
      setSavedExpected(String(settings.participant_target));
      const current = { phase_weeks: String(settings.phase_weeks), attendance_percent: String(settings.attendance_percent) };
      setRule(current);
      setSavedRule(current);
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to load settings.', 'error');
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!loading && hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash, loading]);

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

  const saveReference = async () => {
    setSavingReference(true);
    try {
      const saved = await apiClient.put<PublicHealthSettings>('/public-health/settings', {
        funding_account_reference: reference.trim() || null,
      });
      setReference(saved.funding_account_reference ?? '');
      setSavedReference(saved.funding_account_reference ?? '');
      addToast('Funding account reference saved.', 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'The funding account reference could not be saved.', 'error');
    } finally {
      setSavingReference(false);
    }
  };

  const saveRule = async () => {
    setSavingRule(true);
    try {
      const saved = await apiClient.put<PublicHealthSettings>('/public-health/settings', {
        phase_weeks: Number(rule.phase_weeks), attendance_percent: Number(rule.attendance_percent),
      });
      const current = { phase_weeks: String(saved.phase_weeks), attendance_percent: String(saved.attendance_percent) };
      setRule(current);
      setSavedRule(current);
      addToast('Saved.', 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'The rule could not be saved.', 'error');
    } finally {
      setSavingRule(false);
    }
  };
  const saveExpected = async () => {
    setSavingExpected(true);
    try {
      const saved = await apiClient.put<PublicHealthSettings>('/public-health/settings', { participant_target: Number(expected) });
      setExpected(String(saved.participant_target));
      setSavedExpected(String(saved.participant_target));
      addToast('Saved.', 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'The number could not be saved.', 'error');
    } finally {
      setSavingExpected(false);
    }
  };

  const ruleChanged = rule.phase_weeks !== savedRule.phase_weeks || rule.attendance_percent !== savedRule.attendance_percent;

  const setTier = (code: PublicHealthTierCode, value: string) => {
    setTiers((prev) => prev.map((t) => (t.code === code ? { ...t, monthly_amount: Number(value) || 0 } : t)));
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
        <h2 className="text-lg font-semibold text-gray-900">Moving up a level</h2>
        <div className="mt-4 flex flex-wrap items-end gap-4">
          <label className="block text-xs font-medium text-gray-600">
            Phase length
            <div className="mt-1 flex items-center gap-2">
              <input type="number" min={1} max={104} value={rule.phase_weeks} onChange={(e) => setRule((r) => ({ ...r, phase_weeks: e.target.value }))} className={`${INPUT} w-24 tabular-nums`} />
              <span className="text-sm text-gray-600">weeks</span>
            </div>
          </label>
          <label className="block text-xs font-medium text-gray-600">
            Sessions to attend
            <div className="mt-1 flex items-center gap-2">
              <input type="number" min={1} max={100} value={rule.attendance_percent} onChange={(e) => setRule((r) => ({ ...r, attendance_percent: e.target.value }))} className={`${INPUT} w-24 tabular-nums`} />
              <span className="text-sm text-gray-600">%</span>
            </div>
          </label>
          <button onClick={saveRule} disabled={savingRule || !ruleChanged} className="toolbar-button wellness-primary">{savingRule ? 'Saving…' : 'Save'}</button>
        </div>
        <p className="mt-3 text-sm text-gray-600">
          Ready for the next level after a {rule.phase_weeks || '…'}-week phase with {rule.attendance_percent === '100' ? 'every session attended' : `${rule.attendance_percent || '…'}% of session points earned`}.
        </p>
      </section>

      <section className="app-panel p-6">
        <h2 className="text-lg font-semibold text-gray-900">Expected participants</h2>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input type="number" min={1} max={100000} aria-label="Expected participants" value={expected}
            onChange={(e) => setExpected(e.target.value)} className={`${INPUT} w-28 tabular-nums`} />
          <button onClick={saveExpected} disabled={savingExpected || expected === savedExpected || !(Number(expected) >= 1)} className="toolbar-button wellness-primary">
            {savingExpected ? 'Saving…' : 'Save'}
          </button>
        </div>
      </section>

      <ScreeningChecklist items={screeningItems} onChange={setScreeningItems} />

      <section className="app-panel p-6">
        <h2 className="text-lg font-semibold text-gray-900">Participant portal</h2>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <code className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-900">{portalLink()}</code>
          <button onClick={() => navigator.clipboard?.writeText(portalLink()).then(() => addToast('Portal link copied.', 'success'))} className="toolbar-button">Copy</button>
        </div>
      </section>

      <section id="payment-details" className="app-panel scroll-mt-4 p-6">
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
        </dl>
        <div className="mt-4 border-t border-gray-200 pt-4">
          <label htmlFor="ffd-funding-reference" className="text-sm font-semibold text-gray-900">Funding account reference</label>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <input id="ffd-funding-reference" value={reference} onChange={(e) => setReference(e.target.value)}
              maxLength={18} placeholder="FIT4DUTY-HEALTH" aria-describedby="ffd-reference-help"
              className="wellness-input w-full max-w-xs font-mono" />
            <button onClick={saveReference} disabled={savingReference || reference.trim() === savedReference} className="toolbar-button">
              {savingReference ? 'Saving…' : 'Save reference'}
            </button>
          </div>
          <p id="ffd-reference-help" className="mt-2 text-sm text-gray-600">
            Up to 18 characters on the main bank account debit. A blank field uses the date-based ALLOW-HEALTH reference.
          </p>
        </div>
      </section>

    </div>
  );
}

/**
 * The screening items each participant is checked against. Officers add,
 * rename and remove them; a removed item keeps the checks already recorded.
 */
function ScreeningChecklist({ items, onChange }: { items: PublicHealthScreeningItem[]; onChange: (items: PublicHealthScreeningItem[]) => void }) {
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);

  const add = async () => {
    setAdding(true);
    try {
      const item = await apiClient.post<PublicHealthScreeningItem>('/public-health/screening-items', { name: name.trim() });
      onChange([...items, item]);
      setName('');
    } catch (err) {
      addToast((err as Error)?.message || 'The item could not be added.', 'error');
    } finally {
      setAdding(false);
    }
  };
  const rename = async (item: PublicHealthScreeningItem, next: string) => {
    try {
      const saved = await apiClient.patch<PublicHealthScreeningItem>(`/public-health/screening-items/${item.id}`, { name: next.trim() });
      onChange(items.map((i) => (i.id === item.id ? saved : i)));
      addToast('Renamed.', 'success');
      return true;
    } catch (err) {
      addToast((err as Error)?.message || 'The item could not be renamed.', 'error');
      return false;
    }
  };
  const remove = async (item: PublicHealthScreeningItem) => {
    if (!(await confirm({ title: 'Remove item?', message: `${item.name} comes off every participant's checklist. Checks already recorded are kept.`, confirmLabel: 'Remove', tone: 'danger' }))) return;
    try {
      await apiClient.delete(`/public-health/screening-items/${item.id}`);
      onChange(items.filter((i) => i.id !== item.id));
    } catch (err) {
      addToast((err as Error)?.message || 'The item could not be removed.', 'error');
    }
  };

  return (
    <section id="screening" className="app-panel scroll-mt-4 p-6">
      <h2 className="text-lg font-semibold text-gray-900">Screening checklist</h2>
      {items.length > 0 && (
        <ul className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
          {items.map((item) => <ScreeningItemRow key={item.id} item={item} onRename={rename} onRemove={remove} />)}
        </ul>
      )}
      <form className="mt-4 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <input aria-label="New screening item" value={name} onChange={(e) => setName(e.target.value)} maxLength={80}
          placeholder="e.g. Blood pressure" className="wellness-input w-full max-w-xs" />
        <button type="submit" disabled={adding || !name.trim()} className="toolbar-button wellness-primary">{adding ? 'Adding…' : 'Add item'}</button>
      </form>
    </section>
  );
}

function ScreeningItemRow({ item, onRename, onRemove }: {
  item: PublicHealthScreeningItem;
  onRename: (item: PublicHealthScreeningItem, name: string) => Promise<boolean>;
  onRemove: (item: PublicHealthScreeningItem) => void;
}) {
  const [name, setName] = useState(item.name);
  const [saving, setSaving] = useState(false);
  const changed = name.trim() !== item.name && name.trim() !== '';
  return (
    <li className="flex flex-wrap items-center gap-2 px-4 py-2.5">
      <input aria-label={`Name of ${item.name}`} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} className="wellness-input min-w-0 flex-1" />
      {changed && (
        <button disabled={saving} className="wellness-row-action" onClick={async () => {
          setSaving(true);
          if (!(await onRename(item, name))) setName(item.name);
          setSaving(false);
        }}>Save</button>
      )}
      <button onClick={() => onRemove(item)} className="text-xs font-semibold text-rose-700 hover:underline">Remove</button>
    </li>
  );
}
