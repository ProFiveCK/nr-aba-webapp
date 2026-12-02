import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { formatDate, formatDateTime, isCalendarDate, todayIsoDate } from '../../lib/date';
import { useFitForDutyAccess } from '../../features/public-health/format';
import {
  WEEKDAYS, addDays, addMonths, byTime, dayTitle, monthOf, monthTitle, sessionTime, weekOf, weekday,
} from '../../features/public-health/calendar';
import { Field, INPUT, ReasonDialog } from './fields';
import type { PublicHealthProgramme, PublicHealthSession } from '../../features/public-health/types';

type View = 'week' | 'month';

/** Planned sessions by week or month; officers plan, move and cancel them. */
export function Calendar() {
  const navigate = useNavigate();
  const { addToast } = useToast();
  const { isManager } = useFitForDutyAccess();
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === 'month' ? 'month' : 'week';
  const today = todayIsoDate();
  const date = isCalendarDate(params.get('date') ?? '') ? params.get('date') as string : today;
  const weeks = view === 'week' ? [weekOf(date)] : monthOf(date);
  const from = weeks[0][0];
  const to = weeks[weeks.length - 1][6];

  const [sessions, setSessions] = useState<PublicHealthSession[]>([]);
  const [programmes, setProgrammes] = useState<PublicHealthProgramme[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [shown, setShown] = useState<PublicHealthSession | null>(null);
  const [planning, setPlanning] = useState(false);

  const load = useCallback(async () => {
    try {
      const rows = await apiClient.get<PublicHealthSession[]>(`/public-health/sessions?from=${from}&to=${to}`);
      setSessions((rows || []).sort(byTime));
      setError('');
    } catch (err) {
      setError((err as Error)?.message || 'The calendar could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!isManager) return;
    apiClient.get<PublicHealthProgramme[]>('/public-health/programmes')
      .then((rows) => setProgrammes((rows || []).filter((p) => p.active)))
      .catch(() => setProgrammes([]));
  }, [isManager]);

  const go = (next: { view?: View; date?: string }) => setParams({ view: next.view ?? view, date: next.date ?? date });
  const step = (n: number) => go({ date: view === 'week' ? addDays(date, 7 * n) : addMonths(date, n) });
  const changed = (session: PublicHealthSession | null) => { setShown(session); load(); };

  const title = view === 'month' ? monthTitle(date) : `${dayTitle(from)} – ${dayTitle(to)}`;
  const on = (day: string) => sessions.filter((s) => s.held_on === day);

  return (
    <div className="space-y-5">
      <section className="app-panel p-5 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="wellness-section-title">Calendar</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-gray-200 p-0.5" role="group" aria-label="View">
              {(['week', 'month'] as const).map((v) => (
                <button key={v} onClick={() => go({ view: v })} aria-pressed={view === v}
                  className={`rounded-md px-3 py-1.5 text-sm font-semibold capitalize ${view === v ? 'bg-brand text-white' : 'text-gray-700 hover:bg-gray-50'}`}>
                  {v}
                </button>
              ))}
            </div>
            {isManager && <button onClick={() => setPlanning(true)} className="toolbar-button wellness-primary">Plan sessions</button>}
          </div>
        </div>

        <div className="mt-4 flex items-center gap-2">
          <button onClick={() => step(-1)} className="toolbar-button px-2" aria-label={`Previous ${view}`}><ChevronLeft size={18} aria-hidden="true" /></button>
          <button onClick={() => step(1)} className="toolbar-button px-2" aria-label={`Next ${view}`}><ChevronRight size={18} aria-hidden="true" /></button>
          <button onClick={() => go({ date: today })} className="toolbar-button">Today</button>
          <h3 className="ml-1 text-base font-semibold text-gray-900">{title}</h3>
        </div>

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        {loading ? <LoadingState label="Loading calendar…" /> : view === 'week' ? (
          <div className="mt-4 grid gap-3 lg:grid-cols-7">
            {weeks[0].map((day) => (
              <div key={day} className={on(day).length ? '' : 'hidden lg:block'}>
                <div className={`mb-2 text-sm font-semibold ${day === today ? 'text-brand' : 'text-gray-700'}`}>{dayTitle(day)}</div>
                <ul className="space-y-2">
                  {on(day).map((s) => <li key={s.id}><SessionCard session={s} today={today} onOpen={() => setShown(s)} /></li>)}
                </ul>
              </div>
            ))}
            {!sessions.length && <p className="text-sm text-gray-600 lg:hidden">No sessions this week.</p>}
          </div>
        ) : (
          <div className="mt-4 overflow-hidden rounded-xl border border-gray-200">
            <div className="grid grid-cols-7 border-b border-gray-200 bg-gray-50 text-center text-xs font-semibold text-gray-600">
              {WEEKDAYS.map((d) => <div key={d.day} className="py-1.5">{d.short}</div>)}
            </div>
            {weeks.map((week) => (
              <div key={week[0]} className="grid grid-cols-7 border-b border-gray-100 last:border-b-0">
                {week.map((day) => {
                  const daySessions = on(day);
                  const inMonth = day.slice(0, 7) === date.slice(0, 7);
                  return (
                    <div key={day} className={`min-h-[4.5rem] border-r border-gray-100 p-1 last:border-r-0 sm:min-h-[6.5rem] ${inMonth ? '' : 'bg-gray-50/60'}`}>
                      <button onClick={() => go({ view: 'week', date: day })} aria-label={`Week of ${formatDate(day)}`}
                        className={`flex h-6 min-w-[1.5rem] items-center justify-center rounded-full px-1 text-xs font-semibold ${day === today ? 'bg-brand text-white' : inMonth ? 'text-gray-800 hover:bg-gray-100' : 'text-gray-400 hover:bg-gray-100'}`}>
                        {Number(day.slice(8))}
                      </button>
                      {daySessions.length > 0 && (
                        <button onClick={() => go({ view: 'week', date: day })} className="mt-1 block text-xs font-semibold text-brand sm:hidden">
                          {daySessions.length}
                        </button>
                      )}
                      <ul className="mt-1 hidden space-y-0.5 sm:block">
                        {daySessions.slice(0, 3).map((s) => (
                          <li key={s.id}>
                            <button onClick={() => setShown(s)}
                              className={`block w-full truncate rounded px-1 py-0.5 text-left text-xs hover:bg-[#eef3fb] ${s.cancelled_at ? 'text-gray-400 line-through' : 'text-gray-800'}`}>
                              {s.starts_at && <span className="tabular-nums text-gray-500">{s.starts_at} </span>}{s.programme}
                            </button>
                          </li>
                        ))}
                        {daySessions.length > 3 && (
                          <li><button onClick={() => go({ view: 'week', date: day })} className="px-1 text-xs font-semibold text-brand">+{daySessions.length - 3} more</button></li>
                        )}
                      </ul>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </section>

      {shown && (
        <SessionDialog session={shown} today={today} onChanged={changed} onClose={() => setShown(null)}
          onOpenRegister={(s) => openRegister(s)} />
      )}
      {planning && (
        <SessionForm programmes={programmes} today={today} onClose={() => setPlanning(false)}
          onSaved={() => { setPlanning(false); load(); }} />
      )}
    </div>
  );

  async function openRegister(session: PublicHealthSession) {
    try {
      const opened = await apiClient.post<PublicHealthSession>('/public-health/sessions', { programme_id: session.programme_id, held_on: session.held_on });
      navigate(`/fit-for-duty/sessions/${opened.id}${session.held_on === today ? '?scan=1' : ''}`);
    } catch (err) {
      addToast((err as Error)?.message || 'The session could not be opened.', 'error');
    }
  }
}

function SessionCard({ session: s, today, onOpen }: { session: PublicHealthSession; today: string; onOpen: () => void }) {
  const held = s.held_on <= today;
  return (
    <button onClick={onOpen}
      className="block w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-left shadow-sm transition hover:border-[#9bb5dc] hover:bg-[#f5f8fc]">
      {s.starts_at && <span className="block text-xs tabular-nums text-gray-500">{sessionTime(s)}</span>}
      <span className={`block text-sm font-semibold ${s.cancelled_at ? 'text-gray-400 line-through' : 'text-gray-900'}`}>{s.programme}</span>
      {s.location && <span className="block truncate text-xs text-gray-500">{s.location}</span>}
      {s.cancelled_at ? <span className="mt-1 block text-xs font-semibold text-rose-700">Cancelled</span>
        : held && s.attended > 0 ? <span className="mt-1 block text-xs font-medium text-gray-700">{s.attended} attended{s.target ? ` of ${s.target}` : ''}</span>
        : s.target ? <span className="mt-1 block text-xs text-gray-500">Target {s.target}</span> : null}
    </button>
  );
}

function SessionDialog({ session: s, today, onChanged, onClose, onOpenRegister }: {
  session: PublicHealthSession;
  today: string;
  onChanged: (session: PublicHealthSession | null) => void;
  onClose: () => void;
  onOpenRegister: (session: PublicHealthSession) => void;
}) {
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const { isManager, canTakeAttendance } = useFitForDutyAccess();
  const [editing, setEditing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const held = s.held_on <= today;

  const act = async (run: () => Promise<PublicHealthSession | null>, done: string) => {
    try {
      onChanged(await run());
      addToast(done, 'success');
    } catch (err) {
      addToast((err as Error)?.message || 'It could not be saved.', 'error');
    }
  };
  const reinstate = () => act(() => apiClient.delete<PublicHealthSession>(`/public-health/sessions/${s.id}/cancelled`), 'Session reinstated.');
  const remove = async () => {
    if (!(await confirm({ title: 'Delete session?', message: `Delete ${s.programme} on ${formatDate(s.held_on)}?`, confirmLabel: 'Delete', tone: 'danger' }))) return;
    await act(async () => { await apiClient.delete(`/public-health/sessions/${s.id}`); return null; }, 'Session deleted.');
  };

  if (editing) return <SessionForm session={s} today={today} onClose={() => setEditing(false)} onSaved={(saved) => { setEditing(false); onChanged(saved); }} />;
  if (cancelling) {
    return (
      <ReasonDialog title={`Cancel ${s.programme} on ${formatDate(s.held_on)}`} onClose={() => setCancelling(false)}
        onSave={async (reason) => {
          const saved = await apiClient.put<PublicHealthSession>(`/public-health/sessions/${s.id}/cancelled`, { reason });
          setCancelling(false);
          onChanged(saved);
          addToast('Session cancelled.', 'success');
        }} />
    );
  }

  const rows: [string, string | number | null][] = [
    ['Date', `${WEEKDAYS.find((d) => d.day === weekday(s.held_on))?.short} ${formatDate(s.held_on)}`],
    ['Time', sessionTime(s) || null],
    ['Venue', s.location],
    ['Category', s.category],
    ['Responsible officer', s.officer],
    ['Instructor', s.instructor],
    ['Capacity', s.capacity],
    ['Attendance target', s.target],
    ['Attended', held && !s.cancelled_at ? s.attended : null],
  ];

  return (
    <Modal title={s.programme} onClose={onClose} closeLabel="Close session" size="sm">
      <div className="space-y-4">
        {s.cancelled_at && (
          <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-900 ring-1 ring-inset ring-rose-200">
            <span className="font-semibold">Cancelled</span> · {s.cancel_reason}
            <span className="block text-xs text-rose-800">{[s.cancelled_by, formatDateTime(s.cancelled_at)].filter(Boolean).join(' · ')}</span>
          </p>
        )}
        <dl className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
          {rows.filter(([, value]) => value !== null && value !== '').map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-gray-500">{label}</dt>
              <dd className="font-medium text-gray-900">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-4">
          {canTakeAttendance && held && !s.cancelled_at && (
            <button onClick={() => onOpenRegister(s)} className="toolbar-button wellness-primary">Open register</button>
          )}
          {isManager && !s.cancelled_at && <button onClick={() => setEditing(true)} className="toolbar-button">Edit</button>}
          {isManager && !s.cancelled_at && !s.attended && <button onClick={() => setCancelling(true)} className="toolbar-button">Cancel session</button>}
          {isManager && s.cancelled_at && <button onClick={reinstate} className="toolbar-button">Reinstate</button>}
          {isManager && !s.attended && <button onClick={remove} className="toolbar-button text-rose-700">Delete</button>}
        </div>
      </div>
    </Modal>
  );
}

/** Plans a programme's sessions (once or weekly), or changes one session. */
function SessionForm({ session, programmes = [], today, onSaved, onClose }: {
  session?: PublicHealthSession;
  programmes?: PublicHealthProgramme[];
  today: string;
  onSaved: (session: PublicHealthSession | null) => void;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const [form, setForm] = useState({
    programme_id: session?.programme_id ?? '',
    date: session?.held_on ?? today,
    repeat: false,
    weekdays: [] as number[],
    until: '',
    starts_at: session?.starts_at ?? '',
    ends_at: session?.ends_at ?? '',
    venue: session?.location ?? '',
    officer: session?.officer ?? '',
    instructor: session?.instructor ?? '',
    capacity: session?.capacity ? String(session.capacity) : '',
    target: session?.target ? String(session.target) : '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((prev) => ({ ...prev, [key]: value }));
  const toggleDay = (day: number) => set('weekdays', form.weekdays.includes(day) ? form.weekdays.filter((d) => d !== day) : [...form.weekdays, day]);
  const chooseProgramme = (id: string) => {
    const venue = programmes.find((p) => p.id === id)?.location ?? '';
    setForm((prev) => ({ ...prev, programme_id: id, venue: prev.venue || venue }));
  };

  const fixedDate = Boolean(session && (session.attended || session.held_on < today));

  const save = async () => {
    const problem = !session && !form.programme_id ? 'Choose a programme.'
      : form.repeat && !form.until ? 'Choose the last date.'
      : form.repeat && !form.weekdays.length ? 'Choose the days it meets.' : '';
    if (problem) { setError(problem); return; }
    setSaving(true);
    setError('');
    const details = {
      starts_at: form.starts_at || null,
      ends_at: form.ends_at || null,
      venue: form.venue.trim() || null,
      officer: form.officer.trim() || null,
      instructor: form.instructor.trim() || null,
      capacity: form.capacity ? Number(form.capacity) : null,
      target: form.target ? Number(form.target) : null,
    };
    try {
      if (session) {
        const saved = await apiClient.patch<PublicHealthSession>(`/public-health/sessions/${session.id}`, {
          ...details, ...(fixedDate ? {} : { held_on: form.date }),
        });
        addToast('Session saved.', 'success');
        onSaved(saved);
      } else {
        const result = await apiClient.post<{ planned: number }>('/public-health/sessions/plan', {
          programme_id: form.programme_id, from: form.date, ...details,
          ...(form.repeat ? { until: form.until, weekdays: form.weekdays } : {}),
        });
        addToast(`${result.planned} session${result.planned === 1 ? '' : 's'} planned.`, 'success');
        onSaved(null);
      }
    } catch (err) {
      setError((err as Error)?.message || 'The session could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={session ? `Edit ${session.programme}` : 'Plan sessions'} onClose={onClose} closeDisabled={saving} closeLabel="Close session form">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
        {!session && (
          <Field label="Programme">
            <select value={form.programme_id} onChange={(e) => chooseProgramme(e.target.value)} className={INPUT} autoFocus>
              <option value="">Choose…</option>
              {programmes.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={form.repeat ? 'From' : 'Date'}>
            <AustralianDateInput value={form.date} min={fixedDate ? undefined : today} disabled={fixedDate} className={INPUT} name="held_on"
              onChange={(e) => {
                const value = e.target.value;
                setForm((prev) => ({ ...prev, date: value, weekdays: prev.weekdays.length || !value ? prev.weekdays : [weekday(value)] }));
              }} />
          </Field>
          {form.repeat && (
            <Field label="Until">
              <AustralianDateInput value={form.until} min={form.date || today} className={INPUT} name="until" onChange={(e) => set('until', e.target.value)} />
            </Field>
          )}
        </div>
        {!session && (
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={form.repeat} className="h-4 w-4 rounded border-gray-300"
                onChange={(e) => setForm((prev) => ({ ...prev, repeat: e.target.checked, weekdays: prev.weekdays.length || !prev.date ? prev.weekdays : [weekday(prev.date)] }))} />
              Repeat weekly
            </label>
            {form.repeat && (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days">
                {WEEKDAYS.map((d) => (
                  <button key={d.day} type="button" onClick={() => toggleDay(d.day)} aria-pressed={form.weekdays.includes(d.day)}
                    className={`rounded-lg px-2.5 py-1.5 text-sm font-semibold ring-1 ring-inset ${form.weekdays.includes(d.day) ? 'bg-brand text-white ring-brand' : 'text-gray-700 ring-gray-200 hover:bg-gray-50'}`}>
                    {d.short}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="grid grid-cols-2 gap-4">
          <Field label="Start"><input type="time" value={form.starts_at} onChange={(e) => set('starts_at', e.target.value)} className={INPUT} /></Field>
          <Field label="End"><input type="time" value={form.ends_at} onChange={(e) => set('ends_at', e.target.value)} className={INPUT} /></Field>
        </div>
        <Field label="Venue"><input value={form.venue} onChange={(e) => set('venue', e.target.value)} maxLength={80} className={INPUT} /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Responsible officer"><input value={form.officer} onChange={(e) => set('officer', e.target.value)} maxLength={80} className={INPUT} /></Field>
          <Field label="Instructor"><input value={form.instructor} onChange={(e) => set('instructor', e.target.value)} maxLength={80} className={INPUT} /></Field>
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Capacity"><input type="number" min={1} inputMode="numeric" value={form.capacity} onChange={(e) => set('capacity', e.target.value)} className={INPUT} /></Field>
          <Field label="Attendance target"><input type="number" min={1} inputMode="numeric" value={form.target} onChange={(e) => set('target', e.target.value)} className={INPUT} /></Field>
        </div>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{session ? 'Save' : 'Plan'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
