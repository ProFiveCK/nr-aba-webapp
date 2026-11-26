import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, CalendarClock, ChevronRight, CreditCard, TrendingUp } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { EmptyState, LoadingState, Pager } from '../../components/Ui';
import { SortHeader } from '../../components/SortHeader';
import { usePagination } from '../../lib/usePagination';
import { compareCells, useTableSort } from '../../lib/tableSort';
import { formatDate, todayIsoDate } from '../../lib/date';
import { parseCsvRows } from '../../lib/utils';
import { printReport, escapeHtml } from '../../lib/print';
import { CHECK_IN_STATUS_TEXT, LEVELS, formatBsbInput, money, useFitForDutyAccess } from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { ParticipantForm } from './ParticipantForm';
import { LevelForm } from './LevelForm';
import type { PublicHealthParticipant, PublicHealthTierCode } from '../../features/public-health/types';

type Focus = 'all' | 'ready' | 'checkin' | 'nogoals' | 'bank';
type SortKey = 'full_name' | 'village' | 'current_level' | 'last_assessed_on' | 'goals' | 'status';

const FOCUS_LABEL: Record<Focus, string> = {
  all: 'Everyone',
  ready: 'Ready to move up',
  checkin: 'Check-in due',
  nogoals: 'No goals set',
  bank: 'Bank details missing',
};

function matchesFocus(p: PublicHealthParticipant, focus: Focus) {
  switch (focus) {
    case 'ready': return Boolean(p.ready_level);
    case 'checkin': return p.check_in_status !== 'ok';
    case 'nogoals': return p.goals_open === 0 && p.current_level !== 'LV3';
    case 'bank': return !p.bank_ready;
    default: return true;
  }
}

/**
 * Picks a CSV column by its heading. Exact names win over partial matches,
 * so "Account name" is never read as the account number.
 */
function columnIndex(header: string[], exact: string[], partial: string[] = [], exclude: string[] = []) {
  const found = header.findIndex((c) => exact.includes(c));
  if (found >= 0) return found;
  return header.findIndex((c) => partial.some((k) => c.includes(k)) && !exclude.some((k) => c.includes(k)));
}

export function Participants() {
  const { addToast } = useToast();
  const navigate = useNavigate();
  const { isManager } = useFitForDutyAccess();
  const [participants, setParticipants] = useState<PublicHealthParticipant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('active');
  const [levelFilter, setLevelFilter] = useState<'all' | PublicHealthTierCode>('all');
  const [focus, setFocus] = useState<Focus>('all');
  const { sort, toggle } = useTableSort<SortKey>({ key: 'full_name', direction: 'asc' });
  const [adding, setAdding] = useState(false);
  const [levelFor, setLevelFor] = useState<PublicHealthParticipant | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      setParticipants(await apiClient.get<PublicHealthParticipant[]>('/public-health/participants') || []);
    } catch (err) {
      setError((err as Error)?.message || 'Failed to load participants.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const active = useMemo(() => participants.filter((p) => p.status === 'active'), [participants]);
  const counts = useMemo(() => ({
    ready: active.filter((p) => matchesFocus(p, 'ready')).length,
    checkin: active.filter((p) => matchesFocus(p, 'checkin')).length,
    nogoals: active.filter((p) => matchesFocus(p, 'nogoals')).length,
    bank: active.filter((p) => matchesFocus(p, 'bank')).length,
    cost: active.reduce((sum, p) => sum + p.allowance, 0),
    byLevel: Object.fromEntries(LEVELS.map((l) => [l, active.filter((p) => p.current_level === l).length])) as Record<PublicHealthTierCode, number>,
  }), [active]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const list = participants.filter((p) =>
      (statusFilter === 'all' || p.status === statusFilter)
      && (levelFilter === 'all' || p.current_level === levelFilter)
      && matchesFocus(p, focus)
      && (!term || `${p.full_name} ${p.village || ''} ${p.workplace || ''} ${p.external_ref || ''} ${p.phone || ''}`.toLowerCase().includes(term)));
    const value = (p: PublicHealthParticipant) => {
      if (sort.key === 'goals') return p.ready_level ? 2 + p.goals_met : p.goals_open ? p.goals_met / p.goals_open : null;
      if (sort.key === 'current_level') return LEVELS.indexOf(p.current_level);
      return p[sort.key];
    };
    return [...list].sort((a, b) => compareCells(value(a), value(b), sort.direction) || a.full_name.localeCompare(b.full_name));
  }, [participants, search, statusFilter, levelFilter, focus, sort]);
  const pages = usePagination(filtered, `${search}|${statusFilter}|${levelFilter}|${focus}`);

  const onImportFile = async (file: File) => {
    try {
      const rows = parseCsvRows(await file.text());
      if (!rows.length) {
        addToast('The CSV file is empty.', 'error');
        return;
      }
      const header = rows[0].map((c) => String(c).toLowerCase().trim().replace(/[_-]+/g, ' '));
      const nameIdx = columnIndex(header, ['name', 'full name', 'fullname'], ['name'], ['account', 'village']);
      const bsbIdx = columnIndex(header, ['bsb'], ['bsb']);
      const acctIdx = columnIndex(header, ['account', 'account number', 'account no', 'acct'], ['account number', 'account no'], ['name', 'title']);
      const titleIdx = columnIndex(header, ['account name', 'account title', 'title'], ['account name', 'account title']);
      const villageIdx = columnIndex(header, ['village', 'district', 'area'], ['village', 'district']);
      const refIdx = columnIndex(header, ['ref', 'reference', 'external ref', 'id'], ['reference']);
      const phoneIdx = columnIndex(header, ['phone', 'mobile', 'phone number'], ['phone', 'mobile']);
      const workIdx = columnIndex(header, ['workplace', 'employer', 'department', 'ministry'], ['workplace', 'employer']);
      const hasHeader = nameIdx >= 0 || bsbIdx >= 0 || acctIdx >= 0;
      const cell = (row: string[], idx: number, fallback: number | null) => String((idx >= 0 ? row[idx] : fallback !== null && !hasHeader ? row[fallback] : '') ?? '').trim();
      const people = rows.slice(hasHeader ? 1 : 0).map((row) => ({
        full_name: cell(row, nameIdx, 0),
        bank_bsb: formatBsbInput(cell(row, bsbIdx, 1)),
        bank_account: cell(row, acctIdx, 2),
        bank_account_name: cell(row, titleIdx, 3),
        village: cell(row, villageIdx, null),
        external_ref: cell(row, refIdx, 4),
        phone: cell(row, phoneIdx, null),
        workplace: cell(row, workIdx, null),
      })).filter((p) => p.full_name);
      if (!people.length) {
        addToast('No participant rows were found in the CSV.', 'error');
        return;
      }
      const result = await apiClient.post<{ created: number; skipped: number }>('/public-health/participants/import', { participants: people });
      addToast(`Imported ${result.created} participant(s); ${result.skipped} skipped (blank name or reference already on file).`, 'success');
      await load();
    } catch (err) {
      addToast((err as Error)?.message || 'The CSV could not be imported.', 'error');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handlePrint = () => {
    const e = (v: unknown) => escapeHtml(String(v ?? ''));
    const rows = filtered.map((p) => `<tr><td>${e(p.full_name)}${p.external_ref ? `<div style="color:#6b7280;font-size:10px">${e(p.external_ref)}</div>` : ''}</td>`
      + `<td>${e(p.village)}</td><td>${p.current_level}${p.ready_level ? ` (ready for ${p.ready_level})` : ''}</td>`
      + `<td>${formatDate(p.last_assessed_on)}</td><td>${p.goals_open ? `${p.goals_met} of ${p.goals_open}` : '—'}</td>`
      + (isManager ? `<td>${e(p.bank_bsb)} ${e(p.bank_account)}${p.bank_ready ? '' : ' (incomplete)'}</td>` : '')
      + `<td>${p.status}</td></tr>`).join('');
    const scope = [statusFilter !== 'all' ? statusFilter : 'all statuses', levelFilter !== 'all' ? levelFilter : 'all levels', focus !== 'all' ? FOCUS_LABEL[focus].toLowerCase() : ''].filter(Boolean).join(', ');
    const body = `<h1>Fit for Duty participants</h1><div class="meta">${filtered.length} participants (${e(scope)}) · Printed ${formatDate(todayIsoDate())}</div>`
      + `<table><thead><tr><th>Name</th><th>Village</th><th>Level</th><th>Last check-in</th><th>Goals met</th>${isManager ? '<th>Bank account</th>' : ''}<th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
    printReport('Fit for Duty participants', body);
  };

  const replace = (record: PublicHealthParticipant) => {
    setParticipants((prev) => (prev.some((p) => p.id === record.id) ? prev.map((p) => (p.id === record.id ? record : p)) : [...prev, record]));
  };

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="wellness-section-title">Participants</h2>
            <p className="wellness-section-subtitle">
              {isManager ? 'Health records, goals, levels and allowance details.' : 'Health records and goals. Open a participant to record a check-in.'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 self-start">
            <button onClick={handlePrint} className="toolbar-button">Print list</button>
            {isManager && <button onClick={() => fileRef.current?.click()} className="toolbar-button">Import CSV</button>}
            {isManager && <button onClick={() => setAdding(true)} className="toolbar-button wellness-primary">Add participant</button>}
            <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => e.target.files?.[0] && onImportFile(e.target.files[0])} />
          </div>
        </div>

        <div className={`mt-5 grid grid-cols-2 gap-2 sm:gap-3 ${isManager ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
          <FocusTile label="Active" value={active.length} detail={LEVELS.map((l) => `${l} ${counts.byLevel[l]}`).join(' · ')} selected={focus === 'all'} onClick={() => setFocus('all')} />
          <FocusTile label="Ready to move up" value={counts.ready} icon={<TrendingUp size={16} aria-hidden="true" />} tone={counts.ready ? 'good' : undefined} selected={focus === 'ready'} onClick={() => setFocus(focus === 'ready' ? 'all' : 'ready')} />
          <FocusTile label="Check-in due" value={counts.checkin} detail="Overdue or never checked in" icon={<CalendarClock size={16} aria-hidden="true" />} tone={counts.checkin ? 'warn' : undefined} selected={focus === 'checkin'} onClick={() => setFocus(focus === 'checkin' ? 'all' : 'checkin')} />
          <FocusTile label="No goals set" value={counts.nogoals} selected={focus === 'nogoals'} onClick={() => setFocus(focus === 'nogoals' ? 'all' : 'nogoals')} />
          {isManager && (
            <FocusTile label="Bank details missing" value={counts.bank} detail={`Allowance ${money(counts.cost)} / fortnight`} icon={<CreditCard size={16} aria-hidden="true" />} tone={counts.bank ? 'bad' : undefined} selected={focus === 'bank'} onClick={() => setFocus(focus === 'bank' ? 'all' : 'bank')} />
          )}
        </div>

        <div className="wellness-filterbar mt-4 border-t border-gray-200">
          <input
            type="search"
            aria-label="Search participants"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, village, workplace, reference"
            className="wellness-input min-w-0 flex-1 sm:max-w-sm"
          />
          <select aria-label="Filter by status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} className="wellness-input">
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
            <option value="all">All statuses</option>
          </select>
          <select aria-label="Filter by level" value={levelFilter} onChange={(e) => setLevelFilter(e.target.value as typeof levelFilter)} className="wellness-input">
            <option value="all">All levels</option>
            {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          {focus !== 'all' && (
            <button onClick={() => setFocus('all')} className="inline-flex items-center gap-1 rounded-full bg-[#eef3fb] px-3 py-1.5 text-xs font-semibold text-brand hover:bg-[#dbe4f3]">
              {FOCUS_LABEL[focus]} <span aria-hidden="true">×</span><span className="sr-only">Clear this filter</span>
            </button>
          )}
          <span className="ml-auto text-xs text-gray-500">{filtered.length} shown</span>
        </div>

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        <div className="data-table-wrap mt-2 hidden md:block">
          <div className="data-table-scroll relative max-h-[640px]">
            <table className="data-table">
              <thead>
                <tr>
                  <SortHeader label="Participant" sortKey="full_name" sort={sort} onSort={toggle} defaultDirection="asc" className="px-3 py-2" />
                  <SortHeader label="Level" sortKey="current_level" sort={sort} onSort={toggle} className="px-3 py-2" />
                  <SortHeader label="Last check-in" sortKey="last_assessed_on" sort={sort} onSort={toggle} className="px-3 py-2" />
                  <SortHeader label="Goals" sortKey="goals" sort={sort} onSort={toggle} className="px-3 py-2" />
                  {isManager && <th className="px-3 py-2">Bank</th>}
                  <SortHeader label="Status" sortKey="status" sort={sort} onSort={toggle} defaultDirection="asc" className="px-3 py-2" />
                  <th className="px-3 py-2"><span className="sr-only">Open</span></th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={7}><LoadingState label="Loading participants…" /></td></tr>
                ) : filtered.length === 0 ? (
                  <tr><td colSpan={7}><EmptyState title={participants.length ? 'No participants match these filters.' : 'No participants yet.'} detail={participants.length ? 'Clear the search or filters.' : isManager ? 'Add a participant or import a CSV to begin.' : 'An officer adds participants.'} /></td></tr>
                ) : pages.pageRows.map((p) => (
                  <tr key={p.id} className="cursor-pointer hover:bg-[#f5f8fc]" onClick={() => navigate(`/fit-for-duty/participants/${p.id}`)}>
                    <td className="px-3 py-2">
                      <Link to={`/fit-for-duty/participants/${p.id}`} onClick={(e) => e.stopPropagation()} className="font-semibold text-gray-900 hover:text-brand hover:underline">{p.full_name}</Link>
                      <div className="text-xs text-gray-500">{[p.village, p.workplace, p.external_ref].filter(Boolean).join(' · ') || '—'}</div>
                    </td>
                    <td className="px-3 py-2">
                      {isManager ? (
                        <button
                          onClick={(e) => { e.stopPropagation(); setLevelFor(p); }}
                          title={`Change level (currently ${p.current_level})`}
                          className="rounded-full hover:ring-2 hover:ring-brand/30 focus-visible:ring-2 focus-visible:ring-brand/40"
                        >
                          <LevelBadge level={p.current_level} />
                        </button>
                      ) : <LevelBadge level={p.current_level} />}
                      {isManager && <div className="mt-0.5 text-xs tabular-nums text-gray-500">{p.current_level === 'LV0' ? 'No payment' : `${money(p.allowance)} / fn`}</div>}
                    </td>
                    <td className="px-3 py-2">
                      <div className="tabular-nums text-gray-800">{formatDate(p.last_assessed_on)}</div>
                      <CheckInStatus participant={p} />
                    </td>
                    <td className="px-3 py-2"><GoalSummary participant={p} /></td>
                    {isManager && (
                      <td className="px-3 py-2">
                        {p.bank_ready
                          ? <span className="text-xs text-gray-600">On file</span>
                          : <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700"><AlertTriangle size={13} aria-hidden="true" />Missing</span>}
                      </td>
                    )}
                    <td className="px-3 py-2">
                      <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${p.status === 'active' ? 'bg-emerald-50 text-emerald-700' : 'bg-gray-100 text-gray-600'}`}>{p.status}</span>
                    </td>
                    <td className="px-3 py-2 text-right text-gray-400"><ChevronRight size={18} aria-hidden="true" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="mt-2 space-y-2 md:hidden">
          {loading ? <LoadingState label="Loading participants…" /> : filtered.length === 0 ? (
            <EmptyState title="No participants match these filters." detail="Clear the search or filters." />
          ) : pages.pageRows.map((p) => (
            <Link key={p.id} to={`/fit-for-duty/participants/${p.id}`} className="block rounded-xl border border-gray-200 bg-white p-3.5 shadow-sm active:bg-gray-50">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate font-semibold text-gray-900">{p.full_name}</h3>
                  <p className="mt-0.5 text-xs text-gray-500">{[p.village, p.workplace].filter(Boolean).join(' · ') || 'Village not set'}</p>
                </div>
                <LevelBadge level={p.current_level} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 border-t border-gray-100 pt-2.5 text-xs">
                <div><span className="text-gray-500">Last check-in</span><div className="font-medium text-gray-800">{formatDate(p.last_assessed_on)}</div><CheckInStatus participant={p} /></div>
                <div><span className="text-gray-500">Goals</span><GoalSummary participant={p} /></div>
              </div>
              {isManager && !p.bank_ready && <p className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-rose-700"><AlertTriangle size={13} aria-hidden="true" />Bank details missing</p>}
            </Link>
          ))}
        </div>
        <Pager {...pages} />
      </section>

      {adding && (
        <ParticipantForm
          participant={null}
          onClose={() => setAdding(false)}
          onSaved={(record) => navigate(`/fit-for-duty/participants/${record.id}`)}
        />
      )}
      {levelFor && <LevelForm participant={levelFor} onClose={() => setLevelFor(null)} onSaved={replace} />}
    </div>
  );
}

function FocusTile({ label, value, detail, icon, tone, selected, onClick }: {
  label: string;
  value: number;
  detail?: string;
  icon?: React.ReactNode;
  tone?: 'good' | 'warn' | 'bad';
  selected: boolean;
  onClick: () => void;
}) {
  const ink = tone === 'good' ? 'text-emerald-700' : tone === 'warn' ? 'text-amber-700' : tone === 'bad' ? 'text-rose-700' : 'text-gray-900';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`wellness-stat text-left transition hover:border-[#9bb5dc] ${selected ? 'border-brand! bg-[#eef3fb]! ring-1 ring-brand' : ''}`}
    >
      <div className="wellness-stat-label flex items-center gap-1.5"><span className={ink}>{icon}</span>{label}</div>
      <div className={`wellness-stat-value ${ink}`}>{value}</div>
      {detail && <div className="mt-0.5 truncate text-xs text-gray-500">{detail}</div>}
    </button>
  );
}

function CheckInStatus({ participant: p }: { participant: PublicHealthParticipant }) {
  if (p.check_in_status === 'overdue') {
    return <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-700"><CalendarClock size={13} aria-hidden="true" />Overdue since {formatDate(p.next_due_on)}</span>;
  }
  if (p.check_in_status === 'none') return <span className="text-xs font-medium text-amber-700">{CHECK_IN_STATUS_TEXT.none}</span>;
  return <span className="text-xs text-gray-500">{p.next_due_on ? `Next ${formatDate(p.next_due_on)}` : `${p.assessment_count} check-in${p.assessment_count === 1 ? '' : 's'}`}</span>;
}

function GoalSummary({ participant: p }: { participant: PublicHealthParticipant }) {
  if (p.ready_level) {
    return <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-bold text-emerald-800 ring-1 ring-inset ring-emerald-200"><TrendingUp size={13} aria-hidden="true" />Ready for {p.ready_level}</span>;
  }
  if (!p.goals_open) return <span className="text-xs text-gray-500">{p.current_level === 'LV3' ? 'Top level' : 'No goals set'}</span>;
  return (
    <div className="w-32">
      <div className="text-xs font-medium text-gray-700">{p.goals_met} of {p.goals_open} met</div>
      <div className="mt-1 flex gap-0.5" aria-hidden="true">
        {p.goals.map((g) => <span key={g.id} className={`h-1.5 flex-1 rounded-full ${g.met ? 'bg-emerald-600' : 'bg-[#dbe4f3]'}`} />)}
      </div>
    </div>
  );
}
