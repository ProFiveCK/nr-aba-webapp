import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, ClipboardList, Download, Printer, TrendingUp } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { EmptyState, LoadingState } from '../../components/Ui';
import { formatDate, todayIsoDate } from '../../lib/date';
import { LEVELS, change, formatNumber, healthyRangeText, money, rangeFlag, useFitForDutyAccess } from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { printCheckInSheet, printProgressReport } from './printing';
import type { PublicHealthKpi, PublicHealthParticipant, PublicHealthTier, PublicHealthTierCode } from '../../features/public-health/types';

/**
 * How the programme is doing: who is where, what it costs each fortnight,
 * who is ready to move up or due a check-in, and how results have moved
 * since each participant's first check-in.
 */
export function Progress() {
  const { isManager } = useFitForDutyAccess();
  const [participants, setParticipants] = useState<PublicHealthParticipant[]>([]);
  const [kpis, setKpis] = useState<PublicHealthKpi[]>([]);
  const [tiers, setTiers] = useState<PublicHealthTier[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<'all' | PublicHealthTierCode>('all');
  const [village, setVillage] = useState('all');

  useEffect(() => {
    (async () => {
      try {
        const [people, measures, levels] = await Promise.all([
          apiClient.get<PublicHealthParticipant[]>('/public-health/participants'),
          apiClient.get<PublicHealthKpi[]>('/public-health/kpis'),
          isManager ? apiClient.get<PublicHealthTier[]>('/public-health/tiers') : Promise.resolve([]),
        ]);
        setParticipants(people || []);
        setKpis(measures || []);
        setTiers(levels || []);
      } catch (err) {
        setError((err as Error)?.message || 'Progress could not be loaded.');
      } finally {
        setLoading(false);
      }
    })();
  }, [isManager]);

  const active = useMemo(() => participants.filter((p) => p.status === 'active'), [participants]);
  const villages = useMemo(() => [...new Set(active.map((p) => p.village?.trim()).filter(Boolean) as string[])].sort(), [active]);
  const shownKpis = useMemo(() => kpis.filter((kpi) => kpi.active), [kpis]);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return active.filter((p) =>
      (levelFilter === 'all' || p.current_level === levelFilter)
      && (village === 'all' || (p.village?.trim() || '') === village)
      && (!term || `${p.full_name} ${p.village || ''} ${p.workplace || ''} ${p.external_ref || ''}`.toLowerCase().includes(term)));
  }, [active, search, levelFilter, village]);
  const scope = [levelFilter !== 'all' ? levelFilter : 'All levels', village !== 'all' ? village : 'all villages', search ? `matching "${search}"` : ''].filter(Boolean).join(', ');

  // Programme results per measure: how many moved the right way since their first check-in.
  const results = useMemo(() => shownKpis.map((kpi) => {
    let measured = 0, compared = 0, better = 0, worse = 0, healthyNow = 0, healthyFirst = 0, firstSum = 0, lastSum = 0;
    const hasRange = kpi.healthy_min !== null || kpi.healthy_max !== null;
    for (const p of rows) {
      const last = p.latest[kpi.code];
      const first = p.baseline[kpi.code];
      if (!last) continue;
      measured += 1;
      if (hasRange && !rangeFlag(kpi, last.value)) healthyNow += 1;
      if (first && first.assessed_on !== last.assessed_on) {
        compared += 1;
        firstSum += first.value;
        lastSum += last.value;
        if (hasRange && !rangeFlag(kpi, first.value)) healthyFirst += 1;
        const moved = change(kpi, first.value, last.value);
        if (moved?.better === true) better += 1;
        if (moved?.better === false) worse += 1;
      }
    }
    return { kpi, measured, compared, better, worse, hasRange, healthyNow, healthyFirst, firstAvg: compared ? firstSum / compared : null, lastAvg: compared ? lastSum / compared : null };
  }).filter((r) => r.measured), [shownKpis, rows]);

  const downloadCsv = () => {
    const quote = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Name', 'Reference', 'Village', 'Workplace', 'Level', 'Ready for', 'Enrolled', 'Last check-in', 'Next check-in', 'Goals met', 'Goals open',
      ...(isManager ? ['Allowance per fortnight'] : []),
      ...shownKpis.flatMap((kpi) => [`${kpi.label} first${kpi.unit ? ` (${kpi.unit})` : ''}`, `${kpi.label} latest${kpi.unit ? ` (${kpi.unit})` : ''}`])];
    const lines = rows.map((p) => [
      p.full_name, p.external_ref, p.village, p.workplace, p.current_level, p.ready_level, p.enrolled_on, p.last_assessed_on, p.next_due_on, p.goals_met, p.goals_open,
      ...(isManager ? [p.allowance.toFixed(2)] : []),
      ...shownKpis.flatMap((kpi) => [p.baseline[kpi.code]?.value ?? '', p.latest[kpi.code]?.value ?? '']),
    ].map(quote).join(','));
    const blob = new Blob([[header.map(quote).join(','), ...lines].join('\r\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `fit-for-duty-progress-${todayIsoDate()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading progress…" /></div>;
  if (error) return <div className="app-panel p-6"><EmptyState title={error} /></div>;

  const ready = active.filter((p) => p.ready_level);
  const overdue = active.filter((p) => p.check_in_status !== 'ok');
  const cost = active.reduce((sum, p) => sum + p.allowance, 0);

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="wellness-section-title">Programme progress</h2>
            <p className="wellness-section-subtitle">Where active participants stand, and how their results have moved since they joined.</p>
          </div>
          <div className="flex flex-wrap gap-2 self-start">
            <button onClick={() => printCheckInSheet(rows, kpis)} className="toolbar-button" title="A blank form for a clinic day, one row per participant shown below">
              <ClipboardList size={16} aria-hidden="true" />Print check-in sheet
            </button>
            <button onClick={downloadCsv} className="toolbar-button"><Download size={16} aria-hidden="true" />Download CSV</button>
            <button onClick={() => printProgressReport(rows, kpis, { tiers, showAllowance: isManager, scope })} className="toolbar-button wellness-primary">
              <Printer size={16} aria-hidden="true" />Print report
            </button>
          </div>
        </div>

        <div className={`mt-5 grid grid-cols-2 gap-3 ${isManager ? 'lg:grid-cols-4' : 'lg:grid-cols-3'}`}>
          <Stat label="Active participants" value={String(active.length)} />
          <Stat label="Ready to move up" value={String(ready.length)} tone={ready.length ? 'text-emerald-700' : undefined} />
          <Stat label="Check-in due" value={String(overdue.length)} detail="Overdue or never checked in" tone={overdue.length ? 'text-amber-700' : undefined} />
          {isManager && <Stat label="Allowance per fortnight" value={money(cost)} detail={`${money(cost * 26)} a year at current levels`} />}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="app-panel p-6">
          <h3 className="text-base font-semibold text-gray-900">By level</h3>
          <table className="mt-3 w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-wide text-gray-500">
              <tr><th className="py-1.5">Level</th><th className="py-1.5 text-right">Participants</th>{isManager && <><th className="py-1.5 text-right">Each</th><th className="py-1.5 text-right">Per fortnight</th></>}</tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {LEVELS.map((level) => {
                const people = active.filter((p) => p.current_level === level);
                const each = tiers.find((t) => t.code === level)?.monthly_amount ?? 0;
                return (
                  <tr key={level} className={people.length ? '' : 'text-gray-400'}>
                    <td className="py-2"><LevelBadge level={level} /></td>
                    <td className="py-2 text-right tabular-nums">
                      {people.length}
                      <span className="ml-2 inline-block h-1.5 w-16 overflow-hidden rounded-full bg-[#dbe4f3] align-middle" aria-hidden="true">
                        <span className="block h-full rounded-full bg-brand" style={{ width: `${active.length ? (people.length / active.length) * 100 : 0}%` }} />
                      </span>
                    </td>
                    {isManager && <td className="py-2 text-right tabular-nums">{level === 'LV0' ? '—' : money(each)}</td>}
                    {isManager && <td className="py-2 text-right font-medium tabular-nums">{money(people.reduce((s, p) => s + p.allowance, 0))}</td>}
                  </tr>
                );
              })}
            </tbody>
            {isManager && (
              <tfoot className="border-t border-gray-300 font-semibold">
                <tr><td className="py-2">Total</td><td className="py-2 text-right tabular-nums">{active.length}</td><td /><td className="py-2 text-right tabular-nums">{money(cost)}</td></tr>
              </tfoot>
            )}
          </table>
        </section>

        <section className="app-panel p-6">
          <h3 className="flex items-center gap-2 text-base font-semibold text-gray-900"><TrendingUp size={18} className="text-emerald-700" aria-hidden="true" />Ready to move up</h3>
          {!ready.length ? (
            <p className="mt-3 text-sm text-gray-600">Nobody yet. A participant shows here when every goal toward their next level is met.</p>
          ) : (
            <ul className="mt-3 divide-y divide-gray-100">
              {ready.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-2">
                  <Link to={`/fit-for-duty/participants/${p.id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{p.full_name}</Link>
                  <span className="flex items-center gap-1.5 text-sm"><LevelBadge level={p.current_level} /><span aria-hidden="true">→</span><span className="sr-only">to</span><LevelBadge level={p.ready_level!} /></span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="app-panel p-6">
        <h3 className="text-base font-semibold text-gray-900">Results across the programme</h3>
        <p className="text-sm text-gray-500">For participants with two or more readings: first reading against latest. Uses the filters below.</p>
        {!results.length ? (
          <p className="mt-3 text-sm text-gray-600">No check-ins recorded yet.</p>
        ) : (
          <div className="data-table-wrap mt-3">
            <div className="data-table-scroll relative">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="px-3 py-2">Measure</th>
                    <th className="px-3 py-2 text-right">Measured</th>
                    <th className="px-3 py-2 text-right">Average first</th>
                    <th className="px-3 py-2 text-right">Average latest</th>
                    <th className="px-3 py-2 text-right">Improved</th>
                    <th className="px-3 py-2 text-right">Worse</th>
                    <th className="px-3 py-2 text-right">In healthy range</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((r) => (
                    <tr key={r.kpi.code}>
                      <td className="px-3 py-2 font-medium text-gray-900">{r.kpi.label}{r.kpi.unit && <span className="ml-1 text-xs text-gray-500">{r.kpi.unit}</span>}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.measured}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.firstAvg === null ? '—' : formatNumber(r.kpi, r.firstAvg)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.lastAvg === null ? '—' : formatNumber(r.kpi, r.lastAvg)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.kpi.direction === 'none' ? '—' : r.better}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.kpi.direction === 'none' ? '—' : r.worse}</td>
                      <td className="px-3 py-2 text-right tabular-nums" title={r.hasRange ? `Healthy: ${healthyRangeText(r.kpi)}` : undefined}>
                        {r.hasRange ? <>{r.healthyNow} of {r.measured}{r.compared > 0 && <span className="ml-1 text-xs text-gray-500">(was {r.healthyFirst} of {r.compared})</span>}</> : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <section className="app-panel p-6">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
          <h3 className="text-base font-semibold text-gray-900">Participant results</h3>
          <p className="text-xs text-gray-500">Latest reading, with the change since the first check-in underneath</p>
        </div>
        <div className="wellness-filterbar">
          <input type="search" aria-label="Search participants" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, village, workplace" className="wellness-input min-w-0 flex-1 sm:max-w-xs" />
          <select aria-label="Filter by level" value={levelFilter} onChange={(e) => setLevelFilter(e.target.value as typeof levelFilter)} className="wellness-input">
            <option value="all">All levels</option>
            {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          <select aria-label="Filter by village" value={village} onChange={(e) => setVillage(e.target.value)} className="wellness-input">
            <option value="all">All villages</option>
            {villages.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
          <span className="ml-auto text-xs text-gray-500">{rows.length} of {active.length} active</span>
        </div>
        {!rows.length ? (
          <EmptyState title="No active participants match these filters." />
        ) : (
          <div className="data-table-wrap">
            <div className="data-table-scroll relative max-h-[640px]">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="sticky left-0 z-10 bg-[#f3f6fa] px-3 py-2">Participant</th>
                    <th className="px-3 py-2">Level</th>
                    <th className="px-3 py-2">Last check-in</th>
                    <th className="px-3 py-2 text-right">Goals met</th>
                    {shownKpis.map((kpi) => (
                      <th key={kpi.code} className="min-w-[4.5rem] max-w-[7.5rem] whitespace-normal! px-3 py-2 text-right align-bottom leading-tight">{kpi.label}{kpi.unit && <div className="text-[10px] font-medium normal-case text-gray-400">{kpi.unit}</div>}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.id}>
                      <td className="sticky left-0 bg-white px-3 py-2">
                        <Link to={`/fit-for-duty/participants/${p.id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{p.full_name}</Link>
                        <div className="text-xs text-gray-500">{p.village || '—'}</div>
                      </td>
                      <td className="px-3 py-2"><LevelBadge level={p.current_level} />{p.ready_level && <div className="mt-0.5 text-xs font-semibold text-emerald-700">Ready for {p.ready_level}</div>}</td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{formatDate(p.last_assessed_on)}{p.check_in_status === 'overdue' && <div className="text-xs font-semibold text-amber-700">Overdue</div>}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{p.goals_open ? `${p.goals_met} of ${p.goals_open}` : '—'}</td>
                      {shownKpis.map((kpi) => {
                        const last = p.latest[kpi.code];
                        const first = p.baseline[kpi.code];
                        if (!last) return <td key={kpi.code} className="px-3 py-2 text-right text-gray-300">—</td>;
                        const moved = first && first.assessed_on !== last.assessed_on ? change(kpi, first.value, last.value) : null;
                        return (
                          <td key={kpi.code} className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                            <span className="font-medium text-gray-900">{formatNumber(kpi, last.value)}</span>
                            {moved && moved.delta !== 0 && (
                              <div className={`flex items-center justify-end gap-0.5 text-xs ${moved.better === null ? 'text-gray-500' : moved.better ? 'text-emerald-700' : 'text-rose-700'}`}>
                                {moved.delta < 0 ? <ArrowDown size={11} aria-hidden="true" /> : <ArrowUp size={11} aria-hidden="true" />}
                                {moved.text.replace(/^[+−±]/, '').replace(kpi.unit ? ` ${kpi.unit}` : '', '')}
                                {moved.better !== null && <span className="sr-only">{moved.better ? ' better' : ' worse'}</span>}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value, detail, tone }: { label: string; value: string; detail?: string; tone?: string }) {
  return (
    <div className="wellness-stat">
      <div className="wellness-stat-label">{label}</div>
      <div className={`wellness-stat-value ${tone ?? 'text-gray-900'}`}>{value}</div>
      {detail && <div className="mt-0.5 text-xs text-gray-500">{detail}</div>}
    </div>
  );
}
