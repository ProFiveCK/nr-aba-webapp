import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Download, Printer, TrendingUp } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { EmptyState, LoadingState } from '../../components/Ui';
import { formatDate, todayIsoDate } from '../../lib/date';
import { LEVELS, matchesSearch, money, useFitForDutyAccess } from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { AttendanceMeter } from './charts';
import { printProgressReport } from './printing';
import type {
  PublicHealthParticipant, PublicHealthProgramme, PublicHealthSession, PublicHealthTier, PublicHealthTierCode,
} from '../../features/public-health/types';

const WEEKS = 8;

/** The Monday of the week a date falls in, as YYYY-MM-DD. */
function weekOf(date: string) {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const shortDate = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * How the programme is doing: who is where and what it costs each
 * fortnight, attendance by programme and week, who is ready to move up or has
 * stopped coming, and where everyone stands in their phase.
 */
export function Progress() {
  const { isManager } = useFitForDutyAccess();
  const [participants, setParticipants] = useState<PublicHealthParticipant[]>([]);
  const [programmes, setProgrammes] = useState<PublicHealthProgramme[]>([]);
  const [sessions, setSessions] = useState<PublicHealthSession[]>([]);
  const [tiers, setTiers] = useState<PublicHealthTier[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<'all' | PublicHealthTierCode>('all');
  const [department, setDepartment] = useState('all');
  const weeks = useMemo(() => {
    const last = weekOf(todayIsoDate());
    return Array.from({ length: WEEKS }, (_, i) => addDays(last, (i - WEEKS + 1) * 7));
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [people, progs, held, levels] = await Promise.all([
          apiClient.get<PublicHealthParticipant[]>('/public-health/participants'),
          apiClient.get<PublicHealthProgramme[]>('/public-health/programmes'),
          apiClient.get<PublicHealthSession[]>(`/public-health/sessions?from=${weeks[0]}`),
          isManager ? apiClient.get<PublicHealthTier[]>('/public-health/tiers') : Promise.resolve([]),
        ]);
        setParticipants(people || []);
        setProgrammes(progs || []);
        setSessions(held || []);
        setTiers(levels || []);
      } catch (err) {
        setError((err as Error)?.message || 'Progress could not be loaded.');
      } finally {
        setLoading(false);
      }
    })();
  }, [isManager, weeks]);

  const active = useMemo(() => participants.filter((p) => p.status === 'active'), [participants]);
  const departments = useMemo(() => [...new Set(active.map((p) => p.department_label).filter(Boolean) as string[])].sort(), [active]);
  const rows = useMemo(() => active.filter((p) =>
    (levelFilter === 'all' || p.current_level === levelFilter)
    && (department === 'all' || (p.department_label ?? '') === department)
    && matchesSearch(p, search)), [active, search, levelFilter, department]);
  const scope = [levelFilter !== 'all' ? levelFilter : 'All levels', department !== 'all' ? department : 'all departments', search ? `matching "${search}"` : ''].filter(Boolean).join(', ');

  // Attendance per programme per week; a session nobody came to is not shown.
  const byWeek = useMemo(() => {
    const table = new Map<string, Map<string, number>>();
    for (const s of sessions) {
      if (!s.attended) continue;
      if (!table.has(s.programme_id)) table.set(s.programme_id, new Map());
      const row = table.get(s.programme_id)!;
      row.set(weekOf(s.held_on), (row.get(weekOf(s.held_on)) ?? 0) + s.attended);
    }
    return table;
  }, [sessions]);
  const shownProgrammes = programmes.filter((p) => p.active || byWeek.has(p.id));

  const downloadCsv = () => {
    const quote = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Participant ID', 'Name', 'Department', 'Reference', 'Village', 'Level', 'Ready for', 'Enrolled', 'Phase', 'Phase start', 'Phase end',
      'Sessions held', 'Sessions attended', 'Points on offer', 'Points earned', 'Last attended', 'Sessions attended (all)', 'No attendance in 2 weeks',
      ...(isManager ? ['Allowance per fortnight'] : [])];
    const lines = rows.map((p) => [
      p.participant_code, p.full_name, p.department_label, p.external_ref, p.village, p.current_level, p.ready_level, p.enrolled_on, p.phase.number, p.phase.start, p.phase.end,
      p.phase.held, p.phase.attended, p.phase.available, p.phase.earned, p.last_attended_on, p.sessions_attended_total, p.not_attending ? 'Yes' : 'No',
      ...(isManager ? [p.allowance.toFixed(2)] : []),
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
  const away = active.filter((p) => p.not_attending);
  const cost = active.reduce((sum, p) => sum + p.allowance, 0);

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <h2 className="wellness-section-title">Programme progress</h2>
          <div className="flex flex-wrap gap-2 self-start">
            <button onClick={downloadCsv} className="toolbar-button"><Download size={16} aria-hidden="true" />Download CSV</button>
            <button onClick={() => printProgressReport(rows, programmes, { tiers, showAllowance: isManager, scope })} className="toolbar-button wellness-primary">
              <Printer size={16} aria-hidden="true" />Print report
            </button>
          </div>
        </div>

        <div className={`mt-5 grid grid-cols-2 gap-3 ${isManager ? 'lg:grid-cols-4' : 'lg:grid-cols-3'}`}>
          <Stat label="Active participants" value={String(active.length)} />
          <Stat label="Ready to move up" value={String(ready.length)} tone={ready.length ? 'text-emerald-700' : undefined} />
          <Stat label="No attendance in 2 weeks" value={String(away.length)} tone={away.length ? 'text-amber-700' : undefined} />
          {isManager && <Stat label="Allowance per fortnight" value={money(cost)} detail={`${money(cost * 26)} a year at current levels`} />}
        </div>
      </section>

      <section className="app-panel p-6">
        <h3 className="text-base font-semibold text-gray-900">Attendance by week</h3>
        {!shownProgrammes.length ? <p className="mt-3 text-sm text-gray-600">No programmes yet.</p> : (
          <div className="data-table-wrap mt-3">
            <div className="data-table-scroll relative">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="sticky left-0 z-10 bg-[#f3f6fa] px-3 py-2">Programme</th>
                    {weeks.map((w) => <th key={w} className="px-3 py-2 text-right">{shortDate(w)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {shownProgrammes.map((p) => (
                    <tr key={p.id}>
                      <td className="sticky left-0 bg-white px-3 py-2">
                        <Link to={`/fit-for-duty/programmes/${p.id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{p.name}</Link>
                      </td>
                      {weeks.map((w) => {
                        const n = byWeek.get(p.id)?.get(w);
                        return <td key={w} className={`px-3 py-2 text-right tabular-nums ${n ? 'text-gray-900' : 'text-gray-300'}`}>{n ?? '—'}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <section className="app-panel p-6">
          <h3 className="text-base font-semibold text-gray-900">By level</h3>
          <table className="mt-3 w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-wide text-gray-500">
              <tr><th className="py-1.5">Level</th><th className="py-1.5 text-right">People</th>{isManager && <th className="py-1.5 text-right">Per fortnight</th>}</tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {LEVELS.map((level) => {
                const people = active.filter((p) => p.current_level === level);
                return (
                  <tr key={level} className={people.length ? '' : 'text-gray-400'}>
                    <td className="py-2"><LevelBadge level={level} /></td>
                    <td className="py-2 text-right tabular-nums">{people.length}</td>
                    {isManager && <td className="py-2 text-right font-medium tabular-nums">{money(people.reduce((s, p) => s + p.allowance, 0))}</td>}
                  </tr>
                );
              })}
            </tbody>
            {isManager && (
              <tfoot className="border-t border-gray-300 font-semibold">
                <tr><td className="py-2">Total</td><td className="py-2 text-right tabular-nums">{active.length}</td><td className="py-2 text-right tabular-nums">{money(cost)}</td></tr>
              </tfoot>
            )}
          </table>
        </section>

        <PeopleList title="Ready to move up" icon={<TrendingUp size={18} className="text-emerald-700" aria-hidden="true" />} people={ready}
          right={(p) => <span className="flex items-center gap-1.5 text-sm"><LevelBadge level={p.current_level} /><span aria-hidden="true">→</span><span className="sr-only">to</span><LevelBadge level={p.ready_level!} /></span>} />
        <PeopleList title="No attendance in 2 weeks" icon={<AlertTriangle size={18} className="text-amber-700" aria-hidden="true" />} people={away}
          right={(p) => <span className="text-xs text-gray-500">Last {formatDate(p.last_attended_on)}</span>} />
      </div>

      <section className="app-panel p-6">
        <h3 className="text-base font-semibold text-gray-900">Participants</h3>
        <div className="wellness-filterbar">
          <input type="search" aria-label="Search participants" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search ID, name, department" className="wellness-input min-w-0 flex-1 sm:max-w-xs" />
          <select aria-label="Filter by level" value={levelFilter} onChange={(e) => setLevelFilter(e.target.value as typeof levelFilter)} className="wellness-input">
            <option value="all">All levels</option>
            {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          <select aria-label="Filter by department" value={department} onChange={(e) => setDepartment(e.target.value)} className="wellness-input max-w-56">
            <option value="all">All departments</option>
            {departments.map((d) => <option key={d} value={d}>{d}</option>)}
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
                    <th className="px-3 py-2">Participant</th>
                    <th className="px-3 py-2">Level</th>
                    <th className="px-3 py-2">Phase</th>
                    <th className="px-3 py-2">Sessions</th>
                    <th className="px-3 py-2 text-right">Points</th>
                    <th className="px-3 py-2">Last attended</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.id}>
                      <td className="px-3 py-2">
                        <Link to={`/fit-for-duty/participants/${p.id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{p.full_name}</Link>
                        <div className="text-xs text-gray-500"><span className="font-mono">{p.participant_code}</span>{p.department_label ? ` · ${p.department_label}` : ''}</div>
                      </td>
                      <td className="px-3 py-2"><LevelBadge level={p.current_level} />{p.ready_level && <div className="mt-0.5 text-xs font-semibold text-emerald-700">Ready for {p.ready_level}</div>}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-gray-600"><span className="font-semibold text-gray-800">{p.phase.number}</span> · to {formatDate(p.phase.end)}</td>
                      <td className="px-3 py-2"><AttendanceMeter tally={p.phase} onTrack={p.phase.on_track} label={`${p.full_name}: sessions this phase`} compact /></td>
                      <td className="px-3 py-2 text-right tabular-nums">{p.phase.earned} / {p.phase.available}</td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{formatDate(p.last_attended_on)}{p.not_attending && <div className="text-xs font-semibold text-amber-700">Not attending</div>}</td>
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

function PeopleList({ title, icon, people, right }: {
  title: string;
  icon: React.ReactNode;
  people: PublicHealthParticipant[];
  right: (p: PublicHealthParticipant) => React.ReactNode;
}) {
  return (
    <section className="app-panel p-6">
      <h3 className="flex items-center gap-2 text-base font-semibold text-gray-900">{icon}{title}</h3>
      {!people.length ? <p className="mt-3 text-sm text-gray-600">Nobody.</p> : (
        <ul className="mt-3 max-h-72 divide-y divide-gray-100 overflow-y-auto">
          {people.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 py-2">
              <Link to={`/fit-for-duty/participants/${p.id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{p.full_name}</Link>
              {right(p)}
            </li>
          ))}
        </ul>
      )}
    </section>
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
