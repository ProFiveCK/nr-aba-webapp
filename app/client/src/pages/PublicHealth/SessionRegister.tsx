import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, Camera, CameraOff, Check, Printer, TrendingUp, X } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { EmptyState, LoadingState } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { METHOD_TEXT, attendedText, looksLikeCard, matchesSearch } from '../../features/public-health/format';
import { LevelBadge } from './fields';
import { ParticipantSelectionDialog } from './ParticipantSelectionDialog';
import { prepareSound, signal, useQrScanner } from './scanner';
import { printRegister } from './printing';
import type { PublicHealthParticipant, PublicHealthScanResult, PublicHealthSession } from '../../features/public-health/types';

type Result = { tone: 'good' | 'warn' | 'bad'; title: string; detail?: string; ready?: string | null };
type BulkAttendanceResult = { recorded: number; already: number; unavailable: number; session: PublicHealthSession };

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });

/**
 * A session's register: scan cards with the camera (or a handheld scanner),
 * add someone by name, take off a mistake, and print it.
 */
export function SessionRegister() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const scanning = params.get('scan') === '1';
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [session, setSession] = useState<PublicHealthSession | null>(null);
  const [people, setPeople] = useState<PublicHealthParticipant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [text, setText] = useState('');
  const [paperOpen, setPaperOpen] = useState(false);
  const busy = useRef(false);
  const last = useRef({ code: '', at: 0 });

  useEffect(() => {
    Promise.all([
      apiClient.get<PublicHealthSession>(`/public-health/sessions/${id}`),
      apiClient.get<PublicHealthParticipant[]>('/public-health/participants'),
    ])
      .then(([s, p]) => { setSession(s); setPeople((p || []).filter((x) => x.status === 'active')); })
      .catch((err) => setError((err as Error)?.message || 'The session could not be loaded.'))
      .finally(() => setLoading(false));
  }, [id]);

  const record = useCallback(async (body: { card: string } | { participant_id: string }) => {
    if (busy.current || paperOpen) return;
    busy.current = true;
    try {
      const r = await apiClient.post<PublicHealthScanResult>(`/public-health/sessions/${id}/attendance`, body);
      setSession(r.session);
      const p = r.participant;
      setResult({
        tone: r.result === 'recorded' ? 'good' : 'warn',
        title: r.result === 'recorded' ? p.full_name : `${p.full_name} is already in`,
        detail: `${p.participant_code} · ${p.current_level} · Phase ${p.phase.number}: ${attendedText(p.phase)}${r.recorded_at ? ` · in at ${timeOf(r.recorded_at)}` : ''}`,
        ready: p.ready_level,
      });
      signal(r.result === 'recorded');
      setText('');
    } catch (err) {
      setResult({ tone: 'bad', title: (err as Error)?.message || 'Not recorded.' });
      signal(false);
    } finally {
      busy.current = false;
    }
  }, [id, paperOpen]);

  // The camera sees the same card for several frames: one reading per card every few seconds.
  const onCode = useCallback((code: string) => {
    if (paperOpen) return;
    const now = Date.now();
    if (code === last.current.code && now - last.current.at < 4000) return;
    last.current = { code, at: now };
    record({ card: code });
  }, [paperOpen, record]);
  const { videoRef, state: camera } = useQrScanner(onCode, scanning && !paperOpen);

  // A handheld scanner types the code and Enter. Caught here when no field has focus.
  useEffect(() => {
    if (paperOpen) return;
    let buffer = '';
    let lastKey = 0;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      const now = Date.now();
      if (now - lastKey > 100) buffer = '';
      lastKey = now;
      if (e.key === 'Enter') {
        if (buffer.length >= 8) onCode(buffer);
        buffer = '';
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCode, paperOpen]);

  const present = useMemo(() => new Set(session?.attendance?.map((a) => a.participant_id)), [session]);
  const matches = useMemo(() => {
    if (text.trim().length < 2 || looksLikeCard(text)) return [];
    return people.filter((p) => matchesSearch(p, text)).slice(0, 6);
  }, [people, text]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    prepareSound();
    if (looksLikeCard(text)) record({ card: text.trim() });
    else if (matches.length === 1) record({ participant_id: matches[0].id });
  };

  const remove = async (participantId: string, name: string) => {
    if (!(await confirm({ title: 'Take off the register?', message: `${name} will no longer be recorded at this session.`, confirmLabel: 'Take off', tone: 'danger' }))) return;
    try {
      setSession(await apiClient.delete<PublicHealthSession>(`/public-health/sessions/${id}/attendance/${participantId}`));
    } catch (err) {
      addToast((err as Error)?.message || 'That did not work.', 'error');
    }
  };

  const deleteSession = async () => {
    if (!session || !(await confirm({ title: 'Delete session?', message: `Delete the empty ${session.programme} session of ${formatDate(session.held_on)}?`, confirmLabel: 'Delete', tone: 'danger' }))) return;
    try {
      await apiClient.delete(`/public-health/sessions/${id}`);
      navigate(`/fit-for-duty/programmes/${session.programme_id}`);
    } catch (err) {
      addToast((err as Error)?.message || 'The session could not be deleted.', 'error');
    }
  };

  const setScanning = (on: boolean) => {
    if (on) prepareSound();
    setParams(on ? { scan: '1' } : {}, { replace: true });
  };

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading session…" /></div>;
  if (error || !session) return <div className="app-panel space-y-3 p-6"><BackLink /><EmptyState title={error || 'Session not found.'} /></div>;

  const attendance = session.attendance ?? [];
  const available = people.filter(({ id }) => !present.has(id));

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <BackLink programmeId={session.programme_id} />
      <section className="app-panel p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="wellness-section-title truncate">{session.programme}</h2>
            <p className="mt-0.5 text-sm text-gray-600">{formatDate(session.held_on)}{session.location ? ` · ${session.location}` : ''}</p>
          </div>
          <div className="shrink-0 text-right">
            <div className="text-3xl font-bold tabular-nums text-gray-900">{session.attended}</div>
            <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">in</div>
          </div>
        </div>

        {scanning && (
          <div className="relative mt-4 overflow-hidden rounded-xl bg-gray-900">
            <video ref={videoRef} muted playsInline className="aspect-[4/3] w-full object-cover" />
            {camera === 'on' && <div className="pointer-events-none absolute inset-[18%] rounded-2xl border-4 border-white/80" aria-hidden="true" />}
            {camera !== 'on' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-4 text-center text-sm text-white">
                {camera === 'starting' && 'Starting camera…'}
                {camera === 'blocked' && <><CameraOff size={22} aria-hidden="true" /><span className="font-semibold">Camera blocked</span><span className="text-white/70">Allow it in the browser, or type the card code.</span></>}
                {camera === 'unavailable' && <><CameraOff size={22} aria-hidden="true" /><span className="font-semibold">No camera</span><span className="text-white/70">Type the card code or use a scanner.</span></>}
              </div>
            )}
          </div>
        )}

        {result && (
          <div role="status" aria-live="polite" className={`mt-4 flex items-start gap-3 rounded-xl px-4 py-3 ${result.tone === 'good' ? 'bg-emerald-600 text-white' : result.tone === 'warn' ? 'bg-amber-100 text-amber-950' : 'bg-rose-600 text-white'}`}>
            <span className="mt-0.5 shrink-0">{result.tone === 'good' ? <Check size={24} aria-hidden="true" /> : result.tone === 'warn' ? <AlertTriangle size={22} aria-hidden="true" /> : <X size={24} aria-hidden="true" />}</span>
            <div className="min-w-0">
              <p className="text-lg font-bold leading-tight">{result.title}</p>
              {result.detail && <p className="mt-0.5 text-sm opacity-90">{result.detail}</p>}
              {result.ready && <p className="mt-1 inline-flex items-center gap-1 text-sm font-semibold"><TrendingUp size={15} aria-hidden="true" />Ready for {result.ready}</p>}
            </div>
          </div>
        )}

        <form onSubmit={submit} className="relative mt-4 flex gap-2">
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Name, ID or card code"
            placeholder="Name or ID"
            autoComplete="off"
            className="wellness-input min-w-0 flex-1"
          />
          <button type="submit" className="toolbar-button" disabled={!looksLikeCard(text) && matches.length !== 1}>Add</button>
          <button type="button" onClick={() => setScanning(!scanning)} className={`toolbar-button ${scanning ? '' : 'wellness-primary'}`}>
            {scanning ? <><CameraOff size={16} aria-hidden="true" />Stop</> : <><Camera size={16} aria-hidden="true" />Scan</>}
          </button>
          {matches.length > 0 && (
            <ul className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl border border-gray-200 bg-white shadow-lg">
              {matches.map((p) => (
                <li key={p.id}>
                  <button type="button" disabled={present.has(p.id)} onClick={() => { prepareSound(); record({ participant_id: p.id }); }}
                    className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-[#f5f8fc] disabled:text-gray-400">
                    <span className="font-medium">{p.full_name}</span>
                    <span className="truncate text-xs text-gray-500">{[p.participant_code, p.department_label].filter(Boolean).join(' · ')}</span>
                    {present.has(p.id) ? <span className="ml-auto text-xs font-semibold text-emerald-700">In</span> : <LevelBadge level={p.current_level} className="ml-auto" />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </form>
      </section>

      <section className="app-panel p-5">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-gray-900">Register</h3>
          <div className="flex flex-wrap justify-end gap-2">
            {!attendance.length && <button onClick={deleteSession} className="wellness-row-action text-rose-700">Delete session</button>}
            <button onClick={() => { if (!busy.current) setPaperOpen(true); }} className="wellness-row-action"
              disabled={!available.length}>Enter paper register</button>
            <button onClick={() => printRegister(session)} className="wellness-row-action" disabled={!attendance.length}><Printer size={14} className="mr-1" aria-hidden="true" />Print</button>
          </div>
        </div>
        {!attendance.length ? <p className="mt-3 text-sm text-gray-600">Nobody yet.</p> : (
          <ul className="mt-3 divide-y divide-gray-100">
            {attendance.map((a) => (
              <li key={a.participant_id} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <Link to={`/fit-for-duty/participants/${a.participant_id}`} className="font-medium text-gray-900 hover:text-brand hover:underline">{a.full_name}</Link>
                  <div className="truncate text-xs text-gray-500">{[a.participant_code, a.village].filter(Boolean).join(' · ')}</div>
                </div>
                <LevelBadge level={a.current_level} />
                <div className="w-20 text-right text-xs tabular-nums text-gray-500">{timeOf(a.recorded_at)}<div>{METHOD_TEXT[a.method]}</div></div>
                <button onClick={() => remove(a.participant_id, a.full_name)} className="rounded-lg p-1.5 text-gray-400 hover:bg-rose-50 hover:text-rose-700" aria-label={`Take ${a.full_name} off the register`}>
                  <X size={16} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {paperOpen && (
        <ParticipantSelectionDialog title="Enter paper register"
          description={session.programme + ' · ' + formatDate(session.held_on) + '. Select the people marked present.'}
          searchLabel="Search participants" actionLabel="Mark present" participants={available}
          onClose={() => setPaperOpen(false)}
          onSubmit={async (ids) => {
            const result = await apiClient.post<BulkAttendanceResult>('/public-health/sessions/' + id + '/attendance/bulk', {
              participant_ids: ids,
            });
            setSession(result.session);
            setPaperOpen(false);
            setResult(null);
            const already = result.already ? ' ' + result.already + ' already on the register.' : '';
            const unavailable = result.unavailable ? ' ' + result.unavailable + ' unavailable.' : '';
            addToast('Recorded attendance for ' + result.recorded + '.' + already + unavailable, 'success');
          }} />
      )}
    </div>
  );
}

function BackLink({ programmeId }: { programmeId?: string }) {
  return (
    <Link to={programmeId ? `/fit-for-duty/programmes/${programmeId}` : '/fit-for-duty/check-in'} className="inline-flex items-center gap-1.5 text-sm font-medium text-brand hover:underline">
      <ArrowLeft size={16} aria-hidden="true" />{programmeId ? 'Programme' : 'Check-in'}
    </Link>
  );
}
