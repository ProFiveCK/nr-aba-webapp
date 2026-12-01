import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { LEVELS, useFitForDutyAccess } from '../../features/public-health/format';
import type { PublicHealthTierCode } from '../../features/public-health/types';
import { apiClient } from '../../lib/api';
import { formatDate, isCalendarDate } from '../../lib/date';
import { Field, INPUT, LevelBadge } from './fields';

type ReportingPeriod = { from: string; to: string };

interface Department {
  department_code: string | null;
  department_name: string | null;
  registered: number;
  attended: number;
  check_ins: number;
  target: number | null;
  /** Active participants in the department today. */
  active: number;
}

/** Where the programme stands today, whatever the period. Screening is null until there is a checklist. */
interface ProgrammeToday {
  target: number;
  registered: number;
  active: number;
  inactive: number;
  registration_complete: number;
  registration_incomplete: number;
  screened: number | null;
  screening_pending: number | null;
  by_level: Record<PublicHealthTierCode, number>;
}

interface MonthRow {
  month: string;
  registered: number;
  attended: number;
  sessions: number;
  check_ins: number;
}

interface DashboardReport extends ReportingPeriod {
  today: ProgrammeToday;
  totals: { registered: number; attended: number; check_ins: number; sessions: number };
  departments: Department[];
  months: MonthRow[];
}

const percentOf = (part: number, whole: number) => (whole > 0 ? Math.round((100 * part) / whole) : null);

function monthName(month: string) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1, 1)).toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function defaultPeriod(): ReportingPeriod {
  const year = new Intl.DateTimeFormat('en', { timeZone: 'Pacific/Nauru', year: 'numeric' }).format(new Date());
  return { from: year + '-01-01', to: year + '-12-31' };
}

function departmentName(department: Department) {
  if (!department.department_code) return 'Unassigned department';
  return [department.department_code, department.department_name].filter(Boolean).join(' · ');
}

export function Dashboard() {
  const { isManager } = useFitForDutyAccess();
  const [period, setPeriod] = useState(defaultPeriod);
  const [draft, setDraft] = useState(period);
  const [result, setResult] = useState<{ report: DashboardReport; error?: never } | { error: string; report?: never } | null>(null);
  const [departmentSearch, setDepartmentSearch] = useState('');
  const [editing, setEditing] = useState<Department | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(period);
    apiClient.get<DashboardReport>('/public-health/dashboard?' + params, { signal: controller.signal })
      .then((report) => { if (!controller.signal.aborted) setResult({ report }); })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setResult({ error: (err as Error).message || 'The dashboard could not be loaded.' });
      });
    return () => controller.abort();
  }, [period]);

  const refresh = (dates: ReportingPeriod) => {
    setResult(null);
    setPeriod({ ...dates });
  };
  const validPeriod = isCalendarDate(draft.from) && isCalendarDate(draft.to) && draft.from <= draft.to;
  const report = result?.report;
  const search = departmentSearch.trim().toLowerCase();
  const departments = report?.departments.filter((d) => departmentName(d).toLowerCase().includes(search)) ?? [];

  return (
    <div className="space-y-5">
      <section className="app-panel p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="wellness-section-title">Programme dashboard</h2>
          <Link to="/fit-for-duty/progress" className="toolbar-button">View attendance progress</Link>
        </div>
        {report && <Today today={report.today} />}
        <h3 className="mt-6 border-t border-gray-100 pt-5 text-lg font-semibold text-gray-900">Reporting period</h3>
        <form className="mt-3 grid grid-cols-2 items-end gap-3 sm:flex sm:flex-wrap" onSubmit={(event) => {
          event.preventDefault();
          if (validPeriod) refresh(draft);
        }}>
          <Field label="From" className="min-w-0 sm:w-44">
            <AustralianDateInput className={INPUT} required value={draft.from} max={draft.to} name="report_from"
              onChange={(event) => setDraft({ ...draft, from: event.target.value })} />
          </Field>
          <Field label="To" className="min-w-0 sm:w-44">
            <AustralianDateInput className={INPUT} required value={draft.to} min={draft.from} name="report_to"
              onChange={(event) => setDraft({ ...draft, to: event.target.value })} />
          </Field>
          <Button type="submit" className="justify-self-start" disabled={!validPeriod} loading={result === null}>View report</Button>
        </form>
        {result?.error && <p className="mt-4 text-sm text-rose-700" role="alert">{result.error}</p>}
        {!result && <div className="mt-4"><LoadingState label="Loading dashboard…" /></div>}
        {report && (
          <>
            <p className="mt-4 text-sm text-gray-600">
              {formatDate(report.from)} to {formatDate(report.to)}
            </p>
            <dl className="mt-2 grid grid-cols-2 gap-3 lg:grid-cols-4">
              {[
                ['Registered', report.totals.registered], ['People attended', report.totals.attended],
                ['Sessions held', report.totals.sessions], ['Check-ins', report.totals.check_ins],
              ].map(([label, count]) => (
                <div className="wellness-stat" key={label}>
                  <dt className="wellness-stat-label">{label}</dt>
                  <dd className="wellness-stat-value text-brand">{count}</dd>
                </div>
              ))}
            </dl>
          </>
        )}
      </section>

      {report && (
        <section className="app-panel p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-900">By department</h3>
              <p className="mt-1 text-sm text-gray-600">
                Active is today. Registrations use enrolment dates, attendance uses session dates, and the attendance rate is people attended out of active.
              </p>
            </div>
            <input type="search" className="wellness-input w-full max-w-xs" placeholder="Search departments"
              aria-label="Search departments" value={departmentSearch} onChange={(event) => setDepartmentSearch(event.target.value)} />
          </div>
          {departments.length ? (
            <div className="data-table-wrap mt-4">
              <div className="data-table-scroll">
                <table className="data-table w-full! min-w-[560px]">
                  <thead>
                    <tr>
                      <th className="px-3 py-2">Department</th>
                      <th className="px-3 py-2 text-right">Active</th>
                      <th className="px-3 py-2 text-right">Registered</th>
                      <th className="px-3 py-2 text-right">Attended</th>
                      <th className="px-3 py-2 text-right">Attendance rate</th>
                      <th className="px-3 py-2 text-right">Check-ins</th>
                      <th className="px-3 py-2 text-right">Target</th>
                      <th className="px-3 py-2 text-right">Target reached</th>
                      {isManager && <th className="px-3 py-2"><span className="sr-only">Actions</span></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {departments.map((department) => {
                      const percent = department.target && department.target > 0
                        ? Math.round(100 * department.registered / department.target) : null;
                      const name = departmentName(department);
                      return (
                        <tr key={department.department_code ?? 'unassigned'}>
                          <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900">{name}</th>
                          <td className="px-3 py-2 text-right tabular-nums">{department.active}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{department.registered}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{department.attended}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{rateText(department.attended, department.active)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{department.check_ins}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{department.target ?? '—'}</td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {percent === null ? '—' : (
                              <span className="inline-flex items-center gap-2">
                                <progress max={100} value={Math.min(percent, 100)} aria-label={name + ' registration target'}
                                  className="hidden h-2 w-16 accent-brand lg:block" />
                                {percent}%
                              </span>
                            )}
                          </td>
                          {isManager && <td className="px-3 py-2 text-right">
                            {department.department_code && (
                              <button className="wellness-row-action whitespace-nowrap" onClick={() => setEditing(department)}
                                aria-label={(department.target === null ? 'Set' : 'Edit') + ' target for ' + name}>
                                {department.target === null ? 'Set target' : 'Edit target'}
                              </button>
                            )}
                          </td>}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : <div className="mt-4"><EmptyState title="No departments to show." /></div>}
        </section>
      )}

      {report && report.months.length > 0 && (
        <section className="app-panel p-5 sm:p-6">
          <h3 className="text-lg font-semibold text-gray-900">By month</h3>
          <div className="data-table-wrap mt-4">
            <div className="data-table-scroll">
              <table className="data-table w-full! min-w-[480px]">
                <thead>
                  <tr>
                    <th className="px-3 py-2">Month</th>
                    <th className="px-3 py-2 text-right">Registered</th>
                    <th className="px-3 py-2 text-right">People attended</th>
                    <th className="px-3 py-2 text-right">Sessions held</th>
                    <th className="px-3 py-2 text-right">Check-ins</th>
                  </tr>
                </thead>
                <tbody>
                  {report.months.map((m) => (
                    <tr key={m.month}>
                      <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900">{monthName(m.month)}</th>
                      <td className="px-3 py-2 text-right tabular-nums">{m.registered}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{m.attended}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{m.sessions}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{m.check_ins}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {isManager && editing && report && (
        <TargetForm department={editing} period={{ from: report.from, to: report.to }}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(period); }} />
      )}
    </div>
  );
}

const rateText = (part: number, whole: number) => {
  const percent = percentOf(part, whole);
  return percent === null ? '—' : `${percent}%`;
};

/** Today's standing: registered against the expected total, active, complete registrations, screening and levels. */
function Today({ today }: { today: ProgrammeToday }) {
  const reached = percentOf(today.registered, today.target) ?? 0;
  const tiles: [string, string | number, string][] = [
    ['Registered', today.registered, `of ${today.target} expected · ${reached}%`],
    ['Active', today.active, `${today.inactive} inactive`],
    ['Registration complete', today.registration_complete, `${today.registration_incomplete} incomplete`],
    ['Screened', today.screened ?? '—', today.screening_pending === null ? 'No checklist yet' : `${today.screening_pending} pending`],
  ];
  return (
    <div className="mt-4">
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {tiles.map(([label, value, detail]) => (
          <div className="wellness-stat" key={label}>
            <dt className="wellness-stat-label">{label}</dt>
            <dd className="wellness-stat-value text-brand">{value}</dd>
            <dd className="mt-0.5 text-xs text-gray-500">{detail}</dd>
            {label === 'Registered' && (
              <dd><progress max={100} value={Math.min(reached, 100)} aria-label="Registered of expected" className="mt-1.5 h-1.5 w-full accent-brand" /></dd>
            )}
          </div>
        ))}
      </dl>
      <dl className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-700">
        <dt className="text-xs font-semibold uppercase tracking-wide text-gray-500">Active by level</dt>
        {LEVELS.map((level) => (
          <dd key={level} className="inline-flex items-center gap-1.5"><LevelBadge level={level} /><span className="tabular-nums">{today.by_level[level]}</span></dd>
        ))}
      </dl>
    </div>
  );
}

function TargetForm({ department, period, onSaved, onClose }: {
  department: Department;
  period: ReportingPeriod;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(String(department.target ?? ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const target = value === '' ? null : Number(value);
  const valid = target === null || (Number.isInteger(target) && target >= 0 && target <= 2147483647);
  const save = async () => {
    if (!valid) return;
    setSaving(true);
    setError('');
    try {
      await apiClient.put('/public-health/dashboard/targets/' + department.department_code, { ...period, target });
      onSaved();
    } catch (err) {
      setError((err as Error).message || 'The target could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Registration target" description={departmentName(department) + ' · ' + formatDate(period.from) + ' to ' + formatDate(period.to)}
      onClose={onClose} closeDisabled={saving} size="sm">
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <Field label="Target for this period" hint="Leave blank to clear the target.">
          <input className={INPUT} type="number" min={0} max={2147483647} step={1}
            value={value} onChange={(event) => setValue(event.target.value)} disabled={saving} />
        </Field>
        {error && <p role="alert" className="mt-3 text-sm text-rose-700">{error}</p>}
        <ModalActions>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={!valid || target === department.target} loading={saving}>Save target</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
