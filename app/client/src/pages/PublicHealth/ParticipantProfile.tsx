import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, CreditCard, Pencil, Printer, RefreshCw, TrendingUp } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { formatBSB } from '../../lib/utils';
import {
  LEVEL_CHANGE_TEXT, METHOD_TEXT, PORTAL_TEXT, ageFrom, attendedText, inactiveParticipantDetails, money, phaseText, portalLink, useFitForDutyAccess,
} from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { AttendanceMeter, QrCode } from './charts';
import { LevelForm } from './LevelForm';
import { ParticipantForm } from './ParticipantForm';
import { printCards, printParticipantReport, printSignInSlip } from './printing';
import type { PublicHealthParticipantRecord, PublicHealthPortalIssue } from '../../features/public-health/types';

type Dialog = 'level' | 'edit';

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
  const { isManager } = useFitForDutyAccess();
  const [record, setRecord] = useState<PublicHealthParticipantRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [issued, setIssued] = useState<PublicHealthPortalIssue | null>(null);
  const [deleting, setDeleting] = useState(false);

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

  const setActive = async (active: boolean) => {
    if (!active && !(await confirm({ title: 'Deactivate participant?', message: `${record.full_name} will be left out of new pay runs and their card will stop working. They can be reactivated.`, confirmLabel: 'Deactivate', tone: 'danger' }))) return;
    await act(
      () => (active
        ? apiClient.patch<PublicHealthParticipantRecord>(`/public-health/participants/${record.id}`, { status: 'active' })
        : apiClient.delete(`/public-health/participants/${record.id}`)),
      active ? `${record.full_name} reactivated.` : `${record.full_name} deactivated.`
    );
  };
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

  const age = ageFrom(record.date_of_birth);
  const phase = record.phase;
  const inactive = inactiveParticipantDetails(record, isManager);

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
            {isManager && <button onClick={() => setDialog('edit')} className="toolbar-button"><Pencil size={15} aria-hidden="true" />Edit details</button>}
            <button onClick={() => printParticipantReport(record, { showAllowance: isManager })} className="toolbar-button"><Printer size={16} aria-hidden="true" />Print</button>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-gray-100 pt-4 text-sm sm:grid-cols-3 lg:grid-cols-5">
          <Fact label="Enrolled">{formatDate(record.enrolled_on)}</Fact>
          <Fact label={`At ${record.current_level} since`}>{formatDate(record.level_since)}</Fact>
          {isManager && <Fact label="Allowance">{record.current_level === 'LV0' ? 'No payment' : `${money(record.allowance)} per fortnight`}</Fact>}
          <Fact label="Last attended">{formatDate(record.last_attended_on)}</Fact>
          <Fact label="Sessions attended">{record.sessions_attended_total}</Fact>
        </dl>
      </section>

      {record.ready_level && (
        <Banner tone="good" icon={<TrendingUp size={20} aria-hidden="true" />}
          title={`Ready for ${record.ready_level}`}
          action={isManager && <button onClick={() => setDialog('level')} className="toolbar-button wellness-primary">Move to {record.ready_level}</button>}
        />
      )}
      {inactive && (
        <Banner tone="neutral" title={`Inactive · ${inactive.reason}`}
          detail={inactive.missing ? `Missing ${inactive.missing}` : undefined}
          action={isManager && <button onClick={() => setActive(true)} className="toolbar-button">Reactivate</button>} />
      )}
      {record.status === 'active' && record.not_attending && (
        <Banner tone="warn" icon={<AlertTriangle size={20} aria-hidden="true" />} title="No attendance in the last 2 weeks" />
      )}
      {isManager && !record.bank_ready && (
        <Banner tone="bad" icon={<CreditCard size={20} aria-hidden="true" />} title="Bank details incomplete"
          action={<button onClick={() => setDialog('edit')} className="toolbar-button">Add bank details</button>}
        />
      )}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <div className="min-w-0 space-y-5 xl:col-span-2">
          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="This phase" detail={phaseText(phase)} />
            <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
              <AttendanceMeter tally={phase} onTrack={phase.on_track} label="Sessions attended this phase" />
              <p className="text-sm tabular-nums text-gray-700">{phase.earned} of {phase.available} points</p>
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

          <section className="app-panel p-5 sm:p-6">
            <SectionHead title="Attendance" detail={`${record.sessions_attended_total} session${record.sessions_attended_total === 1 ? '' : 's'}`} />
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
                            <Link to={`/fit-for-duty/sessions/${a.session_id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{formatDate(a.held_on)}</Link>
                          </td>
                          <td className="px-3 py-2">{a.programme}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{a.points}</td>
                          <td className="px-3 py-2 text-xs text-gray-600">{METHOD_TEXT[a.method]}{a.recorded_by ? ` · ${a.recorded_by}` : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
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
            <SectionHead title="Details" action={isManager && <button onClick={() => setDialog('edit')} className="wellness-row-action">Edit</button>} />
            <dl className="mt-3 space-y-2.5 text-sm">
              <Row label="Date of birth">{record.date_of_birth ? `${formatDate(record.date_of_birth)}${age !== null ? ` (${age})` : ''}` : '—'}</Row>
              <Row label="Phone">{record.phone || '—'}</Row>
              {isManager && <Row label="Email">{record.email || '—'}</Row>}
              <Row label="Job title">{record.job_title || '—'}</Row>
              <Row label="Emergency contact">
                {[record.emergency_contact_name, record.emergency_contact_phone].filter(Boolean).join(' · ') || record.emergency_contact || '—'}
              </Row>
              <Row label="Consent signed">{record.consent_on ? formatDate(record.consent_on) : <span className="font-semibold text-amber-700">Not recorded</span>}</Row>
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
              {isManager && (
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
                  ? <button onClick={() => setActive(false)} className="text-xs font-semibold text-rose-700 hover:underline">Deactivate participant</button>
                  : <button onClick={() => setActive(true)} className="text-xs font-semibold text-brand hover:underline">Reactivate participant</button>}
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
