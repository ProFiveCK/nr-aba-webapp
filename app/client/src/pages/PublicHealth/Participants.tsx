import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, ChevronDown, ChevronRight, ClipboardList, CreditCard, Stethoscope, TrendingUp, Users } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { EmptyState, LoadingState, Pager } from '../../components/Ui';
import { SortHeader } from '../../components/SortHeader';
import { usePagination } from '../../lib/usePagination';
import { compareCells, useTableSort } from '../../lib/tableSort';
import { formatDate, todayIsoDate } from '../../lib/date';
import { parseCsvRows } from '../../lib/utils';
import { printReport, escapeHtml } from '../../lib/print';
import {
  LEVELS, attendedText, formatBsbInput, inactiveReason, matchesSearch, money, registrationGap, screeningText, useFitForDutyAccess,
} from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { AttendanceMeter } from './charts';
import { ParticipantForm } from './ParticipantForm';
import { ParticipantImport } from './ParticipantImport';
import { ParticipantUpdateSheet } from './ParticipantUpdateSheet';
import { MenuButton } from './MenuButton';
import { LevelForm } from './LevelForm';
import { printCards } from './printing';
import type { PublicHealthDuplicateGroup, PublicHealthParticipant, PublicHealthTierCode } from '../../features/public-health/types';

type Focus = 'all' | 'ready' | 'away' | 'incomplete' | 'screening' | 'bank';
type SortKey = 'full_name' | 'village' | 'current_level' | 'last_attended_on' | 'phase' | 'registration' | 'screening' | 'status';

// Literal class names, so Tailwind keeps them.
const TILE_COLUMNS: Record<number, string> = { 4: 'lg:grid-cols-4', 5: 'lg:grid-cols-5', 6: 'lg:grid-cols-6' };

const FOCUS_LABEL: Record<Focus, string> = {
  all: 'Everyone',
  ready: 'Ready to move up',
  away: 'No attendance in 2 weeks',
  incomplete: 'Registration incomplete',
  screening: 'Screening pending',
  bank: 'Bank details missing',
};

function matchesFocus(p: PublicHealthParticipant, focus: Focus) {
  switch (focus) {
    case 'ready': return Boolean(p.ready_level);
    case 'away': return p.not_attending;
    case 'incomplete': return p.registration_missing.length > 0;
    case 'screening': return p.screening.total > 0 && !p.screening.complete;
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
  const { confirm } = useConfirm();
  const navigate = useNavigate();
  const { isManager, canRegister, seesPay } = useFitForDutyAccess();
  const [participants, setParticipants] = useState<PublicHealthParticipant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | PublicHealthTierCode>('all');
  const [department, setDepartment] = useState('all');
  const [focus, setFocus] = useState<Focus>('all');
  const { sort, toggle } = useTableSort<SortKey>({ key: 'full_name', direction: 'asc' });
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [updating, setUpdating] = useState<PublicHealthParticipant[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [levelFor, setLevelFor] = useState<PublicHealthParticipant | null>(null);
  const [duplicates, setDuplicates] = useState<PublicHealthDuplicateGroup[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setParticipants(await apiClient.get<PublicHealthParticipant[]>('/public-health/participants') || []);
      if (isManager) setDuplicates(await apiClient.get<PublicHealthDuplicateGroup[]>('/public-health/participants/duplicates') || []);
    } catch (err) {
      setError((err as Error)?.message || 'Failed to load participants.');
    } finally {
      setLoading(false);
    }
  }, [isManager]);

  useEffect(() => {
    load();
  }, [load]);

  const active = useMemo(() => participants.filter((p) => p.status === 'active'), [participants]);
  const counts = useMemo(() => ({
    ready: active.filter((p) => matchesFocus(p, 'ready')).length,
    away: active.filter((p) => matchesFocus(p, 'away')).length,
    incomplete: active.filter((p) => matchesFocus(p, 'incomplete')).length,
    screening: active.filter((p) => matchesFocus(p, 'screening')).length,
    bank: active.filter((p) => matchesFocus(p, 'bank')).length,
    byLevel: Object.fromEntries(LEVELS.map((l) => [l, active.filter((p) => p.current_level === l).length])) as Record<PublicHealthTierCode, number>,
  }), [active]);

  const filtered = useMemo(() => {
    const list = participants.filter((p) =>
      (statusFilter === 'all' || p.status === statusFilter)
      && (levelFilter === 'all' || p.current_level === levelFilter)
      && (department === 'all' || (p.department_label ?? '') === department)
      && matchesFocus(p, focus)
      && matchesSearch(p, search));
    const value = (p: PublicHealthParticipant) => {
      if (sort.key === 'phase') return p.ready_level ? 2 : p.phase.held ? p.phase.attended / p.phase.held : null;
      if (sort.key === 'current_level') return LEVELS.indexOf(p.current_level);
      if (sort.key === 'registration') return p.registration_missing.length;
      if (sort.key === 'screening') return p.screening.pending;
      return p[sort.key];
    };
    return [...list].sort((a, b) => compareCells(value(a), value(b), sort.direction) || a.full_name.localeCompare(b.full_name));
  }, [participants, search, statusFilter, levelFilter, department, focus, sort]);
  const pages = usePagination(filtered, `${search}|${statusFilter}|${levelFilter}|${department}|${focus}`);
  const departments = useMemo(() => [...new Set(participants.map((p) => p.department_label).filter(Boolean) as string[])].sort(), [participants]);
  // Screening shows once officers have set up a checklist.
  const hasScreening = participants.some((p) => p.screening.total > 0);
  const columns = hasScreening ? 9 : 8;
  const tileColumns = TILE_COLUMNS[4 + (canRegister ? 1 : 0) + (hasScreening ? 1 : 0)];

  // The actions apply to the people ticked on the list, or to everyone shown
  // when nobody is ticked. Ticks on people filtered out of view don't count.
  const ticked = filtered.filter((p) => selected.has(p.id));
  const targets = ticked.length ? ticked : filtered;
  const readyTargets = targets.filter((p) => p.status === 'active' && p.ready_level);
  const inactiveTargets = targets.filter((p) => p.status === 'inactive');
  const activeTargets = targets.filter((p) => p.status === 'active');
  const allTicked = filtered.length > 0 && ticked.length === filtered.length;
  const tick = (ids: string[], on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    for (const id of ids) if (on) next.add(id); else next.delete(id);
    return next;
  });
  const done = () => { setSelected(new Set()); void load(); };

  const moveUp = async () => {
    const moves = new Map<string, number>();
    for (const p of readyTargets) moves.set(`${p.current_level} to ${p.ready_level}`, (moves.get(`${p.current_level} to ${p.ready_level}`) ?? 0) + 1);
    const staying = targets.length - readyTargets.length;
    const message = [...moves].map(([move, n]) => `${n} from ${move}`).join(', ') + '.'
      + (staying ? ` ${staying} not ready stay where they are.` : '');
    if (!(await confirm({ title: `Move ${readyTargets.length} up a level?`, message, confirmLabel: 'Move up' }))) return;
    try {
      const result = await apiClient.post<{ moved: number; skipped: number }>('/public-health/participants/move-up', { participant_ids: readyTargets.map((p) => p.id) });
      addToast(`Moved ${result.moved} participant(s) up a level.${result.skipped ? ` ${result.skipped} no longer ready.` : ''}`, 'success');
      done();
    } catch (err) {
      addToast((err as Error)?.message || 'They could not be moved.', 'error');
    }
  };
  const reactivate = async () => {
    if (!(await confirm({ title: `Reactivate ${inactiveTargets.length}?`, message: 'They are included in new pay runs and their cards work again.', confirmLabel: 'Reactivate' }))) return;
    try {
      const result = await apiClient.post<{ activated: number; skipped: number }>('/public-health/participants/bulk-activate', { participant_ids: inactiveTargets.map((p) => p.id) });
      addToast(`Reactivated ${result.activated} participant(s).`, 'success');
      done();
    } catch (err) {
      addToast((err as Error)?.message || 'They could not be reactivated.', 'error');
    }
  };

  const selectFocus = (next: Focus) => {
    setStatusFilter('active');
    setFocus(focus === next ? 'all' : next);
  };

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
      const workIdx = columnIndex(header, ['workplace', 'employer', 'ministry'], ['workplace', 'employer']);
      const deptIdx = columnIndex(header, ['department', 'department code', 'dept', 'dept code', 'department head'], ['department code', 'dept code']);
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
        department_code: cell(row, deptIdx, null).replace(/\D/g, '').slice(0, 2),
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

  const handlePrint = (list: PublicHealthParticipant[]) => {
    const e = (v: unknown) => escapeHtml(String(v ?? ''));
    const rows = list.map((p) => `<tr><td>${e(p.participant_code)}</td><td>${e(p.full_name)}${p.external_ref ? `<div style="color:#6b7280;font-size:10px">${e(p.external_ref)}</div>` : ''}</td>`
      + `<td>${e(p.department_label)}</td><td>${e(p.village)}</td><td>${p.current_level}${p.ready_level ? ` (ready for ${p.ready_level})` : ''}</td>`
      + `<td>${attendedText(p.phase)}</td><td>${formatDate(p.last_attended_on)}</td>`
      + (canRegister ? `<td>${e(p.bank_bsb)} ${e(p.bank_account)}${p.bank_ready ? '' : ' (incomplete)'}</td>` : '')
      + `<td>${e(registrationGap(p) ?? 'Complete')}</td>${hasScreening ? `<td>${e(screeningText(p.screening))}</td>` : ''}<td>${p.status}</td></tr>`).join('');
    const scope = ticked.length ? 'selected' : [statusFilter !== 'all' ? statusFilter : 'all statuses', levelFilter !== 'all' ? levelFilter : 'all levels', focus !== 'all' ? FOCUS_LABEL[focus].toLowerCase() : ''].filter(Boolean).join(', ');
    const body = `<h1>Fit for Duty participants</h1><div class="meta">${list.length} participants (${e(scope)}) · Printed ${formatDate(todayIsoDate())}</div>`
      + `<table><thead><tr><th>ID</th><th>Name</th><th>Department</th><th>Village</th><th>Level</th><th>This phase</th><th>Last attended</th>${canRegister ? '<th>Bank account</th>' : ''}<th>Registration</th>${hasScreening ? '<th>Screening</th>' : ''}<th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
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
          </div>
          <div className="flex flex-wrap gap-2 self-start">
            <MenuButton label="Import" items={[
              { label: 'Import Excel', onSelect: () => setImporting(true), disabled: loading || Boolean(error), hidden: !canRegister },
              { label: 'Import CSV', onSelect: () => fileRef.current?.click(), hidden: !canRegister },
            ]} />
            {canRegister && <button onClick={() => setAdding(true)} className="toolbar-button wellness-primary">Register participant</button>}
            <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => e.target.files?.[0] && onImportFile(e.target.files[0])} />
          </div>
        </div>

        <div className={`mt-5 grid grid-cols-2 gap-2 sm:gap-3 ${tileColumns}`}>
          <FocusTile label="Active" value={active.length} detail={LEVELS.map((l) => `${l} ${counts.byLevel[l]}`).join(' · ')} selected={statusFilter === 'active' && focus === 'all'} onClick={() => selectFocus('all')} />
          <FocusTile label="Ready to move up" value={counts.ready} icon={<TrendingUp size={16} aria-hidden="true" />} tone={counts.ready ? 'good' : undefined} selected={focus === 'ready'} onClick={() => selectFocus('ready')} />
          <FocusTile label="No attendance in 2 weeks" value={counts.away} icon={<AlertTriangle size={16} aria-hidden="true" />} tone={counts.away ? 'warn' : undefined} selected={focus === 'away'} onClick={() => selectFocus('away')} />
          <FocusTile label="Registration incomplete" value={counts.incomplete} icon={<ClipboardList size={16} aria-hidden="true" />} tone={counts.incomplete ? 'warn' : undefined} selected={focus === 'incomplete'} onClick={() => selectFocus('incomplete')} />
          {hasScreening && (
            <FocusTile label="Screening pending" value={counts.screening} icon={<Stethoscope size={16} aria-hidden="true" />} tone={counts.screening ? 'warn' : undefined} selected={focus === 'screening'} onClick={() => selectFocus('screening')} />
          )}
          {canRegister && (
            <FocusTile label="Bank details missing" value={counts.bank} icon={<CreditCard size={16} aria-hidden="true" />} tone={counts.bank ? 'bad' : undefined} selected={focus === 'bank'} onClick={() => selectFocus('bank')} />
          )}
        </div>

        {isManager && duplicates.length > 0 && (
          <PossibleDuplicates groups={duplicates} onDismissed={(key) => setDuplicates((prev) => prev.filter((g) => g.key !== key))} />
        )}

        <div className="wellness-filterbar mt-4 border-t border-gray-200">
          <input
            type="search"
            aria-label="Search participants"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search ID, name, department, village"
            className="wellness-input min-w-0 flex-1 sm:max-w-sm"
          />
          <select aria-label="Filter by status" value={statusFilter} onChange={(e) => {
            setStatusFilter(e.target.value as typeof statusFilter);
            setFocus('all');
          }} className="wellness-input">
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
          {departments.length > 0 && (
            <select aria-label="Filter by department" value={department} onChange={(e) => setDepartment(e.target.value)} className="wellness-input max-w-56">
              <option value="all">All departments</option>
              {departments.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
          <select aria-label="Filter by level" value={levelFilter} onChange={(e) => setLevelFilter(e.target.value as typeof levelFilter)} className="wellness-input">
            <option value="all">All levels</option>
            {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          {focus !== 'all' && (
            <button onClick={() => setFocus('all')} className="inline-flex items-center gap-1 rounded-full bg-[#eef3fb] px-3 py-1.5 text-xs font-semibold text-brand hover:bg-[#dbe4f3]">
              {FOCUS_LABEL[focus]} <span aria-hidden="true">×</span><span className="sr-only">Clear this filter</span>
            </button>
          )}
          <div className="ml-auto flex items-center gap-3">
            <span className="text-xs text-gray-500">
              {ticked.length ? <>{ticked.length} selected · <button onClick={() => setSelected(new Set())} className="font-semibold text-brand hover:underline">Clear</button></> : `${filtered.length} shown`}
            </span>
            <MenuButton label="Actions" heading={ticked.length ? `For ${ticked.length} selected` : `For all ${filtered.length} shown`} items={[
              { label: `Move up a level (${readyTargets.length})`, onSelect: moveUp, disabled: !readyTargets.length, hidden: !isManager },
              { label: `Reactivate (${inactiveTargets.length})`, onSelect: reactivate, disabled: !inactiveTargets.length, hidden: !isManager },
              { label: 'Update in a spreadsheet', onSelect: () => setUpdating(targets), disabled: !targets.length, hidden: !canRegister },
              { label: 'Print list', onSelect: () => handlePrint(targets), disabled: !targets.length },
              { label: `Print cards (${activeTargets.length})`, onSelect: () => printCards(activeTargets), disabled: !activeTargets.length },
            ]} />
          </div>
        </div>

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        <div className="data-table-wrap mt-2 hidden md:block">
          <div className="data-table-scroll relative max-h-[640px]">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input type="checkbox" aria-label={`Select all ${filtered.length} shown`} checked={allTicked} disabled={!filtered.length}
                      ref={(el) => { if (el) el.indeterminate = ticked.length > 0 && !allTicked; }}
                      onChange={(e) => tick(filtered.map((p) => p.id), e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
                  </th>
                  <SortHeader label="Participant" sortKey="full_name" sort={sort} onSort={toggle} defaultDirection="asc" className="px-3 py-2" />
                  <SortHeader label="Level" sortKey="current_level" sort={sort} onSort={toggle} className="px-3 py-2" />
                  <SortHeader label="This phase" sortKey="phase" sort={sort} onSort={toggle} className="px-3 py-2" />
                  <SortHeader label="Last attended" sortKey="last_attended_on" sort={sort} onSort={toggle} className="px-3 py-2" />
                  <SortHeader label="Registration" sortKey="registration" sort={sort} onSort={toggle} className="px-3 py-2" />
                  {hasScreening && <SortHeader label="Screening" sortKey="screening" sort={sort} onSort={toggle} className="px-3 py-2" />}
                  <SortHeader label="Status" sortKey="status" sort={sort} onSort={toggle} defaultDirection="asc" className="px-3 py-2" />
                  <th className="px-3 py-2"><span className="sr-only">Open</span></th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={columns}><LoadingState label="Loading participants…" /></td></tr>
                ) : filtered.length === 0 ? (
                  <tr><td colSpan={columns}><EmptyState title={participants.length ? 'No participants match these filters.' : 'No participants yet.'} /></td></tr>
                ) : pages.pageRows.map((p) => (
                  <tr key={p.id} className={`cursor-pointer hover:bg-[#f5f8fc] ${selected.has(p.id) ? 'bg-[#f5f8fc]' : ''}`} onClick={() => navigate(`/fit-for-duty/participants/${p.id}`)}>
                    <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" aria-label={`Select ${p.full_name}`} checked={selected.has(p.id)}
                        onChange={(e) => tick([p.id], e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
                    </td>
                    <td className="px-3 py-2">
                      <Link to={`/fit-for-duty/participants/${p.id}`} onClick={(e) => e.stopPropagation()} className="font-semibold text-gray-900 hover:text-brand hover:underline">{p.full_name}</Link>
                      <div className="text-xs text-gray-500"><span className="font-mono">{p.participant_code}</span>{[p.department_label, p.village].filter(Boolean).map((v) => ` · ${v}`).join('')}</div>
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
                      {seesPay && <div className="mt-0.5 text-xs tabular-nums text-gray-500">{p.current_level === 'LV0' ? 'No payment' : money(p.allowance)}</div>}
                    </td>
                    <td className="px-3 py-2"><PhaseSummary participant={p} /></td>
                    <td className="px-3 py-2">
                      <div className="tabular-nums text-gray-800">{formatDate(p.last_attended_on)}</div>
                      {p.status === 'active' && p.not_attending && <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-700"><AlertTriangle size={13} aria-hidden="true" />Not attending</span>}
                    </td>
                    <td className="w-56 whitespace-normal! px-3 py-2"><Registration participant={p} /></td>
                    {hasScreening && <td className="px-3 py-2"><Screening participant={p} /></td>}
                    <td className="w-44 px-3 py-2">
                      <ParticipantStatus participant={p} />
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
            <EmptyState title="No participants match these filters." />
          ) : pages.pageRows.map((p) => (
            <div key={p.id} className="relative">
            <input type="checkbox" aria-label={`Select ${p.full_name}`} checked={selected.has(p.id)}
              onChange={(e) => tick([p.id], e.target.checked)} className="absolute left-3.5 top-4 z-10 h-4 w-4 rounded border-gray-300" />
            <Link to={`/fit-for-duty/participants/${p.id}`} className={`block rounded-xl border bg-white p-3.5 pl-10 shadow-sm active:bg-gray-50 ${selected.has(p.id) ? 'border-brand' : 'border-gray-200'}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate font-semibold text-gray-900">{p.full_name}</h3>
                  <p className="mt-0.5 text-xs text-gray-500">{[p.participant_code, p.department_label, p.village].filter(Boolean).join(' · ')}</p>
                </div>
                <LevelBadge level={p.current_level} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 border-t border-gray-100 pt-2.5 text-xs">
                <div><span className="text-gray-500">This phase</span><PhaseSummary participant={p} /></div>
                <div><span className="text-gray-500">Last attended</span><div className="font-medium text-gray-800">{formatDate(p.last_attended_on)}</div>
                  {p.status === 'active' && p.not_attending && <span className="text-xs font-semibold text-amber-700">Not attending</span>}</div>
              </div>
              <div className="mt-3 border-t border-gray-100 pt-2.5">
                <ParticipantStatus participant={p} />
                {p.registration_missing.length > 0 && <div className="mt-1"><Registration participant={p} /></div>}
                {p.screening.total > 0 && !p.screening.complete && <p className="mt-1 text-xs font-semibold text-amber-700">Screening {screeningText(p.screening)}</p>}
              </div>
            </Link>
            </div>
          ))}
        </div>
        <Pager {...pages} />
      </section>

      {importing && canRegister && (
        <ParticipantImport participants={participants} onClose={() => setImporting(false)} onImported={(result) => {
          setImporting(false);
          const skipped = result.skippedRows.length ? ` Possible matches skipped on rows ${result.skippedRows.join(', ')}.` : '';
          addToast(`Imported ${result.created} active participant(s).${skipped}`, 'success');
          void load();
        }} />
      )}
      {updating && canRegister && (
        <ParticipantUpdateSheet participants={participants} shown={updating} onClose={() => setUpdating(null)} onUpdated={(result) => {
          setUpdating(null);
          addToast(`Updated ${result.updated} participant(s).`, 'success');
          done();
        }} />
      )}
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

/** Groups of participants who may be the same person. An officer opens each, or marks the group as different people. */
function PossibleDuplicates({ groups, onDismissed }: { groups: PublicHealthDuplicateGroup[]; onDismissed: (key: string) => void }) {
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [open, setOpen] = useState(false);
  const dismiss = async (group: PublicHealthDuplicateGroup) => {
    const names = group.participants.map((p) => p.full_name).join(', ');
    if (!(await confirm({ title: 'Not a duplicate?', message: `${names} are different people. They are not listed again unless someone else matches.`, confirmLabel: 'Not a duplicate' }))) return;
    try {
      await apiClient.post('/public-health/participants/duplicates/dismiss', { key: group.key });
      onDismissed(group.key);
    } catch (err) {
      addToast((err as Error)?.message || 'That did not work. Try again.', 'error');
    }
  };
  return (
    <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50/60">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-semibold text-amber-900">
        <Users size={16} aria-hidden="true" />
        {groups.length} possible duplicate{groups.length === 1 ? '' : 's'}
        <ChevronDown size={16} aria-hidden="true" className={`ml-auto transition ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <ul className="divide-y divide-gray-100 rounded-b-xl border-t border-amber-200 bg-white text-sm">
          {groups.map((group) => (
            <li key={group.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
              <span className="w-44 text-xs font-semibold text-gray-500">Same {group.reason}</span>
              <span className="flex min-w-0 flex-1 flex-wrap gap-x-5 gap-y-1">
                {group.participants.map((p) => (
                  <Link key={p.id} to={`/fit-for-duty/participants/${p.id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">
                    <span className="font-mono text-xs text-gray-500">{p.participant_code}</span> {p.full_name}
                    {p.status === 'inactive' && <span className="text-xs font-normal text-gray-500"> (inactive)</span>}
                  </Link>
                ))}
              </span>
              <button type="button" onClick={() => dismiss(group)} className="wellness-row-action">Not a duplicate</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ParticipantStatus({ participant }: { participant: PublicHealthParticipant }) {
  const reason = inactiveReason(participant);
  return (
    <div>
      <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${reason ? 'bg-gray-100 text-gray-700' : 'bg-emerald-50 text-emerald-700'}`}>{reason ? 'Inactive' : 'Active'}</span>
      {reason && <p className="mt-1 text-xs text-gray-600">{reason}</p>}
    </div>
  );
}

function Screening({ participant: { screening } }: { participant: PublicHealthParticipant }) {
  return <span className={`text-xs ${screening.complete ? 'text-gray-600' : 'font-semibold text-amber-700'}`}>{screeningText(screening)}</span>;
}

function Registration({ participant }: { participant: PublicHealthParticipant }) {
  const gap = registrationGap(participant);
  return gap
    ? <span className="inline-flex items-start gap-1 text-xs font-semibold text-amber-700"><AlertTriangle size={13} className="mt-px shrink-0" aria-hidden="true" />{gap}</span>
    : <span className="text-xs text-gray-600">Complete</span>;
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

function PhaseSummary({ participant: p }: { participant: PublicHealthParticipant }) {
  if (p.ready_level) {
    return <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-bold text-emerald-800 ring-1 ring-inset ring-emerald-200"><TrendingUp size={13} aria-hidden="true" />Ready for {p.ready_level}</span>;
  }
  return <AttendanceMeter tally={p.phase} onTrack={p.phase.on_track} label={`${p.full_name}: sessions attended this phase`} compact />;
}
