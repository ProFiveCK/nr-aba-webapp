import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, Ban, ClipboardList, Pencil, Printer, RefreshCw, TrendingUp } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { formatDate, todayIsoDate } from '../../lib/date';
import { formatBSB } from '../../lib/utils';
import {
  ABSENCE_TEXT, LEVEL_CHANGE_TEXT, METHOD_TEXT, PORTAL_TEXT, ageFrom, attendedText, inactiveReason, money, payRunStatus, percentText, phaseText,
  portalLink, registrationGap, screeningText, share, useFitForDutyAccess,
} from '../../features/public-health/format';
import { LevelBadge, ReasonDialog } from './fields';
import { AttendanceMeter, QrCode } from './charts';
import { LevelForm } from './LevelForm';
import { ParticipantForm } from './ParticipantForm';
import { printCards, printParticipantReport, printSignInSlip } from './printing';
import type {
  PublicHealthAbsence, PublicHealthParticipantRecord, PublicHealthPayment, PublicHealthPortalIssue, PublicHealthScreeningCheck,
  PublicHealthScreeningStatus,
} from '../../features/public-health/types';

type Dialog = 'level' | 'edit' | 'absence' | 'hold' | 'leave';

/**
 * One participant: where they stand (level, this phase, ready to move up),
 * how they got there (attendance, completed phases, level history), their
 * card, and the actions that move them on.
 */
export function ParticipantProfile() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const { isManager, canTakeAttendance, canRegister, canVerify, seesPay } = useFitForDutyAccess();
  const [record, setRecord] = useState<PublicHealthParticipantRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [issued, setIssued] = useState<PublicHealthPortalIssue | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [completing, setCompleting] = useState<PublicHealthScreeningCheck | null>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      setRecord(await apiClient.get<PublicHealthParticipantRecord>(`/public-health/participants/${id}`));
    } catch (err) {
      setError((err as Error)?.message || 'The participant could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading participant…" /></div>;
  if (error || !record) {
    return (
      <div className="app-panel space-y-3 p-6">
        <BackLink />
        <EmptyState title={error || 'Participant not found.'} />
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

  const reactivate = () => act(
    () => apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}`, { status: 'active' }),
    `${record.full_name} reactivated.`
  );
  const deleteParticipant = async () => {
    const confirmed = await confirm({
      title: 'Delete participant?',
      message: `Permanently delete ${record.full_name} (${record.participant_code})? Deletion is only available for participants without attendance or pay-run entries.`,
      confirmLabel: 'Delete participant',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      await apiClient.delete(`/public-health/participants/${record.id}/registration`);
      addToast('Participant deleted.', 'success');
      navigate('/fit-for-duty/participants', { replace: true });
    } catch (err) {
      addToast((err as Error)?.message || 'The participant could not be deleted.', 'error');
    } finally {
      setDeleting(false);
    }
  };
  const removeAbsence = async (absence: PublicHealthAbsence) => {
    if (!(await confirm({ title: 'Remove?', message: `${ABSENCE_TEXT[absence.kind]}, ${formatDate(absence.starts_on)} – ${formatDate(absence.ends_on)}. Sessions missed in it will count again.`, confirmLabel: 'Remove', tone: 'danger' }))) return;
    await act(() => apiClient.delete<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}/absences/${absence.id}`), 'Removed.');
  };
  const releaseHold = async () => {
    if (!(await confirm({ title: 'Release payment?', message: `${record.full_name} is paid again from the next pay run, drafts included.`, confirmLabel: 'Release' }))) return;
    await act(() => apiClient.delete<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}/payment-hold`), 'Payment released.');
  };
  const reissue = async () => {
    if (!(await confirm({ title: 'Replace card?', message: `${record.full_name} gets a new card code. The old card stops working.`, confirmLabel: 'Replace card', tone: 'danger' }))) return;
    await act(() => apiClient.post<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}/card`), 'New card issued. Print it.');
  };

  const issueSignIn = async () => {
    if (record.portal && !(await confirm({ title: 'Reset password?', message: `${record.full_name}'s password stops working and they are signed out. They get a new temporary password.`, confirmLabel: 'Reset password', tone: 'danger' }))) return;
    try {
      setIssued(await apiClient.post<PublicHealthPortalIssue>(`/public-health/participants/${record.id}/sign-in`));
      await load();
    } catch (err) {
      addToast((err as Error)?.message || 'The sign-in could not be set up.', 'error');
    }
  };

  const setScreening = (check: PublicHealthScreeningCheck, status: PublicHealthScreeningStatus, completedOn: string | null = null) => act(
    () => apiClient.put<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}/screening/${check.item_id}`, { status, completed_on: completedOn }),
    status === 'pending' ? `${check.name} set back to pending.` : `${check.name} recorded.`,
  );
  const undoScreening = async (check: PublicHealthScreeningCheck) => {
    if (await confirm({ title: 'Set back to pending?', message: `${check.name} for ${record.full_name} goes back to pending.`, confirmLabel: 'Set to pending' })) {
      await setScreening(check, 'pending');
    }
  };

  const age = ageFrom(record.date_of_birth);
  const phase = record.phase;
  const inactive = inactiveReason(record);
  const missing = registrationGap(record);

  return (
    <div className="space-y-5">
      <BackLink />

      <section className="app-panel p-5 sm:p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="wellness-section-title">{record.full_name}</h2>
              <span className="font-mono text-sm font-semibold text-gray-500">{record.participant_code}</span>
              <LevelBadge level={record.current_level} className="text-sm" />
              {record.status !== 'active' && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600">Inactive</span>}
            </div>
            <p className="mt-1 text-sm text-gray-600">
              {[
                record.department_label,
                record.village,
                age !== null ? `${age} years` : null,
                record.external_ref ? `Ref ${record.external_ref}` : null,
              ].filter(Boolean).join(' · ') || '—'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 lg:max-w-md lg:justify-end">
            {isManager && <button onClick={() => setDialog('level')} className="toolbar-button">Change level</button>}
            {isManager && !record.payment_hold && <button onClick={() => setDialog('hold')} className="toolbar-button">Hold payment</button>}
            {canRegister && <button onClick={() => setDialog('edit')} className="toolbar-button"><Pencil size={15} aria-hidden="true" />Edit details</button>}
            <button onClick={() => printParticipantReport(record, { showAllowance: seesPay })} className="toolbar-button"><Printer size={16} aria-hidden="true" />Print</button>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-gray-100 pt-4 text-sm sm:grid-cols-3 lg:grid-cols-6">
          <Fact label="Enrolled">{formatDate(record.enrolled_on)}</Fact>
          <Fact label="Registration">{missing ? 'Incomplete' : 'Complete'}</Fact>
          <Fact label={`At ${record.current_level} since`}>{formatDate(record.level_since)}</Fact>
          {seesPay && <Fact label="Allowance">{record.current_level === 'LV0' ? 'No payment' : `${money(record.allowance)} per fortnight`}</Fact>}
          <Fact label="Last attended">{formatDate(record.last_attended_on)}</Fact>
          <Fact label="Sessions attended">{record.sessions_attended_total}</Fact>
        </dl>
      </section>

      {seesPay && record.payment_hold && (
        <Banner tone="bad" icon={<Ban size={20} aria-hidden="true" />} title={`Payment held · ${record.payment_hold}`}
          detail={`Since ${formatDate(record.payment_held_on)}`}
          action={isManager && <button onClick={releaseHold} className="toolbar-button">Release</button>} />
      )}
      {record.ready_level && (
        <Banner tone="good" icon={<TrendingUp size={20} aria-hidden="true" />}
          title={`Ready for ${record.ready_level}`}
          action={isManager && <button onClick={() => setDialog('level')} className="toolbar-button wellness-primary">Move to {record.ready_level}</button>}
        />
      )}
      {inactive && (
        <Banner tone="neutral" title={`Inactive · ${record.withdrawal_reason || inactive}`}
          detail={record.withdrawn_on ? `Since ${formatDate(record.withdrawn_on)}` : undefined}
          action={isManager && <button onClick={reactivate} className="toolbar-button">Reactivate</button>} />
      )}
      {record.status === 'active' && record.not_attending && (
        <Banner tone="warn" icon={<AlertTriangle size={20} aria-hidden="true" />} title="No attendance in the last 2 weeks" />
      )}
      {missing && (
        <Banner tone="warn" icon={<ClipboardList size={20} aria-hidden="true" />} title="Registration incomplete" detail={missing}
          action={canRegister && <button onClick={() => setDialog('edit')} className="toolbar-button">Add details</button>}
        />
      )}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <div className="min-w-0 space-y-5 xl:col-span-2">
          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="This phase" detail={phaseText(phase)} />
            <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
              <AttendanceMeter tally={phase} onTrack={phase.on_track} label="Sessions attended this phase" />
              <div className="text-sm tabular-nums text-gray-700 sm:text-right">
                <p>{phase.earned} of {phase.available} points · needs {phase.percent}%</p>
                {phase.needed > 0 && <p className="font-semibold text-amber-800">{phase.needed} point{phase.needed === 1 ? '' : 's'} short</p>}
                {phase.excused > 0 && <p className="text-gray-500">{phase.excused} excused</p>}
              </div>
            </div>
            {record.phase_missed.length > 0 && (
              <p className="mt-3 text-sm text-amber-800">
                <span className="font-semibold">Missed:</span> {record.phase_missed.map((m) => `${m.programme} ${formatDate(m.held_on)}`).join(', ')}
              </p>
            )}
            {record.completed_phases.length > 0 && (
              <ul className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200 text-sm">
                {record.completed_phases.slice().reverse().map((p) => (
                  <li key={p.number} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
                    <span className="font-medium text-gray-900">Phase {p.number}</span>
                    <span className="text-gray-500">{formatDate(p.start)} – {formatDate(p.end)}</span>
                    <span className="tabular-nums text-gray-700">{attendedText(p)}</span>
                    <span className={`ml-auto text-xs font-semibold ${p.met ? 'text-emerald-700' : 'text-gray-500'}`}>{p.met ? 'Met' : 'Not met'}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {(record.screening_checks.length > 0 || isManager) && (
            <section className="app-panel p-5 sm:p-6">
              <SectionHead title="Screening" detail={screeningText(record.screening) ?? undefined} />
              {record.screening_checks.length === 0 ? (
                <p className="mt-3 text-sm text-gray-600">
                  No checklist yet. <Link to="/fit-for-duty/settings#screening" className="font-semibold text-brand hover:underline">Set it up</Link>
                </p>
              ) : (
                <ul className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200 text-sm">
                  {record.screening_checks.map((check) => (
                    <ScreeningRow key={check.item_id} check={check} canVerify={canVerify}
                      onComplete={() => setCompleting(check)} onNotApplicable={() => setScreening(check, 'not_applicable')} onUndo={() => undoScreening(check)} />
                  ))}
                </ul>
              )}
            </section>
          )}

          {(isManager || record.absences.length > 0) && (
            <section className="app-panel p-5 sm:p-6">
              <SectionHead title="Absences and exemptions"
                action={isManager && <button onClick={() => setDialog('absence')} className="wellness-row-action">Add</button>} />
              {!record.absences.length ? <p className="mt-3 text-sm text-gray-600">None.</p> : (
                <ul className="mt-3 divide-y divide-gray-100 rounded-xl border border-gray-200 text-sm">
                  {record.absences.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-start gap-x-4 gap-y-1 px-4 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-gray-900">{ABSENCE_TEXT[a.kind]} · {formatDate(a.starts_on)}{a.ends_on !== a.starts_on ? ` – ${formatDate(a.ends_on)}` : ''}</p>
                        {a.reason && <p className="break-words text-gray-700">{a.reason}</p>}
                        <p className="text-xs text-gray-500">Approved by {a.approved_by || '—'} · {formatDate(a.approved_at)}</p>
                      </div>
                      {isManager && <button onClick={() => removeAbsence(a)} className="text-xs font-semibold text-rose-700 hover:underline">Remove</button>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="Attendance" detail={[
              `${record.sessions_attended_total} session${record.sessions_attended_total === 1 ? '' : 's'}`,
              `${record.overall.earned} point${record.overall.earned === 1 ? '' : 's'}`,
              record.overall.available ? percentText(share(record.overall)) : null,
            ].filter(Boolean).join(' · ')} />
            {!record.attendance.length ? (
              <p className="mt-3 text-sm text-gray-600">None yet.</p>
            ) : (
              <div className="data-table-wrap mt-3">
                <div className="data-table-scroll relative max-h-[480px]">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th className="px-3 py-2">Date</th>
                        <th className="px-3 py-2">Programme</th>
                        <th className="px-3 py-2 text-right">Points</th>
                        <th className="px-3 py-2">Recorded</th>
                      </tr>
                    </thead>
                    <tbody>
                      {record.attendance.map((a) => (
                        <tr key={a.session_id}>
                          <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                            {canTakeAttendance
                              ? <Link to={`/fit-for-duty/sessions/${a.session_id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{formatDate(a.held_on)}</Link>
                              : <span className="font-medium text-gray-900">{formatDate(a.held_on)}</span>}
                          </td>
                          <td className="px-3 py-2">{a.programme}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{a.points}</td>
                          <td className="px-3 py-2 text-xs text-gray-600">
                            {METHOD_TEXT[a.method]}{a.recorded_by ? ` · ${a.recorded_by}` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {record.payments && (
            <section className="app-panel p-5 sm:p-6">
              <SectionHead title="Payments" />
              {!record.payments.length ? <p className="mt-3 text-sm text-gray-600">None yet.</p> : <Payments payments={record.payments} />}
            </section>
          )}
        </div>

        <div className="min-w-0 space-y-5">
          <section className="app-panel p-5">
            <SectionHead title="Card" />
            {record.card ? (
              <div className="mt-3 flex items-center gap-4">
                <QrCode text={record.card} className="h-28 w-28 shrink-0 rounded-lg border border-gray-200" />
                <div className="min-w-0">
                  <p className="font-mono text-sm font-semibold text-gray-900">{record.participant_code}</p>
                  <p className="text-xs text-gray-500">Issued {formatDate(record.card_issued_on)}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button onClick={() => printCards([record])} className="wellness-row-action"><Printer size={14} className="mr-1" aria-hidden="true" />Print card</button>
                    {isManager && <button onClick={reissue} className="wellness-row-action"><RefreshCw size={14} className="mr-1" aria-hidden="true" />Replace</button>}
                  </div>
                </div>
              </div>
            ) : <p className="mt-3 text-sm text-gray-600">No card.</p>}
          </section>

          <section className="app-panel p-5">
            <SectionHead title="Details" action={canRegister && <button onClick={() => setDialog('edit')} className="wellness-row-action">Edit</button>} />
            <dl className="mt-3 space-y-2.5 text-sm">
              <Row label="Date of birth">{record.date_of_birth ? `${formatDate(record.date_of_birth)}${age !== null ? ` (${age})` : ''}` : '—'}</Row>
              <Row label="Phone">{record.phone || '—'}</Row>
              {canRegister && <Row label="Email">{record.email || '—'}</Row>}
              <Row label="Job title">{record.job_title || '—'}</Row>
              <Row label="Emergency contact">
                {[record.emergency_contact_name, record.emergency_contact_phone].filter(Boolean).join(' · ') || record.emergency_contact || '—'}
              </Row>
              <Row label="Consent signed">{formatDate(record.consent_on)}</Row>
              {record.workplace && <Row label="Workplace">{record.workplace}</Row>}
              {isManager && (
                <Row label="Portal sign-in">
                  {record.portal ? (
                    <>
                      <span className={record.portal === 'active' ? 'text-gray-900' : 'font-semibold text-amber-700'}>{PORTAL_TEXT[record.portal]}</span>
                      {record.portal_last_login_at && <div className="text-xs text-gray-500">Last signed in {formatDate(record.portal_last_login_at)}</div>}
                    </>
                  ) : <span className="text-gray-500">Not set up</span>}
                  {record.status === 'active' && (
                    <button onClick={issueSignIn} className="mt-1 block text-xs font-semibold text-brand hover:underline">
                      {record.portal ? 'Reset password' : 'Set up sign-in'}
                    </button>
                  )}
                </Row>
              )}
              {canRegister && (
                <Row label="Bank account">
                  {record.bank_bsb || record.bank_account
                    ? <span className="font-mono">{record.bank_bsb ? formatBSB(record.bank_bsb) : '—'} {record.bank_account || '—'}</span>
                    : '—'}
                  {record.bank_account_name && <div className="text-xs text-gray-500">{record.bank_account_name}</div>}
                </Row>
              )}
            </dl>
            {isManager && (
              <div className="mt-4 flex flex-wrap gap-x-4 gap-y-2 border-t border-gray-100 pt-3">
                {record.status === 'active'
                  ? <button onClick={() => setDialog('leave')} className="text-xs font-semibold text-rose-700 hover:underline">Deactivate participant</button>
                  : <button onClick={reactivate} className="text-xs font-semibold text-brand hover:underline">Reactivate participant</button>}
                <button onClick={deleteParticipant} disabled={deleting} className="text-xs font-semibold text-rose-700 hover:underline disabled:opacity-50">
                  {deleting ? 'Deleting…' : 'Delete participant'}
                </button>
              </div>
            )}
          </section>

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

      {dialog === 'level' && <LevelForm participant={record} onSaved={setRecord} onClose={() => setDialog(null)} />}
      {dialog === 'edit' && <ParticipantForm participant={record} onSaved={setRecord} onClose={() => setDialog(null)} />}
      {dialog === 'hold' && (
        <ReasonDialog title="Hold payment" onClose={() => setDialog(null)} onSave={async (reason) => {
          setRecord(await apiClient.put<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}/payment-hold`, { reason }));
          setDialog(null);
          addToast('Payment held.', 'success');
        }} />
      )}
      {dialog === 'leave' && (
        <ReasonDialog title={`Deactivate ${record.full_name}`} onClose={() => setDialog(null)} onSave={async (reason) => {
          setRecord(await apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}`, { status: 'inactive', withdrawal_reason: reason }));
          setDialog(null);
          addToast(`${record.full_name} deactivated.`, 'success');
        }} />
      )}
      {dialog === 'absence' && (
        <AbsenceDialog onClose={() => setDialog(null)} onSave={async (absence) => {
          const updated = await apiClient.post<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}/absences`, absence);
          setRecord(updated);
          setDialog(null);
          addToast('Recorded.', 'success');
        }} />
      )}
      {completing && (
        <CompletedDialog check={completing} onClose={() => setCompleting(null)}
          onSave={async (on) => { await setScreening(completing, 'completed', on); setCompleting(null); }} />
      )}
      {issued && (
        <Modal title="Portal sign-in" description={record.full_name} onClose={() => setIssued(null)} closeLabel="Close" size="sm">
          <dl className="space-y-3 rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm">
            <div><dt className="text-xs font-bold uppercase tracking-wide text-gray-500">Participant ID</dt><dd className="font-mono text-lg font-bold">{issued.participant_code}</dd></div>
            <div><dt className="text-xs font-bold uppercase tracking-wide text-gray-500">Temporary password</dt><dd className="font-mono text-lg font-bold">{issued.temporary_password}</dd></div>
            <div><dt className="text-xs font-bold uppercase tracking-wide text-gray-500">Sign in at</dt><dd className="break-all">{portalLink()}</dd></div>
          </dl>
          <p className="mt-3 text-sm text-gray-600">Shown once only.</p>
          <ModalActions>
            <Button type="button" variant="secondary" onClick={() => printSignInSlip(record, issued.temporary_password, portalLink())}><Printer size={15} className="mr-1" aria-hidden="true" />Print slip</Button>
            <Button type="button" onClick={() => setIssued(null)}>Done</Button>
          </ModalActions>
        </Modal>
      )}
    </div>
  );
}

/** Why a pay run paid them nothing. */
function notPaidText(p: PublicHealthPayment) {
  if (p.hold_reason) return `Held: ${p.hold_reason}`;
  if (p.level === 'LV0') return 'LV0';
  return p.no_attendance ? 'No attendance' : 'Left out';
}

function Payments({ payments }: { payments: PublicHealthPayment[] }) {
  return (
    <div className="data-table-wrap mt-3">
      <div className="data-table-scroll relative max-h-[480px]">
        <table className="data-table">
          <thead>
            <tr>
              <th className="px-3 py-2">Pay date</th>
              <th className="px-3 py-2">Level</th>
              <th className="px-3 py-2 text-right">Amount</th>
              <th className="px-3 py-2">Pay run</th>
            </tr>
          </thead>
          <tbody>
            {payments.map((p) => {
              const status = payRunStatus(p);
              return (
                <tr key={p.period_id}>
                  <td className="whitespace-nowrap px-3 py-2 font-medium tabular-nums text-gray-900">{formatDate(p.paid_date)}</td>
                  <td className="px-3 py-2"><LevelBadge level={p.level} /></td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {p.pays > 0 ? money(p.pays) : <span className="text-gray-500">Not paid</span>}
                    {p.repayment > 0 && <div className="text-xs text-gray-600">incl. {money(p.repayment)} repayment</div>}
                    {p.pays === 0 && <div className="text-xs text-gray-500">{notPaidText(p)}</div>}
                    {p.returned_on && (
                      <div className="text-xs font-semibold text-rose-700">
                        Returned: {p.returned_reason} · {p.repaid_on ? `repaid ${formatDate(p.repaid_on)}` : 'to repay'}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${status.className}`}>{status.label}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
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

const SCREENING_TEXT: Record<PublicHealthScreeningStatus, string> = {
  completed: 'Completed',
  not_applicable: 'Not applicable',
  pending: 'Pending',
};

function ScreeningRow({ check, canVerify, onComplete, onNotApplicable, onUndo }: {
  check: PublicHealthScreeningCheck;
  canVerify: boolean;
  onComplete: () => void;
  onNotApplicable: () => void;
  onUndo: () => void;
}) {
  const pending = check.status === 'pending';
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
      <span className="min-w-40 flex-1 font-medium text-gray-900">{check.name}</span>
      <span className={pending ? 'font-semibold text-amber-700' : 'text-gray-800'}>
        {SCREENING_TEXT[check.status]}{check.completed_on && ` ${formatDate(check.completed_on)}`}
        {check.verified_by && <span className="block text-xs text-gray-500">{check.verified_by}</span>}
      </span>
      {canVerify && (
        <span className="flex gap-3">
          {pending ? (
            <>
              <button onClick={onComplete} className="wellness-row-action">Completed</button>
              <button onClick={onNotApplicable} className="wellness-row-action">Not applicable</button>
            </>
          ) : <button onClick={onUndo} className="wellness-row-action">Undo</button>}
        </span>
      )}
    </li>
  );
}

function CompletedDialog({ check, onSave, onClose }: {
  check: PublicHealthScreeningCheck;
  onSave: (completedOn: string) => Promise<void>;
  onClose: () => void;
}) {
  const [on, setOn] = useState(todayIsoDate());
  const [saving, setSaving] = useState(false);
  return (
    <Modal title={`${check.name} completed`} onClose={onClose} closeDisabled={saving} size="sm">
      <form onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try { await onSave(on); } finally { setSaving(false); }
      }}>
        <label className="block text-sm font-medium text-gray-700">
          Completed on
          <AustralianDateInput value={on} onChange={(e) => setOn(e.target.value)} max={todayIsoDate()} name="completed_on" className="wellness-input mt-1 w-full" />
        </label>
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={!on}>Save</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** An approved absence or medical exemption; the officer recording it approves it. */
function AbsenceDialog({ onSave, onClose }: {
  onSave: (absence: Pick<PublicHealthAbsence, 'kind' | 'starts_on' | 'ends_on' | 'reason'>) => Promise<void>;
  onClose: () => void;
}) {
  const [form, setForm] = useState({ kind: 'absence' as PublicHealthAbsence['kind'], starts_on: todayIsoDate(), ends_on: todayIsoDate(), reason: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((prev) => ({ ...prev, [key]: value }));
  const backwards = Boolean(form.starts_on && form.ends_on && form.ends_on < form.starts_on);
  return (
    <Modal title="Add absence or exemption" onClose={onClose} closeDisabled={saving} size="sm">
      <form className="space-y-4" onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        setError('');
        try {
          await onSave({ ...form, reason: form.reason.trim() });
        } catch (err) {
          setError((err as Error)?.message || 'It could not be recorded.');
        } finally {
          setSaving(false);
        }
      }}>
        <fieldset className="flex flex-wrap gap-4 text-sm text-gray-700">
          <legend className="sr-only">Type</legend>
          {(['absence', 'medical'] as const).map((kind) => (
            <label key={kind} className="flex items-center gap-2">
              <input type="radio" name="kind" checked={form.kind === kind} onChange={() => set('kind', kind)} />{ABSENCE_TEXT[kind]}
            </label>
          ))}
        </fieldset>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm font-medium text-gray-700">
            From
            <AustralianDateInput value={form.starts_on} onChange={(e) => set('starts_on', e.target.value)} name="starts_on" className="wellness-input mt-1 w-full" />
          </label>
          <label className="block text-sm font-medium text-gray-700">
            To
            <AustralianDateInput value={form.ends_on} onChange={(e) => set('ends_on', e.target.value)} name="ends_on" className="wellness-input mt-1 w-full" />
          </label>
        </div>
        {backwards && <p className="text-sm font-semibold text-rose-700">The last day is before the first.</p>}
        <label className="block text-sm font-medium text-gray-700">
          Reason
          <input value={form.reason} onChange={(e) => set('reason', e.target.value)} maxLength={200} className="wellness-input mt-1 w-full" />
        </label>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={!form.starts_on || !form.ends_on || backwards || !form.reason.trim()}>Save</Button>
        </ModalActions>
      </form>
    </Modal>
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

function Banner({ tone, icon, title, detail, action }: {
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  icon?: ReactNode;
  title: string;
  detail?: string;
  action?: ReactNode;
}) {
  const tones = {
    good: 'border-emerald-200 bg-emerald-50 text-emerald-900',
    warn: 'border-amber-200 bg-amber-50 text-amber-900',
    bad: 'border-rose-200 bg-rose-50 text-rose-900',
    neutral: 'border-gray-200 bg-gray-50 text-gray-800',
  };
  return (
    <div role="status" className={`flex flex-col gap-3 rounded-2xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between ${tones[tone]}`}>
      <div className="flex items-center gap-3">
        {icon && <span className="shrink-0">{icon}</span>}
        <div>
          <p className="font-semibold">{title}</p>
          {detail && <p className="mt-0.5 text-sm">{detail}</p>}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
