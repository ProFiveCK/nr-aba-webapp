import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, CalendarClock, ClipboardPlus, CreditCard, Pencil, Printer, Target, TrendingUp,
} from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { EmptyState, LoadingState } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { formatBSB } from '../../lib/utils';
import {
  LEVEL_CHANGE_TEXT, ageFrom, change, formatNumber, formatValue, goalText, healthyRangeText, kpiByCode, money, rangeFlag, useFitForDutyAccess,
} from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { GoalMeter, Sparkline } from './charts';
import { CheckInForm } from './CheckInForm';
import { GoalForm } from './GoalForm';
import { LevelForm } from './LevelForm';
import { ParticipantForm } from './ParticipantForm';
import { printParticipantReport } from './printing';
import type {
  PublicHealthAssessment, PublicHealthGoal, PublicHealthKpi, PublicHealthParticipantRecord,
} from '../../features/public-health/types';

type Dialog =
  | { kind: 'checkin'; assessment?: PublicHealthAssessment }
  | { kind: 'goal' }
  | { kind: 'level' }
  | { kind: 'edit' };

/**
 * One participant: where they stand (level, goals, latest results), how they
 * got there (check-ins and level history), and the actions that move them on.
 */
export function ParticipantProfile() {
  const { id = '' } = useParams();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const { isManager, canRecord } = useFitForDutyAccess();
  const [record, setRecord] = useState<PublicHealthParticipantRecord | null>(null);
  const [kpis, setKpis] = useState<PublicHealthKpi[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [participant, measures] = await Promise.all([
        apiClient.get<PublicHealthParticipantRecord>(`/public-health/participants/${id}`),
        apiClient.get<PublicHealthKpi[]>('/public-health/kpis'),
      ]);
      setRecord(participant);
      setKpis(measures || []);
    } catch (err) {
      setError((err as Error)?.message || 'The participant could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const byCode = useMemo(() => kpiByCode(kpis), [kpis]);

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading participant…" /></div>;
  if (error || !record) {
    return (
      <div className="app-panel space-y-3 p-6">
        <BackLink />
        <EmptyState title={error || 'Participant not found.'} detail="They may have been removed, or the link is out of date." />
      </div>
    );
  }

  const act = async (work: () => Promise<PublicHealthParticipantRecord | void>, done: string) => {
    try {
      const updated = await work();
      if (updated) setRecord(updated);
      else await load();
      addToast(done, 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'That did not work. Try again.', 'error');
    }
  };

  const withdrawGoal = async (goal: PublicHealthGoal) => {
    const kpi = byCode.get(goal.kpi_code);
    if (!(await confirm({ title: 'Withdraw goal?', message: `Withdraw the ${kpi?.label ?? goal.kpi_code} goal (${goalText(goal, kpi)}) toward ${goal.target_level}? It stays in the record as withdrawn.`, confirmLabel: 'Withdraw', tone: 'danger' }))) return;
    await act(() => apiClient.patch(`/public-health/goals/${goal.id}`, { status: 'withdrawn' }), 'Goal withdrawn.');
  };
  const deleteCheckIn = async (a: PublicHealthAssessment) => {
    if (!(await confirm({ title: 'Delete check-in?', message: `Delete the check-in of ${formatDate(a.assessed_on)} and all its measurements? Use this only for a check-in entered by mistake. The deletion is kept in the audit log.`, confirmLabel: 'Delete check-in', tone: 'danger' }))) return;
    await act(() => apiClient.delete(`/public-health/assessments/${a.id}`), 'Check-in deleted.');
  };
  const setActive = async (active: boolean) => {
    if (!active && !(await confirm({ title: 'Deactivate participant?', message: `${record.full_name} will be left out of new pay runs. Their health record is kept, and they can be reactivated.`, confirmLabel: 'Deactivate', tone: 'danger' }))) return;
    await act(
      () => (active
        ? apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}`, { status: 'active' })
        : apiClient.delete(`/public-health/participants/${record.id}`)),
      active ? `${record.full_name} reactivated.` : `${record.full_name} deactivated.`
    );
  };

  const age = ageFrom(record.date_of_birth);
  const openGoals = record.all_goals.filter((g) => g.status === 'open');
  const closedGoals = record.all_goals.filter((g) => g.status !== 'open');
  const goalLevels = [...new Set(openGoals.map((g) => g.target_level))];
  const measured = kpis.filter((kpi) => record.latest[kpi.code]);
  const historyColumns = kpis.filter((kpi) => record.assessments.some((a) => a.values[kpi.code] !== undefined));
  const ascending = [...record.assessments].reverse();

  return (
    <div className="space-y-5">
      <BackLink />

      {/* Who and where they stand */}
      <section className="app-panel p-5 sm:p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="wellness-section-title">{record.full_name}</h2>
              <LevelBadge level={record.current_level} className="text-sm" />
              {record.status !== 'active' && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600">Inactive</span>}
            </div>
            <p className="mt-1 text-sm text-gray-600">
              {[
                age !== null ? `${age} years` : null,
                record.sex ? record.sex[0].toUpperCase() + record.sex.slice(1) : null,
                record.village,
                record.workplace,
                record.external_ref ? `Ref ${record.external_ref}` : null,
              ].filter(Boolean).join(' · ') || 'No personal details recorded'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 lg:max-w-md lg:justify-end">
            {canRecord && record.status === 'active' && (
              <button onClick={() => setDialog({ kind: 'checkin' })} className="toolbar-button wellness-primary"><ClipboardPlus size={16} aria-hidden="true" />Record check-in</button>
            )}
            {canRecord && record.status === 'active' && record.current_level !== 'LV3' && (
              <button onClick={() => setDialog({ kind: 'goal' })} className="toolbar-button"><Target size={16} aria-hidden="true" />Set goal</button>
            )}
            {isManager && <button onClick={() => setDialog({ kind: 'level' })} className="toolbar-button">Change level</button>}
            {isManager && <button onClick={() => setDialog({ kind: 'edit' })} className="toolbar-button"><Pencil size={15} aria-hidden="true" />Edit details</button>}
            <button onClick={() => printParticipantReport(record, kpis, { showAllowance: isManager })} className="toolbar-button"><Printer size={16} aria-hidden="true" />Print</button>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-gray-100 pt-4 text-sm sm:grid-cols-3 lg:grid-cols-5">
              <Fact label="Enrolled">{formatDate(record.enrolled_on)}</Fact>
              <Fact label={`At ${record.current_level} since`}>{formatDate(record.level_since)}</Fact>
              {isManager && <Fact label="Allowance">{record.current_level === 'LV0' ? 'No payment' : `${money(record.allowance)} per fortnight`}</Fact>}
              <Fact label="Last check-in">{formatDate(record.last_assessed_on)}</Fact>
              <Fact label="Next check-in">
                {record.next_due_on ? formatDate(record.next_due_on) : '—'}
                {record.check_in_status === 'overdue' && <span className="ml-1.5 inline-flex items-center gap-1 text-xs font-semibold text-amber-700"><CalendarClock size={13} aria-hidden="true" />Overdue</span>}
              </Fact>
        </dl>
      </section>

      {record.ready_level && (
        <Banner tone="good" icon={<TrendingUp size={20} aria-hidden="true" />}
          title={`Ready to move up to ${record.ready_level}`}
          action={isManager && <button onClick={() => setDialog({ kind: 'level' })} className="toolbar-button wellness-primary">Move to {record.ready_level}</button>}
        >
          Every goal toward {record.ready_level} is met. {isManager ? 'Confirm the move to change their allowance from the next pay run.' : 'A Fit for Duty officer can now move them up.'}
        </Banner>
      )}
      {record.status !== 'active' && (
        <Banner tone="neutral" title="Inactive" action={isManager && <button onClick={() => setActive(true)} className="toolbar-button">Reactivate</button>}>
          Not included in new pay runs. Their health record is kept.
        </Banner>
      )}
      {record.status === 'active' && record.check_in_status === 'none' && (
        <Banner tone="warn" icon={<ClipboardPlus size={20} aria-hidden="true" />} title="No check-in yet"
          action={canRecord && <button onClick={() => setDialog({ kind: 'checkin' })} className="toolbar-button wellness-primary">Record first check-in</button>}
        >
          The first check-in sets the baseline that goals and progress are measured from.
        </Banner>
      )}
      {isManager && !record.bank_ready && (
        <Banner tone="bad" icon={<CreditCard size={20} aria-hidden="true" />} title="Bank details incomplete"
          action={<button onClick={() => setDialog({ kind: 'edit' })} className="toolbar-button">Add bank details</button>}
        >
          The allowance cannot be paid by ABA until the BSB and a 5 to 9 digit account number are recorded.
        </Banner>
      )}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <div className="min-w-0 space-y-5 xl:col-span-2">
          {/* Goals */}
          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="Goals" detail={openGoals.length ? `${record.goals_met} of ${record.goals_open} met` : undefined}
              action={canRecord && record.status === 'active' && record.current_level !== 'LV3' && <button onClick={() => setDialog({ kind: 'goal' })} className="wellness-row-action">Set goal</button>} />
            {!openGoals.length ? (
              <p className="mt-3 text-sm text-gray-600">
                {record.current_level === 'LV3' ? 'At the top level. No goals to set.' : `No open goals. Set the goals that will move ${record.full_name} up to the next level.`}
              </p>
            ) : goalLevels.map((level) => {
              const goals = openGoals.filter((g) => g.target_level === level);
              return (
                <div key={level} className="mt-4">
                  <h4 className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-gray-500">
                    Toward <LevelBadge level={level} /> <span className="font-semibold normal-case tracking-normal">{goals.filter((g) => g.met).length} of {goals.length} met</span>
                  </h4>
                  <ul className="mt-2 divide-y divide-gray-100 rounded-xl border border-gray-200">
                    {goals.map((goal) => {
                      const kpi = byCode.get(goal.kpi_code);
                      return (
                        <li key={goal.id} className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_14rem] sm:items-center">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-gray-900">{kpi?.label ?? goal.kpi_code} <span className="font-normal text-gray-600">{goalText(goal, kpi)}</span></p>
                            <p className="mt-0.5 text-xs text-gray-500">
                              {kpi && goal.baseline_value !== null ? `Started at ${formatValue(kpi, goal.baseline_value)}` : 'No baseline'}
                              {kpi && goal.latest_value !== null ? ` · now ${formatValue(kpi, goal.latest_value)} (${formatDate(goal.latest_on)})` : ' · not measured since the goal was set'}
                              {goal.due_on ? ` · aim by ${formatDate(goal.due_on)}` : ''}
                            </p>
                            {goal.notes && <p className="mt-1 text-xs italic text-gray-600">{goal.notes}</p>}
                          </div>
                          <div className="flex items-center gap-3">
                            <div className="flex-1"><GoalMeter progress={goal.progress} met={goal.met} label={`${kpi?.label ?? goal.kpi_code} goal progress`} /></div>
                            {canRecord && <button onClick={() => withdrawGoal(goal)} className="text-xs font-semibold text-gray-500 hover:text-rose-700" aria-label={`Withdraw ${kpi?.label ?? ''} goal`}>Withdraw</button>}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
            {closedGoals.length > 0 && (
              <details className="mt-4 text-sm">
                <summary className="cursor-pointer font-semibold text-gray-700">Past goals ({closedGoals.length})</summary>
                <ul className="mt-2 space-y-1.5">
                  {closedGoals.map((goal) => {
                    const kpi = byCode.get(goal.kpi_code);
                    return (
                      <li key={goal.id} className="flex flex-wrap items-center gap-2 text-gray-700">
                        <LevelBadge level={goal.target_level} />
                        <span>{kpi?.label ?? goal.kpi_code} {goalText(goal, kpi)}</span>
                        <span className={`text-xs font-semibold ${goal.status === 'achieved' ? 'text-emerald-700' : 'text-gray-500'}`}>
                          {goal.status === 'achieved' ? 'Achieved' : 'Withdrawn'} {formatDate(goal.closed_on)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </details>
            )}
          </section>

          {/* Latest results */}
          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="Latest results" detail={measured.length ? 'Change is since the first check-in' : undefined} />
            {!measured.length ? (
              <p className="mt-3 text-sm text-gray-600">No measurements yet.</p>
            ) : (
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {measured.map((kpi) => {
                  const last = record.latest[kpi.code];
                  const first = record.baseline[kpi.code];
                  const moved = first && first.assessed_on !== last.assessed_on ? change(kpi, first.value, last.value) : null;
                  const flag = rangeFlag(kpi, last.value);
                  const points = ascending.filter((a) => a.values[kpi.code] !== undefined).map((a) => ({ date: a.assessed_on, value: a.values[kpi.code] }));
                  return (
                    <div key={kpi.code} className="rounded-xl border border-gray-200 p-3.5">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-bold uppercase tracking-wide text-gray-500">{kpi.label}</p>
                        <p className="text-xs text-gray-400">{formatDate(last.assessed_on)}</p>
                      </div>
                      <div className="mt-1 flex items-end justify-between gap-2">
                        <p className="min-w-0 text-2xl font-bold tabular-nums text-gray-900">{formatNumber(kpi, last.value)}<span className="ml-1 text-sm font-medium text-gray-500">{kpi.unit}</span></p>
                        <Sparkline kpi={kpi} points={points} />
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        {moved && moved.delta !== 0 ? (
                          <span className={`inline-flex items-center gap-0.5 font-semibold ${moved.better === null ? 'text-gray-600' : moved.better ? 'text-emerald-700' : 'text-rose-700'}`}>
                            {moved.delta < 0 ? <ArrowDown size={13} aria-hidden="true" /> : <ArrowUp size={13} aria-hidden="true" />}
                            {moved.text}{moved.better !== null && <span className="font-normal">&nbsp;{moved.better ? 'better' : 'worse'}</span>}
                          </span>
                        ) : <span className="text-gray-500">{first && first.assessed_on !== last.assessed_on ? 'No change' : 'First reading'}</span>}
                        {flag && <span className="inline-flex items-center gap-0.5 font-semibold text-amber-700"><AlertTriangle size={12} aria-hidden="true" />{flag === 'above' ? 'Above' : 'Below'} healthy range</span>}
                        {!flag && healthyRangeText(kpi) && <span className="text-gray-500">Healthy {healthyRangeText(kpi)}</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Check-in history */}
          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="Check-in history" detail={`${record.assessment_count} check-in${record.assessment_count === 1 ? '' : 's'}`} />
            {!record.assessments.length ? (
              <p className="mt-3 text-sm text-gray-600">No check-ins recorded.</p>
            ) : (
              <div className="data-table-wrap mt-3">
                <div className="data-table-scroll relative">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th className="px-3 py-2">Date</th>
                        {historyColumns.map((kpi) => (
                          <th key={kpi.code} className="min-w-[4.5rem] max-w-[7.5rem] whitespace-normal! px-3 py-2 text-right align-bottom leading-tight">{kpi.label}{kpi.unit && <div className="text-[10px] font-medium normal-case text-gray-400">{kpi.unit}</div>}</th>
                        ))}
                        <th className="px-3 py-2">Measured by</th>
                        <th className="px-3 py-2">Notes</th>
                        {canRecord && <th className="px-3 py-2"><span className="sr-only">Actions</span></th>}
                      </tr>
                    </thead>
                    <tbody>
                      {record.assessments.map((a) => (
                        <tr key={a.id}>
                          <td className="whitespace-nowrap px-3 py-2 font-medium text-gray-900">{formatDate(a.assessed_on)}</td>
                          {historyColumns.map((kpi) => {
                            const value = a.values[kpi.code];
                            const flag = rangeFlag(kpi, value);
                            return (
                              <td key={kpi.code} className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                                {value === undefined ? <span className="text-gray-300">—</span> : formatNumber(kpi, value)}
                                {flag && <span className="ml-1 text-amber-700" title={`${flag === 'above' ? 'Above' : 'Below'} healthy range`}>{flag === 'above' ? '▲' : '▼'}<span className="sr-only">{flag} healthy range</span></span>}
                              </td>
                            );
                          })}
                          <td className="px-3 py-2 text-gray-700">{a.assessor || '—'}</td>
                          <td className="max-w-xs px-3 py-2 text-xs text-gray-600">{a.notes || ''}</td>
                          {canRecord && (
                            <td className="whitespace-nowrap px-3 py-2 text-right">
                              <button onClick={() => setDialog({ kind: 'checkin', assessment: a })} className="wellness-row-action">Correct</button>
                              <button onClick={() => deleteCheckIn(a)} className="wellness-row-action ml-1 text-rose-700">Delete</button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {historyColumns.some((kpi) => kpi.healthy_min !== null || kpi.healthy_max !== null) && (
              <p className="mt-2 text-xs text-gray-500">▲ above or ▼ below the healthy range set in Settings.</p>
            )}
          </section>
        </div>

        <div className="min-w-0 space-y-5">
          {/* Details */}
          <section className="app-panel p-5">
            <SectionHead title="Details" action={isManager && <button onClick={() => setDialog({ kind: 'edit' })} className="wellness-row-action">Edit</button>} />
            <dl className="mt-3 space-y-2.5 text-sm">
              <Row label="Date of birth">{record.date_of_birth ? `${formatDate(record.date_of_birth)}${age !== null ? ` (${age})` : ''}` : '—'}</Row>
              <Row label="Phone">{record.phone || '—'}</Row>
              <Row label="Emergency contact">{record.emergency_contact || '—'}</Row>
              <Row label="Consent signed">{record.consent_on ? formatDate(record.consent_on) : <span className="font-semibold text-amber-700">Not recorded</span>}</Row>
              {isManager && (
                <Row label="Bank account">
                  {record.bank_bsb || record.bank_account
                    ? <span className="font-mono">{record.bank_bsb ? formatBSB(record.bank_bsb) : '—'} {record.bank_account || '—'}</span>
                    : '—'}
                  {record.bank_account_name && <div className="text-xs text-gray-500">{record.bank_account_name}</div>}
                </Row>
              )}
            </dl>
            {record.health_notes && (
              <div className="mt-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                <p className="text-xs font-bold uppercase tracking-wide">Health notes</p>
                <p className="mt-1 whitespace-pre-wrap">{record.health_notes}</p>
              </div>
            )}
            {isManager && (
              <div className="mt-4 border-t border-gray-100 pt-3">
                {record.status === 'active'
                  ? <button onClick={() => setActive(false)} className="text-xs font-semibold text-rose-700 hover:underline">Deactivate participant</button>
                  : <button onClick={() => setActive(true)} className="text-xs font-semibold text-brand hover:underline">Reactivate participant</button>}
              </div>
            )}
          </section>

          {/* Level history */}
          <section className="app-panel p-5">
            <SectionHead title="Level history" />
            <ol className="mt-3 space-y-3 border-l-2 border-gray-200 pl-4">
              {record.level_history.map((l) => (
                <li key={l.id} className="relative">
                  <span className={`absolute -left-[1.4rem] top-1 h-2.5 w-2.5 rounded-full ring-2 ring-white ${l.effective_to ? 'bg-gray-300' : 'bg-brand'}`} aria-hidden="true" />
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <LevelBadge level={l.level} />
                    <span className="font-semibold text-gray-800">{LEVEL_CHANGE_TEXT[l.reason ?? ''] ?? l.reason}</span>
                    <span className="text-xs text-gray-500">{formatDate(l.effective_from)}{l.effective_to ? ` – ${formatDate(l.effective_to)}` : ' – now'}</span>
                  </div>
                  {l.notes && <p className="mt-0.5 text-xs text-gray-600">{l.notes}</p>}
                  {l.changed_by && <p className="text-xs text-gray-400">by {l.changed_by}</p>}
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>

      {dialog?.kind === 'checkin' && (
        <CheckInForm participant={record} kpis={kpis} assessment={dialog.assessment ?? null} onSaved={setRecord} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'goal' && <GoalForm participant={record} kpis={kpis} onSaved={setRecord} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'level' && <LevelForm participant={record} onSaved={setRecord} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'edit' && <ParticipantForm participant={record} onSaved={setRecord} onClose={() => setDialog(null)} />}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/fit-for-duty/participants" className="inline-flex items-center gap-1.5 text-sm font-medium text-brand hover:underline">
      <ArrowLeft size={16} aria-hidden="true" />All participants
    </Link>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-[11px] font-bold uppercase tracking-wide text-gray-500">{label}</dt>
      <dd className="font-medium tabular-nums text-gray-900">{children}</dd>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-2">
      <dt className="text-gray-500">{label}</dt>
      <dd className="text-gray-900">{children}</dd>
    </div>
  );
}

function SectionHead({ title, detail, action }: { title: string; detail?: string; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-baseline gap-2">
        <h3 className="text-base font-semibold text-gray-900">{title}</h3>
        {detail && <span className="text-xs text-gray-500">{detail}</span>}
      </div>
      {action}
    </div>
  );
}

function Banner({ tone, icon, title, action, children }: {
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  icon?: ReactNode;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const tones = {
    good: 'border-emerald-200 bg-emerald-50 text-emerald-900',
    warn: 'border-amber-200 bg-amber-50 text-amber-900',
    bad: 'border-rose-200 bg-rose-50 text-rose-900',
    neutral: 'border-gray-200 bg-gray-50 text-gray-800',
  };
  return (
    <div role="status" className={`flex flex-col gap-3 rounded-2xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between ${tones[tone]}`}>
      <div className="flex items-start gap-3">
        {icon && <span className="mt-0.5 shrink-0">{icon}</span>}
        <div>
          <p className="font-semibold">{title}</p>
          <p className="text-sm opacity-90">{children}</p>
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
