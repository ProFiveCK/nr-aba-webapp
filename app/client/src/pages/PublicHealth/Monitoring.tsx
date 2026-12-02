import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { Button, LoadingState } from '../../components/Ui';
import { INDICATORS, indicatorText, rateText, thisYear, useFitForDutyAccess } from '../../features/public-health/format';
import type { PublicHealthMonitoring } from '../../features/public-health/types';
import { apiClient } from '../../lib/api';
import { formatDate, isCalendarDate } from '../../lib/date';
import { TrendChart } from './charts';
import { Field, INPUT, LevelBadge } from './fields';

const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Monitoring and evaluation for a reporting period: the objectives against
 * their targets, retention, phases passed, departments and monthly trends.
 */
export function Monitoring() {
  const { isManager } = useFitForDutyAccess();
  const [period, setPeriod] = useState(thisYear);
  const [draft, setDraft] = useState(period);
  const [report, setReport] = useState<PublicHealthMonitoring | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    apiClient.get<PublicHealthMonitoring>(`/public-health/monitoring?${new URLSearchParams(period)}`, { signal: controller.signal })
      .then((r) => { if (!controller.signal.aborted) { setReport(r); setError(''); } })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError((err as Error).message || 'The report could not be loaded.'); });
    return () => controller.abort();
  }, [period]);

  const valid = isCalendarDate(draft.from) && isCalendarDate(draft.to) && draft.from <= draft.to;
  const t = report?.totals;

  return (
    <div className="space-y-5">
      <section className="app-panel p-5 sm:p-6">
        <h2 className="wellness-section-title">Monitoring</h2>
        <form className="mt-4 grid grid-cols-2 items-end gap-3 sm:flex sm:flex-wrap" onSubmit={(e) => {
          e.preventDefault();
          if (valid) { setReport(null); setPeriod({ ...draft }); }
        }}>
          <Field label="From" className="min-w-0 sm:w-44">
            <AustralianDateInput className={INPUT} required value={draft.from} max={draft.to} name="monitoring_from"
              onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
          </Field>
          <Field label="To" className="min-w-0 sm:w-44">
            <AustralianDateInput className={INPUT} required value={draft.to} min={draft.from} name="monitoring_to"
              onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
          </Field>
          <Button type="submit" className="justify-self-start" disabled={!valid} loading={!report && !error}>View report</Button>
        </form>
        {error && <p className="mt-4 text-sm text-rose-700" role="alert">{error}</p>}
        {!report && !error && <div className="mt-4"><LoadingState label="Loading report…" /></div>}
        {report && t && (
          <>
            <p className="mt-4 text-sm text-gray-600">{formatDate(report.from)} to {formatDate(report.to)}</p>
            <dl className="mt-2 grid grid-cols-2 gap-3 lg:grid-cols-4">
              {([
                ['Participants', t.participants], ['Participation', rateText(t.participation)],
                ['Attendance', rateText(t.attendance)], ['Retention', rateText(t.retention)],
                ['Withdrew', t.withdrew], ['Phases passed', `${t.passed} of ${t.phases}`],
                ['Moved up', t.moved_up], ['Sessions held', t.sessions],
              ] as [string, ReactNode][]).map(([label, value]) => (
                <div className="wellness-stat" key={label}>
                  <dt className="wellness-stat-label">{label}</dt>
                  <dd className="wellness-stat-value text-brand">{value}</dd>
                </div>
              ))}
            </dl>
          </>
        )}
      </section>

      {report && (
        <>
          <Panel title="Objectives">
            {report.objectives.length ? (
              <Table head={['Objective', 'Measured by', 'Target', 'Actual', '']} minWidth={560}>
                {report.objectives.map((o) => (
                  <tr key={o.id}>
                    <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900">{o.objective}</th>
                    <td className="px-3 py-2 text-right">{INDICATORS[o.indicator].label}</td>
                    <Num>{indicatorText(o.indicator, o.target)}</Num>
                    <Num>{indicatorText(o.indicator, o.actual)}</Num>
                    <td className="px-3 py-2 text-right">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${o.met ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : 'bg-amber-50 text-amber-900 ring-amber-200'}`}>
                        {o.met ? 'Met' : 'Not met'}
                      </span>
                    </td>
                  </tr>
                ))}
              </Table>
            ) : (
              <p className="text-sm text-gray-600">
                No objectives set.{isManager && <> <Link to="/fit-for-duty/settings#objectives" className="font-semibold text-brand hover:underline">Set objectives</Link></>}
              </p>
            )}
          </Panel>

          <Panel title="Participation and attendance by month">
            <TrendChart months={report.months} />
            <Table head={['Month', 'Participants', 'Attended', 'Participation', 'Attendance', 'Sessions held']} minWidth={560} className="mt-5">
              {report.months.map((m) => (
                <tr key={m.month}>
                  <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900">{monthName(m.month)}</th>
                  <Num>{m.participants}</Num><Num>{m.attended}</Num>
                  <Num>{rateText(m.participation)}</Num><Num>{rateText(m.attendance)}</Num><Num>{m.sessions}</Num>
                </tr>
              ))}
            </Table>
          </Panel>

          <Panel title="Phases by level">
            <Table head={['Level', 'Phases completed', 'Passed', 'Pass rate', 'Moved up']} minWidth={480}>
              {report.levels.map((l) => (
                <tr key={l.level}>
                  <th scope="row" className="px-3 py-2 text-left"><LevelBadge level={l.level} /></th>
                  <Num>{l.phases}</Num><Num>{l.passed}</Num><Num>{rateText(l.pass_rate)}</Num><Num>{l.moved_up}</Num>
                </tr>
              ))}
            </Table>
          </Panel>

          <Panel title="By department">
            <Table head={['Department', 'Participants', 'Participation', 'Attendance', 'Withdrew', 'Retention', 'Phases passed', 'Moved up']} minWidth={760}>
              {report.departments.map((d) => (
                <tr key={d.department_code ?? 'none'}>
                  <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900">
                    {d.department_code ? [d.department_code, d.department_name].filter(Boolean).join(' · ') : 'Unassigned department'}
                  </th>
                  <Num>{d.participants}</Num><Num>{rateText(d.participation)}</Num><Num>{rateText(d.attendance)}</Num>
                  <Num>{d.withdrew}</Num><Num>{rateText(d.retention)}</Num><Num>{`${d.passed} of ${d.phases}`}</Num><Num>{d.moved_up}</Num>
                </tr>
              ))}
            </Table>
          </Panel>
        </>
      )}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="app-panel p-5 sm:p-6">
      <h3 className="mb-4 text-lg font-semibold text-gray-900">{title}</h3>
      {children}
    </section>
  );
}

function Table({ head, minWidth, className = '', children }: { head: string[]; minWidth: number; className?: string; children: ReactNode }) {
  return (
    <div className={`data-table-wrap ${className}`}>
      <div className="data-table-scroll">
        <table className="data-table w-full!" style={{ minWidth }}>
          <thead>
            <tr>
              {head.map((h, i) => <th key={h || i} className={`px-3 py-2 ${i ? 'text-right' : ''}`}>{h || <span className="sr-only">Result</span>}</th>)}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
    </div>
  );
}

const Num = ({ children }: { children: ReactNode }) => <td className="px-3 py-2 text-right tabular-nums">{children}</td>;
