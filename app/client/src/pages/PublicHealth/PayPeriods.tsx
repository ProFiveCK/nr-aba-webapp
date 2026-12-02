import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiClient } from '../../lib/api';
import { useAuth } from '../../contexts/useAuth';
import { useFitForDutyAccess } from '../../features/public-health/format';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { buildAbaFile } from '../../lib/generator-utils';
import { formatBatchCode, toBase64 } from '../../lib/utils';
import { HEADER_PRESETS } from '../../lib/constants';
import { printReport } from '../../lib/print';
import type { HeaderData } from '../Generator/types';
import type { PublicHealthPayPeriod, PublicHealthPeriodEntry, PublicHealthSettings } from '../../features/public-health/types';

function toDDMMYY(dateStr: string): string {
  const [y, m, d] = dateStr.split('-');
  return `${d}${m}${y.slice(2)}`;
}

function esc(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const LEVELS = ['LV0', 'LV1', 'LV2', 'LV3'];

/** Pay runs. Officers prepare them; view-only managers see them, without bank details. */
export function PayPeriods() {
  const { user } = useAuth();
  const { isManager } = useFitForDutyAccess();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [periods, setPeriods] = useState<PublicHealthPayPeriod[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<PublicHealthPayPeriod | null>(null);
  const [entries, setEntries] = useState<PublicHealthPeriodEntry[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [checkedDraftIds, setCheckedDraftIds] = useState<string[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [paidDate, setPaidDate] = useState('');

  const loadPeriods = async () => {
    setLoading(true);
    setError('');
    try {
      const rows = await apiClient.get<PublicHealthPayPeriod[]>('/public-health/pay-periods');
      setPeriods(rows || []);
    } catch (err) {
      setError((err as Error)?.message || 'Failed to load pay periods.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPeriods();
  }, []);

  const openPeriod = async (period: PublicHealthPayPeriod) => {
    setSelected(period);
    setDetailLoading(true);
    setDirty(false);
    try {
      const detail = await apiClient.get<PublicHealthPayPeriod & { entries: PublicHealthPeriodEntry[] }>(`/public-health/pay-periods/${period.id}`);
      setSelected((current) => current?.id === period.id ? detail : current);
      setEntries(detail.entries || []);
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to load pay period.', 'error');
    } finally {
      setDetailLoading(false);
    }
  };

  const toggleActive = (id: string) => {
    setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, active: !e.active } : e)));
    setDirty(true);
  };

  const saveEntries = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      const payload = entries.map((e) => ({ participant_id: e.participant_id, active: e.active }));
      await apiClient.put(`/public-health/pay-periods/${selected.id}/entries`, { entries: payload });
      setDirty(false);
      addToast('Pay period updated.', 'success');
      await loadPeriods();
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to save pay period.', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Re-reads current levels, amounts and participants into a draft. Unsaved
  // ticks are saved first so the refresh keeps them.
  const refreshAmounts = async () => {
    if (!selected) return;
    setRefreshing(true);
    try {
      if (dirty) {
        await apiClient.put(`/public-health/pay-periods/${selected.id}/entries`, {
          entries: entries.map((e) => ({ participant_id: e.participant_id, active: e.active })),
        });
      }
      const result = await apiClient.post<{ paid: number; total: number }>(`/public-health/pay-periods/${selected.id}/refresh`);
      addToast(`Updated: ${result.paid} paid, $${result.total.toFixed(2)} total.`, 'success');
      await openPeriod(selected);
      await loadPeriods();
    } catch (err) {
      addToast((err as Error)?.message || 'The pay run could not be updated.', 'error');
    } finally {
      setRefreshing(false);
    }
  };

  // Back to draft after Treasury rejected its ABA; the server refuses otherwise.
  const reopen = async () => {
    if (!selected) return;
    setReopening(true);
    try {
      const updated = await apiClient.patch<PublicHealthPayPeriod>(`/public-health/pay-periods/${selected.id}/status`, { status: 'draft' });
      setSelected(updated);
      addToast('Pay run reopened.', 'success');
      await loadPeriods();
    } catch (err) {
      addToast((err as Error)?.message || 'The pay run could not be reopened.', 'error');
    } finally {
      setReopening(false);
    }
  };

  const generateAba = async () => {
    if (!selected) return;
    const active = entries.filter((e) => e.active && Number(e.amount) > 0);
    if (!active.length) {
      addToast('No active participants to include in the payment.', 'error');
      return;
    }
    const unpayable = active.filter((e) => e.bank_ready === false);
    if (unpayable.length) {
      addToast(`Bank details are incomplete for ${unpayable.map((e) => e.full_name).join(', ')}. Fix them on the Participants page, or untick them, then generate the ABA.`, 'error');
      return;
    }
    setGenerating(true);
    try {
      const { funding_account_reference } = await apiClient.get<PublicHealthSettings>('/public-health/settings');
      const preset = HEADER_PRESETS['CBA-RON'];
      const header: HeaderData = {
        fi: preset.fi,
        reel: preset.reel,
        user: preset.user,
        apca: preset.apca,
        desc: 'ALLOW-HEALTH',
        proc: toDDMMYY(selected.paid_date),
        trace_bsb: preset.trace_bsb,
        trace_acct: preset.trace_acct,
        remitter: preset.remitter,
        balance_required: true,
        balance_txn_code: preset.balance_txn_code || '13',
        balance_bsb: preset.balance_bsb,
        balance_acct: preset.balance_acct,
        balance_title: preset.balance_title,
        balance_lodgement_ref: funding_account_reference ?? undefined,
      };
      const transactions = active.map((e) => ({
        bsb: e.bank_bsb || '',
        account: e.bank_account || '',
        amount: Number(e.amount),
        accountTitle: e.full_name,
        lodgementRef: e.full_name.slice(0, 18),
        txnCode: '53',
      }));
      const abaText = buildAbaFile(header, transactions);
      await apiClient.post('/batches', {
        aba_content: toBase64(abaText),
        pd_number: `PH-${selected.paid_date}`,
        workflow_type: 'public_health',
        metadata: {
          prepared_by: user?.display_name || user?.email,
          period_id: selected.id,
          paid_date: selected.paid_date,
          participant_count: active.length,
          funding_account_reference,
        },
      });
      await apiClient.patch(`/public-health/pay-periods/${selected.id}/status`, { status: 'submitted' });
      addToast('ABA generated and submitted for review.', 'success');
      await loadPeriods();
      setSelected(null);
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to generate ABA.', 'error');
    } finally {
      setGenerating(false);
    }
  };

  const createPeriod = async () => {
    if (!paidDate) {
      addToast('Paid date is required.', 'error');
      return;
    }
    setSaving(true);
    try {
      await apiClient.post('/public-health/pay-periods', { paid_date: paidDate });
      addToast('Pay period created.', 'success');
      setCreateOpen(false);
      setPaidDate('');
      await loadPeriods();
    } catch (err) {
      addToast((err as Error)?.message || 'Failed to create pay period.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const deletable = isManager ? periods.filter((period) => period.can_delete === true) : [];
  const checkedDrafts = deletable.filter((period) => checkedDraftIds.includes(period.id));
  const allDraftsChecked = deletable.length > 0 && checkedDrafts.length === deletable.length;

  const checkDraft = (id: string, checked: boolean) => {
    setCheckedDraftIds((current) => checked ? [...current, id] : current.filter((value) => value !== id));
  };

  const deleteDrafts = async (drafts: PublicHealthPayPeriod[]) => {
    if (!drafts.length || drafts.length > 300) return;
    const single = drafts.length === 1;
    const confirmed = await confirm({
      title: single ? 'Delete draft pay run?' : `Delete ${drafts.length} draft pay runs?`,
      message: single
        ? `Permanently delete the draft for ${drafts[0].paid_date} and its allowance schedule?`
        : 'Permanently delete the selected drafts and their allowance schedules?',
      confirmLabel: single ? 'Delete draft' : 'Delete drafts',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      const { deleted } = await apiClient.post<{ deleted: number }>('/public-health/pay-periods/bulk-delete', {
        period_ids: drafts.map((draft) => draft.id),
      });
      setSelected(null);
      setCheckedDraftIds([]);
      addToast(deleted === 1 ? 'Draft pay run deleted.' : `${deleted} draft pay runs deleted.`, 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'The draft pay runs could not be deleted.', 'error');
    } finally {
      await loadPeriods();
      setDeleting(false);
    }
  };

  if (selected) {
    const activeEntries = entries.filter((e) => e.active && Number(e.amount) > 0);
    const activeCount = activeEntries.length;
    const unpayable = activeEntries.filter((e) => e.bank_ready === false);
    const unpriced = LEVELS.filter((lvl) => lvl !== 'LV0' && entries.some((e) => e.active && e.level === lvl && Number(e.amount) <= 0));
    const away = entries.filter((e) => e.no_attendance && e.level !== 'LV0');
    const isDraft = selected.status === 'draft';
    const status = runStatus(selected);
    const total = activeEntries.reduce((sum, e) => sum + Number(e.amount), 0);

    const byLevel: Record<string, { count: number; amount: number }> = {};
    for (const lvl of LEVELS) byLevel[lvl] = { count: 0, amount: 0 };
    const byVillage: Record<string, { count: number; amount: number }> = {};
    for (const e of activeEntries) {
      byLevel[e.level] = byLevel[e.level] || { count: 0, amount: 0 };
      byLevel[e.level].count += 1;
      byLevel[e.level].amount += Number(e.amount);
      const v = (e.village || '').trim() || 'Unassigned';
      byVillage[v] = byVillage[v] || { count: 0, amount: 0 };
      byVillage[v].count += 1;
      byVillage[v].amount += Number(e.amount);
    }
    const villageRows = Object.entries(byVillage).sort((a, b) => b[1].amount - a[1].amount);

    const handlePrintSummary = () => {
      const levelRows = LEVELS.map((lvl) => `<tr><td>${lvl}</td><td class="right">${byLevel[lvl].count}</td><td class="right">$${byLevel[lvl].amount.toFixed(2)}</td></tr>`).join('');
      const villageRowsHtml = villageRows.map(([v, d]) => `<tr><td>${esc(v)}</td><td class="right">${d.count}</td><td class="right">$${d.amount.toFixed(2)}</td></tr>`).join('');
      const body = `<h1>Pay Run Summary — ${selected.paid_date}</h1><div class="meta">${activeCount} participants · $${total.toFixed(2)} total</div><div class="totals"><h2>By Level</h2><table><thead><tr><th>Level</th><th class="right">Count</th><th class="right">Amount</th></tr></thead><tbody>${levelRows}</tbody></table><h2>By Village</h2><table><thead><tr><th>Village</th><th class="right">Count</th><th class="right">Amount</th></tr></thead><tbody>${villageRowsHtml}</tbody></table></div>`;
      printReport('Pay Run Summary', body);
    };

    return (
      <div className="space-y-6">
        <section className="app-panel p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="wellness-section-title">Pay run · {selected.paid_date}</h2>
              <p className="wellness-section-subtitle">
                {activeCount} active · ${total.toFixed(2)} total · <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${status.className}`}>{status.label}</span>
                {!isDraft && selected.batch_code && <> · {formatBatchCode(selected.batch_code)}</>}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button onClick={() => setSelected(null)} disabled={deleting} className="toolbar-button">Back</button>
              {isManager && selected.can_delete && (
                <button onClick={() => void deleteDrafts([selected])} className="toolbar-button text-rose-700"
                  disabled={deleting || detailLoading || generating || refreshing || saving}>Delete draft</button>
              )}
              {isManager && <button onClick={saveEntries} disabled={!isDraft || !dirty || saving || deleting} className="toolbar-button">Save changes</button>}
              {isManager && isDraft && <button onClick={refreshAmounts} disabled={refreshing || deleting} className="toolbar-button">{refreshing ? 'Updating…' : 'Update amounts'}</button>}
              <button onClick={handlePrintSummary} className="toolbar-button">Print Summary</button>
              {isManager && (
                <button onClick={generateAba} disabled={!isDraft || generating || deleting} className="toolbar-button wellness-primary">
                  {generating ? 'Generating…' : 'Generate ABA'}
                </button>
              )}
            </div>
          </div>
        </section>

        {!isDraft && selected.review_stage === 'rejected' && (
          <div role="alert" className="flex flex-col gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900 sm:flex-row sm:items-center sm:justify-between">
            <p><span className="font-semibold">ABA rejected</span>{selected.review_comments ? `: ${selected.review_comments}` : ''}</p>
            {isManager && <button onClick={reopen} disabled={reopening} className="toolbar-button shrink-0">{reopening ? 'Reopening…' : 'Reopen'}</button>}
          </div>
        )}
        {isManager && isDraft && unpriced.length > 0 && (
          <div role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <span className="font-semibold">No allowance set for {unpriced.join(', ')}.</span> Set it in <Link to="/fit-for-duty/settings" className="font-semibold underline">Settings</Link>, then update amounts.
          </div>
        )}
        {isDraft && away.length > 0 && (
          <div role="status" className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <span className="font-semibold">No attendance in the 14 days before the pay date:</span> {away.map((e) => `${e.full_name}${e.active ? ' (ticked)' : ''}`).join(', ')}
          </div>
        )}
        {unpayable.length > 0 && (
          <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
            <span className="font-semibold">Bank details incomplete:</span> {unpayable.map((e) => e.full_name).join(', ')}
          </div>
        )}

        <section className="app-panel p-6">
          <h2 className="text-lg font-semibold text-gray-900">Summary</h2>
          <div className="mt-4 grid gap-6 lg:grid-cols-2">
            <div>
              <h3 className="text-sm font-semibold text-gray-700">By Level</h3>
              <div className="mt-2 overflow-hidden rounded-lg border border-gray-200">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50 text-xs uppercase text-gray-500">
                    <tr><th className="px-3 py-2 text-left">Level</th><th className="px-3 py-2 text-right">Count</th><th className="px-3 py-2 text-right">Amount</th></tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {LEVELS.map((lvl) => (
                      <tr key={lvl} className={byLevel[lvl].count === 0 ? 'text-gray-400' : ''}>
                        <td className="px-3 py-2 font-medium">{lvl}</td>
                        <td className="px-3 py-2 text-right">{byLevel[lvl].count}</td>
                        <td className="px-3 py-2 text-right">${byLevel[lvl].amount.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div>
              <h3 className="text-sm font-semibold text-gray-700">By Village</h3>
              <div className="mt-2 max-h-64 overflow-auto rounded-lg border border-gray-200">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50 text-xs uppercase text-gray-500 sticky top-0">
                    <tr><th className="px-3 py-2 text-left">Village</th><th className="px-3 py-2 text-right">Count</th><th className="px-3 py-2 text-right">Amount</th></tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {villageRows.length === 0 ? (
                      <tr><td colSpan={3} className="px-3 py-2 text-center text-gray-400">No active participants</td></tr>
                    ) : villageRows.map(([v, d]) => (
                      <tr key={v}>
                        <td className="px-3 py-2">{v}</td>
                        <td className="px-3 py-2 text-right">{d.count}</td>
                        <td className="px-3 py-2 text-right">${d.amount.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>

        <section className="app-panel p-6">
          <h2 className="text-lg font-semibold text-gray-900">Allowance Schedule</h2>
          {isManager && <p className="text-sm text-gray-500">Tick a participant to include them this pay run. Level is set on the Participants page.</p>}
          {detailLoading ? (
            <LoadingState label="Loading schedule…" />
          ) : (
            <div className="data-table-wrap mt-4">
              <div className="data-table-scroll max-h-[560px]">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th className="px-3 py-2">Include</th>
                      <th className="px-3 py-2">Participant</th>
                      <th className="px-3 py-2">Village</th>
                      {isManager && <th className="px-3 py-2">Account</th>}
                      <th className="px-3 py-2">Level</th>
                      <th className="px-3 py-2 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((e) => {
                      const isLv0 = e.level === 'LV0';
                      return (
                        <tr key={e.id} className={e.active ? '' : 'opacity-50'}>
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={e.active}
                              onChange={() => toggleActive(e.id)}
                              disabled={!isManager || !isDraft || isLv0 || deleting}
                              title={isLv0 ? 'LV0 participants cannot be paid' : undefined}
                              className="h-4 w-4 rounded border-gray-300 text-teal-600 focus:ring-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <span className="font-medium text-gray-900">{e.full_name}</span>
                            <span className="ml-1.5 font-mono text-xs text-gray-500">{e.participant_code}</span>
                            {e.no_attendance && <div className="text-xs font-semibold text-amber-700">No attendance (0 of {e.sessions_held})</div>}
                          </td>
                          <td className="px-3 py-2 text-gray-700">{e.village || '—'}</td>
                          {isManager && (
                            <td className="px-3 py-2 font-mono">
                              {e.bank_bsb} {e.bank_account}
                              {e.bank_ready === false && <div className="font-sans text-xs font-semibold text-rose-700">Bank details incomplete</div>}
                            </td>
                          )}
                          <td className="px-3 py-2">
                            <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${levelClass(e.level)}`}>{e.level}</span>
                            {isLv0 && <span className="ml-1 text-xs text-gray-400">No payment</span>}
                          </td>
                          <td className="px-3 py-2 text-right font-medium">{isLv0 ? '—' : `$${Number(e.amount).toFixed(2)}`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
              <h2 className="wellness-section-title">Pay runs</h2>
              <p className="wellness-section-subtitle">Prepare a dated allowance schedule and send its ABA file for review.</p>
            </div>
          {isManager && <button onClick={() => setCreateOpen(true)} className="toolbar-button wellness-primary self-start">New pay run</button>}
        </div>
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        {!loading && !error && (
          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="wellness-stat"><div className="wellness-stat-label">Total runs</div><div className="wellness-stat-value text-brand">{periods.length}</div></div>
            <div className="wellness-stat"><div className="wellness-stat-label">Draft</div><div className="wellness-stat-value text-gray-700">{periods.filter((p) => p.status === 'draft').length}</div></div>
            <div className="wellness-stat"><div className="wellness-stat-label">Awaiting review</div><div className="wellness-stat-value text-amber-700">{periods.filter((p) => runStatus(p).label === 'Awaiting review').length}</div></div>
            <div className="wellness-stat"><div className="wellness-stat-label">Rejected</div><div className={`wellness-stat-value ${periods.some((p) => runStatus(p).label === 'Rejected') ? 'text-rose-700' : 'text-gray-700'}`}>{periods.filter((p) => runStatus(p).label === 'Rejected').length}</div></div>
          </div>
        )}
        {!loading && deletable.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
              <input type="checkbox" checked={allDraftsChecked} disabled={deleting || deletable.length > 300}
                onChange={(e) => setCheckedDraftIds(e.target.checked ? deletable.map(({ id }) => id) : [])} />
              Select all deletable drafts
            </label>
            <button onClick={() => void deleteDrafts(checkedDrafts)}
              disabled={!checkedDrafts.length || checkedDrafts.length > 300 || deleting} className="toolbar-button text-rose-700">
              {checkedDrafts.length ? `Delete selected (${checkedDrafts.length})` : 'Delete selected'}
            </button>
            {deletable.length > 300 && <p className="w-full text-xs text-gray-600">Select up to 300 drafts at a time.</p>}
          </div>
        )}
        <div className="data-table-wrap mt-4 hidden sm:block">
          <div className="data-table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="px-3 py-2"><span className="sr-only">Select draft</span></th>
                  <th className="px-3 py-2">Paid Date</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Active</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={5}><LoadingState label="Loading pay runs…" /></td></tr>
                ) : periods.length === 0 ? (
                  <tr><td colSpan={5}><EmptyState title="No pay runs yet." detail="Create your first pay run to begin." /></td></tr>
                ) : (
                  periods.map((p) => (
                    <tr key={p.id}>
                      <td className="px-3 py-2">
                        {isManager && p.can_delete && <input type="checkbox" aria-label={`Select draft for ${p.paid_date}`}
                          checked={checkedDraftIds.includes(p.id)} disabled={deleting}
                          onChange={(e) => checkDraft(p.id, e.target.checked)} />}
                      </td>
                      <td className="px-3 py-2 font-medium text-gray-900">{p.paid_date}</td>
                      <td className="px-3 py-2">
                        <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${runStatus(p).className}`}>{runStatus(p).label}</span>
                      </td>
                      <td className="px-3 py-2">{p.active_count ?? 0}/{p.entry_count ?? 0}</td>
                      <td className="px-3 py-2 text-right">
                        <button onClick={() => openPeriod(p)} disabled={deleting} className="wellness-row-action">Open run</button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
        <div className="mt-4 space-y-2 sm:hidden">
          {loading ? <LoadingState label="Loading pay runs…" /> : periods.length === 0 ? (
            <EmptyState title="No pay runs yet." detail="Create your first pay run to begin." />
          ) : periods.map((p) => (
            <article key={p.id} className="rounded-xl border border-gray-200 bg-white p-3.5 shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div><p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Paid date</p><h3 className="mt-1 font-semibold text-gray-900">{p.paid_date}</h3></div>
                <span className={`rounded-full px-2 py-1 text-xs font-semibold ${runStatus(p).className}`}>{runStatus(p).label}</span>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-gray-100 pt-3">
                {isManager && p.can_delete && (
                  <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
                    <input type="checkbox" checked={checkedDraftIds.includes(p.id)} disabled={deleting}
                      aria-label={`Select draft for ${p.paid_date}`} onChange={(e) => checkDraft(p.id, e.target.checked)} />
                    Select draft
                  </label>
                )}
                {!(isManager && p.can_delete) && <span className="text-sm text-gray-600">{p.active_count ?? 0} of {p.entry_count ?? 0} included</span>}
                <button onClick={() => openPeriod(p)} disabled={deleting} className="wellness-row-action">Open run</button>
              </div>
            </article>
          ))}
        </div>
      </section>

      {createOpen && (
        <Modal title="New pay run" onClose={() => setCreateOpen(false)} closeDisabled={saving} size="sm">
            <div className="space-y-3">
              <label className="block text-sm font-medium text-gray-700">Paid date (value date)
                <input type="date" value={paidDate} onChange={(e) => setPaidDate(e.target.value)} className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500" />
              </label>
              <p className="text-xs text-gray-500">Paid from CBA-RON ({HEADER_PRESETS['CBA-RON'].trace_bsb} {HEADER_PRESETS['CBA-RON'].trace_acct}). The debit uses the <Link to="/fit-for-duty/settings#payment-details" className="font-semibold underline">funding account reference</Link> in Settings.</p>
            </div>
            <ModalActions>
              <Button variant="secondary" onClick={() => setCreateOpen(false)} disabled={saving}>Cancel</Button>
              <Button onClick={createPeriod} loading={saving}>Create</Button>
            </ModalActions>
        </Modal>
      )}
    </div>
  );
}

/** Where a pay run stands: a draft, or the review of the ABA generated from it. */
function runStatus(p: PublicHealthPayPeriod): { label: string; className: string } {
  if (p.status === 'draft') return { label: 'Draft', className: 'bg-gray-100 text-gray-600' };
  if (p.review_stage === 'approved') return { label: 'Approved', className: 'bg-emerald-50 text-emerald-700' };
  if (p.review_stage === 'rejected') return { label: 'Rejected', className: 'bg-rose-50 text-rose-700' };
  return { label: 'Awaiting review', className: 'bg-amber-50 text-amber-700' };
}

function levelClass(level?: string) {
  switch (level) {
    case 'LV0': return 'bg-gray-100 text-gray-600';
    case 'LV1': return 'bg-teal-50 text-teal-700';
    case 'LV2': return 'bg-blue-50 text-blue-700';
    case 'LV3': return 'bg-purple-50 text-purple-700';
    default: return 'bg-teal-50 text-teal-700';
  }
}
