import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, Camera, CameraOff, Check, CloudOff, Printer, TrendingUp, X } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { EmptyState, LoadingState } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { METHOD_TEXT, looksLikeCard, matchesSearch, useFitForDutyAccess } from '../../features/public-health/format';
import { sessionTime } from '../../features/public-health/calendar';
import { cardKey, keepScan, unreached, useKeptScans } from '../../features/public-health/offlineScans';
import { mergeRegister, registerMatches, scanMessage, timeOf } from '../../features/public-health/register';
import type { ScanMessage } from '../../features/public-health/register';
import { LevelBadge } from './fields';
import { ParticipantSelectionDialog } from './ParticipantSelectionDialog';
import { prepareSound, signal, useQrScanner } from './scanner';
import { printRegister } from './printing';
import type {
  PublicHealthPersonAtDoor, PublicHealthRegisterChanges, PublicHealthScanResult, PublicHealthSession,
} from '../../features/public-health/types';

type BulkAttendanceResult = { recorded: number; already: number; unavailable: number; session: PublicHealthSession };

/** How often every device at the door catches up with the others. */
const POLL_MS = 10_000;

/**
 * A session's register: scan cards with the camera (or a handheld scanner),
 * add someone by name, check people out where the programme needs it, take
 * off a mistake, and print it. Every device on the register keeps up with
 * the others, and scans made without a signal are kept on the phone and sent
 * when it returns.
 */
export function SessionRegister() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const scanning = params.get('scan') === '1';
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const { isManager } = useFitForDutyAccess();
  const [session, setSession] = useState<PublicHealthSession | null>(null);
  const [people, setPeople] = useState<PublicHealthPersonAtDoor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ScanMessage | null>(null);
  const [text, setText] = useState('');
  const [paperOpen, setPaperOpen] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const busy = useRef(false);
  const last = useRef({ code: '', at: 0 });
  const current = useRef<PublicHealthSession | null>(null);
  // From when to ask for changes; the server's clock once it has answered.
  const since = useRef(new Date(Date.now() - 120_000).toISOString());

  useEffect(() => {
    current.current = session;
  }, [session]);

  useEffect(() => {
    Promise.all([
      apiClient.get<PublicHealthSession>(`/public-health/sessions/${id}`),
      apiClient.get<PublicHealthPersonAtDoor[]>('/public-health/check-in/participants'),
    ])
      .then(([s, p]) => { setSession(s); setPeople(p || []); })
      .catch((err) => setError((err as Error)?.message || 'The session could not be loaded.'))
      .finally(() => setLoading(false));
  }, [id]);

  /** Puts one person's line from a scan reply on the register, with the counts. */
  const applyScan = useCallback((r: PublicHealthScanResult) => {
    setSession((s) => s && ({
      ...s,
      attended: r.attended,
      checked_out: r.checked_out,
      attendance: r.entry ? mergeRegister(s.attendance ?? [], [r.entry]) : s.attendance,
    }));
  }, []);

  const { kept, send } = useKeptScans({
    onSent: (scan, r) => { if (scan.session_id === id) applyScan(r); },
    onRefused: (scan, message) => addToast(`${scan.name || scan.card || 'Kept scan'}: ${message}`, 'error'),
  });
  const keptHere = kept.filter((scan) => scan.session_id === id);

  // Catch up with the other devices on this register.
  const loaded = session !== null;
  useEffect(() => {
    if (!loaded) return undefined;
    const poll = async () => {
      if (document.hidden || !navigator.onLine || !current.current) return;
      try {
        const changes = await apiClient.get<PublicHealthRegisterChanges>(
          `/public-health/sessions/${id}/changes?since=${encodeURIComponent(since.current)}`);
        // A little overlap: a scan saved as this was read is caught next time.
        since.current = new Date(new Date(changes.now).getTime() - 30_000).toISOString();
        const rows = mergeRegister(current.current?.attendance ?? [], changes.attendance);
        if (registerMatches(rows, changes)) {
          setSession((s) => s && ({ ...s, attended: changes.attended, checked_out: changes.checked_out, attendance: mergeRegister(s.attendance ?? [], changes.attendance) }));
        } else {
          setSession(await apiClient.get<PublicHealthSession>(`/public-health/sessions/${id}`));
        }
      } catch {
        // No signal or a slow reply: the next round tries again.
      }
    };
    const timer = window.setInterval(() => void poll(), POLL_MS);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [id, loaded]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  /** Without a signal, a scan is kept on the phone, with who it was when this device can tell. */
  const keep = useCallback((body: { card: string } | { participant_id: string }) => {
    const person = 'card' in body ? people.find((p) => cardKey(p.card) === cardKey(body.card)) : people.find((p) => p.id === body.participant_id);
    if ('card' in body && !person && cardKey(body.card).length !== 8) return { tone: 'bad' as const, title: 'This is not a Fit for Duty card.' };
    const same = (scan: (typeof kept)[number]) => ('card' in body
      ? scan.card !== undefined && cardKey(scan.card) === cardKey(body.card)
      : scan.participant_id === body.participant_id);
    // At a session with check-out, a second scan may be someone leaving.
    const already = !current.current?.checkout && kept.some((scan) => scan.session_id === id && same(scan));
    if (!already) keepScan({ session_id: id, ...body, name: person?.full_name });
    return { tone: 'warn' as const, title: person?.full_name || 'Card kept', detail: already ? 'Already kept on this phone.' : 'No signal: kept on this phone.' };
  }, [id, kept, people]);

  const record = useCallback(async (body: { card: string } | { participant_id: string }) => {
    if (busy.current || paperOpen) return;
    busy.current = true;
    try {
      const r = await apiClient.post<PublicHealthScanResult>(`/public-health/sessions/${id}/attendance`, body);
      applyScan(r);
      setResult(scanMessage(r));
      signal(r.result === 'recorded' || r.result === 'checked_out');
      setText('');
    } catch (err) {
      if (unreached(err)) {
        const message = keep(body);
        setResult(message);
        signal(message.tone !== 'bad');
        if (message.tone !== 'bad') setText('');
      } else {
        setResult({ tone: 'bad', title: (err as Error)?.message || 'Not recorded.' });
        signal(false);
      }
    } finally {
      busy.current = false;
    }
  }, [applyScan, id, keep, paperOpen]);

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
  const checkout = session.checkout;

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <BackLink programmeId={session.programme_id} />
      <section className="app-panel p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="wellness-section-title truncate">{session.programme}</h2>
            <p className="mt-0.5 text-sm text-gray-600">
              {[formatDate(session.held_on), sessionTime(session), session.location, session.capacity ? `Capacity ${session.capacity}` : ''].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex shrink-0 gap-4 text-right">
            <div>
              <div className="text-3xl font-bold tabular-nums text-gray-900">{session.attended}</div>
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">in</div>
            </div>
            {checkout && (
              <div>
                <div className="text-3xl font-bold tabular-nums text-gray-900">{session.checked_out}</div>
                <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">out</div>
              </div>
            )}
          </div>
        </div>

        {(!online || keptHere.length > 0) && (
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-950 ring-1 ring-inset ring-amber-200">
            <CloudOff size={16} aria-hidden="true" />
            <span className="font-semibold">{online ? 'Sending' : 'No signal'}</span>
            {keptHere.length > 0 && <span>· {keptHere.length} kept on this phone</span>}
            {online && keptHere.length > 0 && <button onClick={() => void send()} className="ml-auto font-semibold underline">Send now</button>}
          </div>
        )}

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
            {!attendance.length && (!session.planned || isManager) && <button onClick={deleteSession} className="wellness-row-action text-rose-700">Delete session</button>}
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
                {checkout ? (
                  <div className="w-24 shrink-0 text-right text-xs tabular-nums text-gray-500">
                    In {timeOf(a.recorded_at)}
                    <div>
                      {a.checked_out_at ? `Out ${timeOf(a.checked_out_at)}` : (
                        <button onClick={() => { prepareSound(); void record({ participant_id: a.participant_id }); }}
                          className="py-1 font-semibold text-brand hover:underline">Check out</button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="w-20 shrink-0 text-right text-xs tabular-nums text-gray-500">{timeOf(a.recorded_at)}<div>{METHOD_TEXT[a.method]}</div></div>
                )}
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
