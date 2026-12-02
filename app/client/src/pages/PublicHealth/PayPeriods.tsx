import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiClient } from '../../lib/api';
import { useAuth } from '../../contexts/useAuth';
import { LEVELS, money, payRunStatus as runStatus, paysOf, useFitForDutyAccess } from '../../features/public-health/format';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { buildAbaFile } from '../../lib/generator-utils';
import { formatBatchCode, toBase64 } from '../../lib/utils';
import { HEADER_PRESETS } from '../../lib/constants';
import { printReport } from '../../lib/print';
import { formatDate } from '../../lib/date';
import { ReasonDialog } from './fields';
import { MenuButton } from './MenuButton';
import type { HeaderData } from '../Generator/types';
import type {
  PublicHealthPayChange, PublicHealthPayPeriod, PublicHealthPeriodEntry, PublicHealthProjection, PublicHealthSettings,
} from '../../features/public-health/types';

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
  const [returning, setReturning] = useState<PublicHealthPeriodEntry | null>(null);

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
    const active = entries.filter((e) => paysOf(e) > 0);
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
        amount: paysOf(e),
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

  const recordReturned = async (entry: PublicHealthPeriodEntry, reason: string) => {
    if (!selected) return;
    await apiClient.put(`/public-health/pay-periods/${selected.id}/returned/${entry.participant_id}`, { reason });
    setReturning(null);
    addToast('Recorded. It is repaid in the next pay run.', 'success');
    await openPeriod(selected);
  };

  const undoReturned = async (entry: PublicHealthPeriodEntry) => {
    if (!selected) return;
    if (!(await confirm({ title: 'Undo returned payment?', message: `${entry.full_name}: ${entry.returned_reason}`, confirmLabel: 'Undo' }))) return;
    try {
      await apiClient.delete(`/public-health/pay-periods/${selected.id}/returned/${entry.participant_id}`);
      await openPeriod(selected);
    } catch (err) {
      addToast((err as Error)?.message || 'That did not work. Try again.', 'error');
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
    const activeEntries = entries.filter((e) => paysOf(e) > 0);
    const activeCount = activeEntries.length;
    const unpayable = activeEntries.filter((e) => e.bank_ready === false);
    const unpriced = LEVELS.filter((lvl) => lvl !== 'LV0' && entries.some((e) => e.active && e.level === lvl && Number(e.amount) <= 0));
    const away = entries.filter((e) => e.no_attendance && e.level !== 'LV0');
    const isDraft = selected.status === 'draft';
    const approved = !isDraft && selected.review_stage === 'approved';
    const status = runStatus(selected);
    const total = activeEntries.reduce((sum, e) => sum + paysOf(e), 0);
    const changes = selected.changes ?? [];

    const byLevel = totalsBy(activeEntries, (e) => e.level, LEVELS);
    const byDepartment = totalsBy(activeEntries, (e) => e.department_label || 'No department');
    const byVillage = totalsBy(activeEntries, (e) => (e.village || '').trim() || 'Unassigned');

    const handlePrintSummary = () => {
      const table = (heading: string, label: string, rows: Totals) => `<h2>${heading}</h2><table><thead><tr><th>${label}</th><th class="right">Count</th><th class="right">Amount</th></tr></thead><tbody>${
        rows.map(([key, d]) => `<tr><td>${esc(key)}</td><td class="right">${d.count}</td><td class="right">${money(d.amount)}</td></tr>`).join('')}</tbody></table>`;
      const changeRows = changes.map((c) => `<tr><td>${esc(c.full_name)} ${esc(c.participant_code)}</td><td>${esc(paidText(c.before_level, c.before_amount))}</td><td>${esc(paidText(c.after_level, c.after_amount))}</td></tr>`).join('');
      const changesHtml = selected.previous
        ? `<h2>Changes since ${esc(formatDate(selected.previous.paid_date))}</h2>${changes.length ? `<table><thead><tr><th>Participant</th><th>Last run</th><th>This run</th></tr></thead><tbody>${changeRows}</tbody></table>` : '<p>None.</p>'}`
        : '';
      const body = `<h1>Pay Run Summary — ${formatDate(selected.paid_date)}</h1><div class="meta">${activeCount} participants · ${money(total)} total</div><div class="totals">${
        table('By Level', 'Level', byLevel)}${table('By Department', 'Department', byDepartment)}${table('By Village', 'Village', byVillage)}${changesHtml}</div>`;
      printReport('Pay Run Summary', body);
    };

    return (
      <div className="space-y-6">
        <section className="app-panel p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="wellness-section-title">Pay run · {selected.paid_date}</h2>
              <p className="wellness-section-subtitle">
                {activeCount} paid · {money(total)} total · <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${status.className}`}>{status.label}</span>
                {!isDraft && selected.batch_code && <> · {formatBatchCode(selected.batch_code)}</>}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button onClick={() => setSelected(null)} disabled={deleting} className="toolbar-button">Back</button>
              {isManager && isDraft && (
                <MenuButton label="More" items={[
                  { label: refreshing ? 'Updating…' : 'Update amounts', onSelect: () => void refreshAmounts(), disabled: refreshing || deleting },
                  { label: 'Delete draft', onSelect: () => void deleteDrafts([selected]), danger: true, hidden: !selected.can_delete,
                    disabled: deleting || detailLoading || generating || refreshing || saving },
                ]} />
              )}
              <button onClick={handlePrintSummary} className="toolbar-button">Print Summary</button>
              {isManager && isDraft && <button onClick={saveEntries} disabled={!dirty || saving || deleting} className="toolbar-button">Save changes</button>}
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
          <div className="mt-4 grid gap-6 lg:grid-cols-3">
            <SummaryTable title="By Level" label="Level" rows={byLevel} />
            <SummaryTable title="By Department" label="Department" rows={byDepartment} />
            <SummaryTable title="By Village" label="Village" rows={byVillage} />
          </div>
        </section>

        {selected.previous && (
          <section className="app-panel p-6">
            <h2 className="text-lg font-semibold text-gray-900">Changes since {formatDate(selected.previous.paid_date)}</h2>
            {!changes.length ? <p className="mt-3 text-sm text-gray-600">None.</p> : <ChangesTable changes={changes} />}
          </section>
        )}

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
                      {approved && <th className="px-3 py-2"><span className="sr-only">Returned</span></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((e) => {
                      const isLv0 = e.level === 'LV0';
                      const paid = paysOf(e) > 0;
                      return (
                        <tr key={e.id} className={paid ? '' : 'opacity-50'}>
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={e.active}
                              onChange={() => toggleActive(e.id)}
                              disabled={!isManager || !isDraft || isLv0 || Boolean(e.hold_reason) || deleting}
                              title={isLv0 ? 'LV0 participants cannot be paid' : undefined}
                              className="h-4 w-4 rounded border-gray-300 text-teal-600 focus:ring-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <span className="font-medium text-gray-900">{e.full_name}</span>
                            <span className="ml-1.5 font-mono text-xs text-gray-500">{e.participant_code}</span>
                            {e.hold_reason && <div className="text-xs font-semibold text-rose-700">Payment held: {e.hold_reason}</div>}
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
                          <td className="px-3 py-2 text-right font-medium">
                            {isLv0 ? '—' : money(e.amount)}
                            {e.repayment > 0 && <div className="text-xs font-normal text-gray-600">+ {money(e.repayment)} repayment</div>}
                          </td>
                          {approved && (
                            <td className="px-3 py-2 text-xs">
                              {e.returned_on ? (
                                <>
                                  <div className="font-semibold text-rose-700">Returned: {e.returned_reason}</div>
                                  <div className="text-gray-500">{e.repaid_on ? `Repaid ${formatDate(e.repaid_on)}` : 'To repay'}</div>
                                  {isManager && <button onClick={() => void undoReturned(e)} className="font-semibold text-brand hover:underline">Undo</button>}
                                </>
                              ) : isManager && paid && <button onClick={() => setReturning(e)} className="wellness-row-action">Returned</button>}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        {returning && (
          <ReasonDialog title={`Returned: ${returning.full_name}`} onClose={() => setReturning(null)}
            onSave={(reason) => recordReturned(returning, reason)} />
        )}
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

      <ProjectedCost />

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

type Totals = [string, { count: number; amount: number }][];

/** Count and amount paid for each value of `key`, in `order` when given, else largest first. */
function totalsBy(entries: PublicHealthPeriodEntry[], key: (e: PublicHealthPeriodEntry) => string, order?: string[]): Totals {
  const totals = new Map<string, { count: number; amount: number }>((order ?? []).map((k) => [k, { count: 0, amount: 0 }]));
  for (const e of entries) {
    const row = totals.get(key(e)) ?? { count: 0, amount: 0 };
    row.count += 1;
    row.amount += paysOf(e);
    totals.set(key(e), row);
  }
  const rows = [...totals.entries()];
  return order ? rows : rows.sort((a, b) => b[1].amount - a[1].amount);
}

function SummaryTable({ title, label, rows }: { title: string; label: string; rows: Totals }) {
  return (
    <div>
      <h3 className="text-sm font-semibold text-gray-700">{title}</h3>
      <div className="mt-2 max-h-64 overflow-auto rounded-lg border border-gray-200">
        <table className="min-w-full text-sm">
          <thead className="sticky top-0 bg-gray-50 text-xs uppercase text-gray-500">
            <tr><th className="px-3 py-2 text-left">{label}</th><th className="px-3 py-2 text-right">Count</th><th className="px-3 py-2 text-right">Amount</th></tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 ? (
              <tr><td colSpan={3} className="px-3 py-2 text-center text-gray-400">No one paid</td></tr>
            ) : rows.map(([key, d]) => (
              <tr key={key} className={d.count === 0 ? 'text-gray-400' : ''}>
                <td className="px-3 py-2">{key}</td>
                <td className="px-3 py-2 text-right tabular-nums">{d.count}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(d.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** "LV2 $150.00", or "Not paid". */
function paidText(level: string | null, amount: number) {
  return amount > 0 ? `${level} ${money(amount)}` : 'Not paid';
}

function ChangesTable({ changes }: { changes: PublicHealthPayChange[] }) {
  return (
    <div className="data-table-wrap mt-3">
      <div className="data-table-scroll max-h-[400px]">
        <table className="data-table">
          <thead>
            <tr><th className="px-3 py-2">Participant</th><th className="px-3 py-2">Last run</th><th className="px-3 py-2">This run</th></tr>
          </thead>
          <tbody>
            {changes.map((c) => (
              <tr key={c.participant_id}>
                <td className="px-3 py-2">
                  <Link to={`/fit-for-duty/participants/${c.participant_id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{c.full_name}</Link>
                  <span className="ml-1.5 font-mono text-xs text-gray-500">{c.participant_code}</span>
                </td>
                <td className="px-3 py-2 tabular-nums text-gray-700">{paidText(c.before_level, c.before_amount)}</td>
                <td className="px-3 py-2 tabular-nums font-medium text-gray-900">{paidText(c.after_level, c.after_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Allowance cost each fortnight and to the end of the financial year, at today's level mix and at the expected number. */
function ProjectedCost() {
  const [projection, setProjection] = useState<PublicHealthProjection | null>(null);
  useEffect(() => {
    apiClient.get<PublicHealthProjection>('/public-health/projection').then(setProjection).catch(() => setProjection(null));
  }, []);
  if (!projection) return null;
  const now = projection.levels.reduce((sum, l) => sum + l.participants * l.allowance, 0);
  const atTarget = projection.levels.reduce((sum, l) => sum + l.at_target * l.allowance, 0);
  const runs = projection.pay_dates_left;
  return (
    <section className="app-panel p-6">
      <h2 className="text-lg font-semibold text-gray-900">Projected cost</h2>
      <div className="data-table-wrap mt-4">
        <div className="data-table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th className="px-3 py-2">Level</th>
                <th className="px-3 py-2 text-right">Allowance</th>
                <th className="px-3 py-2 text-right">Participants now</th>
                <th className="px-3 py-2 text-right">At {projection.target}</th>
              </tr>
            </thead>
            <tbody>
              {projection.levels.map((l) => (
                <tr key={l.code}>
                  <td className="px-3 py-2 font-medium">{l.code}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{money(l.allowance)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.participants}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.at_target}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="font-semibold text-gray-900">
              <tr className="border-t border-gray-200">
                <td className="px-3 py-2" colSpan={2}>Each fortnight</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(now)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(atTarget)}</td>
              </tr>
              <tr>
                <td className="px-3 py-2" colSpan={2}>To {formatDate(projection.year_end)} ({runs} pay run{runs === 1 ? '' : 's'})</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(now * runs)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(atTarget * runs)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </section>
  );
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
