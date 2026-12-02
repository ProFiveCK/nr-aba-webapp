import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ChevronRight, ScanLine } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { formatDate, todayIsoDate } from '../../lib/date';
import { averageText, useFitForDutyAccess } from '../../features/public-health/format';
import { Field, INPUT } from './fields';
import { ProgrammeForm } from './Programmes';
import type { PublicHealthProgramme, PublicHealthSession } from '../../features/public-health/types';

/** One programme: its sessions, newest first, each opening its register. */
export function ProgrammeDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { addToast } = useToast();
  const { isManager, canTakeAttendance } = useFitForDutyAccess();
  const [programme, setProgramme] = useState<PublicHealthProgramme | null>(null);
  const [sessions, setSessions] = useState<PublicHealthSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [pastSession, setPastSession] = useState(false);

  const load = useCallback(async () => {
    try {
      const [p, s] = await Promise.all([
        apiClient.get<PublicHealthProgramme>(`/public-health/programmes/${id}`),
        apiClient.get<PublicHealthSession[]>(`/public-health/sessions?programme_id=${id}&to=${todayIsoDate()}`),
      ]);
      setProgramme(p);
      setSessions(s || []);
    } catch (err) {
      setError((err as Error)?.message || 'The programme could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const open = async (heldOn: string, scan: boolean) => {
    try {
      const session = await apiClient.post<PublicHealthSession>('/public-health/sessions', { programme_id: id, held_on: heldOn });
      navigate(`/fit-for-duty/sessions/${session.id}${scan ? '?scan=1' : ''}`);
    } catch (err) {
      addToast((err as Error)?.message || 'The session could not be opened.', 'error');
    }
  };

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading programme…" /></div>;
  if (error || !programme) return <div className="app-panel space-y-3 p-6"><BackLink /><EmptyState title={error || 'Programme not found.'} /></div>;

  return (
    <div className="space-y-5">
      <BackLink />
      <section className="app-panel p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="wellness-section-title">{programme.name}</h2>
              {!programme.active && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600">Ended</span>}
            </div>
            <p className="mt-1 text-sm text-gray-600">
              {[programme.category, programme.schedule, programme.location, `${programme.points} point${programme.points === 1 ? '' : 's'} per session`,
                programme.checkout ? 'Check-out' : null].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {canTakeAttendance && programme.active && <button onClick={() => open(todayIsoDate(), true)} className="toolbar-button wellness-primary"><ScanLine size={16} aria-hidden="true" />Scan cards today</button>}
            {canTakeAttendance && programme.active && <button onClick={() => setPastSession(true)} className="toolbar-button">Record a past session</button>}
            {isManager && <button onClick={() => setEditing(true)} className="toolbar-button">Edit</button>}
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-3 gap-x-6 gap-y-3 border-t border-gray-100 pt-4 text-sm sm:max-w-lg">
          <div><dt className="text-[11px] font-bold uppercase tracking-wide text-gray-500">Sessions</dt><dd className="font-medium tabular-nums">{programme.sessions_held}</dd></div>
          <div><dt className="text-[11px] font-bold uppercase tracking-wide text-gray-500">Average</dt><dd className="font-medium tabular-nums">{averageText(programme)}</dd></div>
          <div><dt className="text-[11px] font-bold uppercase tracking-wide text-gray-500">Last held</dt><dd className="font-medium tabular-nums">{formatDate(programme.last_held_on)}</dd></div>
        </dl>
      </section>

      <section className="app-panel p-5 sm:p-6">
        <h3 className="text-base font-semibold text-gray-900">Sessions</h3>
        {!sessions.length ? <p className="mt-3 text-sm text-gray-600">No sessions yet.</p> : (
          <ul className="mt-3 divide-y divide-gray-100 rounded-xl border border-gray-200">
            {sessions.map((s) => (
              <li key={s.id}>
                {s.cancelled_at ? (
                  <div className="flex items-center gap-3 px-4 py-3">
                    <span className="w-28 font-medium tabular-nums text-gray-400 line-through">{formatDate(s.held_on)}</span>
                    <span className="text-sm text-rose-700">Cancelled · {s.cancel_reason}</span>
                  </div>
                ) : canTakeAttendance ? (
                  <Link to={`/fit-for-duty/sessions/${s.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-[#f5f8fc]">
                    <span className="w-28 font-medium tabular-nums text-gray-900">{formatDate(s.held_on)}</span>
                    <span className={`text-sm tabular-nums ${s.attended ? 'text-gray-700' : 'text-gray-400'}`}>{s.attended} attended</span>
                    <ChevronRight size={18} className="ml-auto text-gray-400" aria-hidden="true" />
                  </Link>
                ) : (
                  <div className="flex items-center gap-3 px-4 py-3">
                    <span className="w-28 font-medium tabular-nums text-gray-900">{formatDate(s.held_on)}</span>
                    <span className={`text-sm tabular-nums ${s.attended ? 'text-gray-700' : 'text-gray-400'}`}>{s.attended} attended</span>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {editing && <ProgrammeForm programme={programme} onSaved={(p) => { setProgramme(p); setEditing(false); }} onClose={() => setEditing(false)} />}
      {pastSession && <PastSessionForm onOpen={(date) => open(date, false)} onClose={() => setPastSession(false)} />}
    </div>
  );
}

function PastSessionForm({ onOpen, onClose }: { onOpen: (date: string) => void; onClose: () => void }) {
  const [date, setDate] = useState(todayIsoDate());
  return (
    <Modal title="Record a past session" onClose={onClose} closeLabel="Close" size="sm">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (date) onOpen(date); }}>
        <Field label="Date">
          <AustralianDateInput value={date} onChange={(e) => setDate(e.target.value)} className={INPUT} max={todayIsoDate()} name="held_on" />
        </Field>
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={!date}>Open register</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function BackLink() {
  return (
    <Link to="/fit-for-duty/programmes" className="inline-flex items-center gap-1.5 text-sm font-medium text-brand hover:underline">
      <ArrowLeft size={16} aria-hidden="true" />All programmes
    </Link>
  );
}
