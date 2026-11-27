import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { LogOut, TrendingUp } from 'lucide-react';
import { API_BASE } from '../lib/constants';
import { LoadingState } from '../components/Ui';
import { formatDate } from '../lib/date';
import { formatBSB } from '../lib/utils';
import { attendedText, money, phaseText } from '../features/public-health/format';
import { AttendanceMeter, QrCode } from './PublicHealth/charts';
import { LevelBadge } from './PublicHealth/fields';
import type { PublicHealthOwnRecord } from '../features/public-health/types';
import './PublicHealth/wellness.css';

type Reply = { status: number; data: { message?: string; code?: string; must_change_password?: boolean } };

/** The portal's own API: a session cookie scoped to it, nothing shared with staff sign-in. */
async function portalApi(method: string, path: string, body?: unknown): Promise<Reply & { json: unknown }> {
  const res = await fetch(`${API_BASE}/fit-for-duty-portal${path}`, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: res.status, data: json as Reply['data'], json };
}

type Stage = { kind: 'loading' } | { kind: 'sign-in' } | { kind: 'choose'; current: string } | { kind: 'record'; record: PublicHealthOwnRecord };

/**
 * The Fit for Duty participant portal. A participant signs in with their
 * participant ID and password (the first time, the temporary one an officer
 * gave them, which they then replace) and sees their own record: their card
 * to show at sessions, this phase, attendance, level and allowance.
 *
 * Apart from staff sign-in: being signed in here opens nothing else.
 */
export function ParticipantPortal() {
  const [stage, setStage] = useState<Stage>({ kind: 'loading' });

  /** Where the participant stands: signed out, still on a temporary password, or in. */
  const show = useCallback((reply: Reply & { json: unknown }, current = '') => {
    if (reply.status === 200) setStage({ kind: 'record', record: reply.json as PublicHealthOwnRecord });
    else if (reply.data.code === 'PASSWORD_CHANGE_REQUIRED') setStage({ kind: 'choose', current });
    else setStage({ kind: 'sign-in' });
  }, []);
  const load = (current = '') => portalApi('GET', '/me').then((reply) => show(reply, current));

  useEffect(() => {
    portalApi('GET', '/me').then((reply) => show(reply));
  }, [show]);

  const signOut = async () => {
    await portalApi('POST', '/logout');
    setStage({ kind: 'sign-in' });
  };

  return (
    <div className="wellness min-h-screen bg-[#f4f6fa]">
      <header className="bg-brand px-4 py-4 text-white sm:px-6">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img src="/logo.png" alt="Republic of Naoero coat of arms" className="h-11 w-11 rounded-lg bg-white p-1 object-contain" />
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-blue-200">Republic of Naoero</p>
              <h1 className="text-lg font-bold tracking-tight">Fit for Duty</h1>
            </div>
          </div>
          {stage.kind === 'record' && (
            <button onClick={signOut} className="inline-flex items-center gap-1.5 rounded-lg border border-white/25 px-3 py-2 text-sm font-medium hover:bg-white/10">
              <LogOut size={15} aria-hidden="true" />Sign out
            </button>
          )}
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
        {stage.kind === 'loading' && <div className="app-panel p-6"><LoadingState label="Loading…" /></div>}
        {stage.kind === 'sign-in' && <SignIn onSignedIn={(current) => load(current)} />}
        {stage.kind === 'choose' && <ChoosePassword current={stage.current} onDone={() => load()} onSignIn={() => setStage({ kind: 'sign-in' })} />}
        {stage.kind === 'record' && <RecordView record={stage.record} />}
      </main>
    </div>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: (password: string) => void }) {
  const [id, setId] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const reply = await portalApi('POST', '/login', { participant_id: id.trim(), password });
    setBusy(false);
    if (reply.status === 200) onSignedIn(password);
    else setError(reply.data.message || 'Sign-in failed. Try again.');
  };
  return (
    <form onSubmit={submit} className="app-panel mx-auto max-w-sm space-y-4 p-6">
      <h2 className="wellness-section-title">Sign in</h2>
      <label className="block text-sm font-medium text-gray-700">
        Participant ID
        <input value={id} onChange={(e) => setId(e.target.value)} className="wellness-input mt-1 w-full font-mono uppercase" placeholder="FFD-0000" autoComplete="username" autoCapitalize="characters" required />
      </label>
      <label className="block text-sm font-medium text-gray-700">
        Password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="wellness-input mt-1 w-full" autoComplete="current-password" required />
      </label>
      {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
      <button type="submit" disabled={busy} className="toolbar-button wellness-primary w-full justify-center">{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
  );
}

function ChoosePassword({ current, onDone, onSignIn }: { current: string; onDone: () => void; onSignIn: () => void }) {
  const [old, setOld] = useState(current);
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (next !== again) { setError('The two passwords do not match.'); return; }
    setBusy(true);
    setError('');
    const reply = await portalApi('POST', '/password', { current_password: old, new_password: next });
    setBusy(false);
    if (reply.status === 204) onDone();
    else if (reply.status === 401) onSignIn();
    else setError(reply.data.message || 'The password could not be changed.');
  };
  return (
    <form onSubmit={submit} className="app-panel mx-auto max-w-sm space-y-4 p-6">
      <h2 className="wellness-section-title">Choose your password</h2>
      {!current && (
        <label className="block text-sm font-medium text-gray-700">
          Temporary password
          <input type="password" value={old} onChange={(e) => setOld(e.target.value)} className="wellness-input mt-1 w-full" autoComplete="current-password" required />
        </label>
      )}
      <label className="block text-sm font-medium text-gray-700">
        New password (12 or more characters)
        <input type="password" value={next} onChange={(e) => setNext(e.target.value)} className="wellness-input mt-1 w-full" autoComplete="new-password" minLength={12} required />
      </label>
      <label className="block text-sm font-medium text-gray-700">
        New password again
        <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} className="wellness-input mt-1 w-full" autoComplete="new-password" required />
      </label>
      {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
      <button type="submit" disabled={busy} className="toolbar-button wellness-primary w-full justify-center">{busy ? 'Saving…' : 'Save password'}</button>
    </form>
  );
}

function RecordView({ record }: { record: PublicHealthOwnRecord }) {
  const phase = record.phase;
  return (
    <div className="space-y-5">
      <section className="app-panel p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="wellness-section-title">{record.full_name}</h2>
          <LevelBadge level={record.current_level} className="text-sm" />
        </div>
        <p className="mt-1 text-sm text-gray-600">{[record.participant_code, record.department_label].filter(Boolean).join(' · ')}</p>
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-gray-100 pt-4 text-sm sm:grid-cols-4">
          <Fact label="Allowance">{record.current_level === 'LV0' ? 'No payment' : `${money(record.allowance)} per fortnight`}</Fact>
          <Fact label={`At ${record.current_level} since`}>{formatDate(record.level_since)}</Fact>
          <Fact label="Last attended">{formatDate(record.last_attended_on)}</Fact>
          <Fact label="Sessions attended">{record.sessions_attended_total}</Fact>
        </dl>
      </section>

      {record.ready_level && (
        <div role="status" className="flex items-center gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-emerald-900">
          <TrendingUp size={20} aria-hidden="true" />
          <p className="font-semibold">Ready for {record.ready_level}</p>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-[minmax(0,1fr)_15rem]">
        <section className="app-panel min-w-0 p-5 sm:p-6">
          <h3 className="text-base font-semibold text-gray-900">This phase</h3>
          <p className="mt-0.5 text-xs text-gray-500">{phaseText(phase)}</p>
          <div className="mt-4"><AttendanceMeter tally={phase} onTrack={phase.on_track} label="Sessions attended this phase" /></div>
          <p className="mt-2 text-sm tabular-nums text-gray-700">{phase.earned} of {phase.available} points</p>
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
                  <span className="tabular-nums text-gray-700">{attendedText(p)}</span>
                  <span className={`ml-auto text-xs font-semibold ${p.met ? 'text-emerald-700' : 'text-gray-500'}`}>{p.met ? 'Met' : 'Not met'}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="app-panel flex flex-col items-center p-5 text-center">
          <h3 className="self-start text-base font-semibold text-gray-900">My card</h3>
          {record.card && <QrCode text={record.card} className="mt-3 h-48 w-48 rounded-lg border border-gray-200" />}
          <p className="mt-2 font-mono text-lg font-bold text-gray-900">{record.participant_code}</p>
        </section>
      </div>

      <section className="app-panel p-5 sm:p-6">
        <h3 className="text-base font-semibold text-gray-900">Attendance</h3>
        {!record.attendance.length ? <p className="mt-3 text-sm text-gray-600">None yet.</p> : (
          <ul className="mt-3 max-h-96 divide-y divide-gray-100 overflow-y-auto text-sm">
            {record.attendance.map((a) => (
              <li key={`${a.held_on}-${a.programme}`} className="flex items-center gap-4 py-2">
                <span className="w-24 tabular-nums text-gray-700">{formatDate(a.held_on)}</span>
                <span className="text-gray-900">{a.programme}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <section className="app-panel p-5">
          <h3 className="text-base font-semibold text-gray-900">Details</h3>
          <dl className="mt-3 space-y-2.5 text-sm">
            <Row label="Department">{record.department_label || '—'}</Row>
            <Row label="Village">{record.village || '—'}</Row>
            <Row label="Phone">{record.phone || '—'}</Row>
            <Row label="Emergency contact">{record.emergency_contact || '—'}</Row>
            <Row label="Enrolled">{formatDate(record.enrolled_on)}</Row>
            <Row label="Paid to">
              {record.bank_bsb || record.bank_account_masked
                ? <span className="font-mono">{record.bank_bsb ? formatBSB(record.bank_bsb) : '—'} {record.bank_account_masked || ''}</span>
                : '—'}
            </Row>
          </dl>
        </section>
        <section className="app-panel p-5">
          <h3 className="text-base font-semibold text-gray-900">Levels</h3>
          <ol className="mt-3 space-y-2 text-sm">
            {record.level_history.map((l) => (
              <li key={l.id} className="flex items-center gap-2">
                <LevelBadge level={l.level} />
                <span className="text-gray-600">{formatDate(l.effective_from)}{l.effective_to ? ` – ${formatDate(l.effective_to)}` : ' – now'}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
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
