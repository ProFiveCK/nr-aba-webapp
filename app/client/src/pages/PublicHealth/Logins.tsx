import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { useConfirm } from '../../contexts/useConfirm';
import { Button, EmptyState, LoadingState, Modal, ModalActions } from '../../components/Ui';
import { formatDate } from '../../lib/date';
import { Field, INPUT } from './fields';
import type { PublicHealthLogin } from '../../features/public-health/types';

type Tick = { key: string; label: string };
type Issued = { login: PublicHealthLogin; temporary_password: string };

/**
 * The programme's own logins, for whoever holds "Manage Fit for Duty logins".
 * The server lists only logins with Fit for Duty access and nothing else.
 */
export function Logins() {
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [logins, setLogins] = useState<PublicHealthLogin[]>([]);
  const [ticks, setTicks] = useState<Tick[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<PublicHealthLogin | 'new' | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);

  useEffect(() => {
    apiClient.get<{ logins: PublicHealthLogin[]; ticks: Tick[] }>('/public-health/logins')
      .then((res) => { setLogins(res.logins); setTicks(res.ticks); })
      .catch((err) => setError((err as Error)?.message || 'Logins could not be loaded.'))
      .finally(() => setLoading(false));
  }, []);

  const saved = (login: PublicHealthLogin) => setLogins((prev) => (prev.some((l) => l.id === login.id)
    ? prev.map((l) => (l.id === login.id ? login : l))
    : [...prev, login].sort((a, b) => (a.display_name || a.email).localeCompare(b.display_name || b.email))));
  const access = (login: PublicHealthLogin) => ticks.filter((t) => login.capabilities.includes(t.key)).map((t) => t.label).join(', ') || '—';
  const name = (login: PublicHealthLogin) => login.display_name || login.email;

  const reset = async (login: PublicHealthLogin) => {
    if (!(await confirm({ title: 'Reset password?', message: `${name(login)} will need the new temporary password to sign in.`, confirmLabel: 'Reset' }))) return;
    try {
      const result = await apiClient.post<Issued>(`/public-health/logins/${login.id}/reset-password`);
      saved(result.login);
      setIssued(result);
    } catch (err) {
      addToast((err as Error)?.message || 'The password could not be reset.', 'error');
    }
  };

  return (
    <div className="space-y-6">
      <section className="app-panel p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <h2 className="wellness-section-title">Logins</h2>
          <button onClick={() => setEditing('new')} className="toolbar-button wellness-primary self-start" disabled={loading || Boolean(error)}>Add login</button>
        </div>

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        {loading ? <LoadingState label="Loading logins…" /> : !logins.length ? (
          <div className="mt-4"><EmptyState title="No logins yet." /></div>
        ) : (
          <ul className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
            {logins.map((login) => (
              <li key={login.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-gray-900">
                    {name(login)}
                    {login.status === 'inactive' && <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600">Inactive</span>}
                  </div>
                  <div className="truncate text-xs text-gray-500">{login.email}</div>
                  <div className="mt-0.5 text-sm text-gray-700">{access(login)}</div>
                </div>
                <div className="text-xs text-gray-500 sm:w-32 sm:text-right">
                  {login.last_login_at ? `Signed in ${formatDate(login.last_login_at)}` : 'Not signed in yet'}
                </div>
                <div className="flex gap-3">
                  <button onClick={() => setEditing(login)} className="wellness-row-action">Change</button>
                  <button onClick={() => void reset(login)} className="wellness-row-action">Reset password</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {editing && (
        <LoginForm login={editing === 'new' ? null : editing} ticks={ticks} onClose={() => setEditing(null)}
          onSaved={(result) => {
            setEditing(null);
            if ('temporary_password' in result) { saved(result.login); setIssued(result); } else { saved(result); addToast('Saved.', 'success'); }
          }} />
      )}
      {issued && (
        <Modal title={name(issued.login)} onClose={() => setIssued(null)} closeLabel="Close" size="sm">
          <dl className="space-y-3 rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm">
            <div><dt className="text-xs font-bold uppercase tracking-wide text-gray-500">Email</dt><dd className="break-all font-medium">{issued.login.email}</dd></div>
            <div><dt className="text-xs font-bold uppercase tracking-wide text-gray-500">Temporary password</dt><dd className="font-mono text-lg font-bold">{issued.temporary_password}</dd></div>
            <div><dt className="text-xs font-bold uppercase tracking-wide text-gray-500">Sign in at</dt><dd className="break-all">{window.location.origin}</dd></div>
          </dl>
          <p className="mt-3 text-sm text-gray-600">Shown once only.</p>
          <ModalActions>
            <Button type="button" onClick={() => setIssued(null)}>Done</Button>
          </ModalActions>
        </Modal>
      )}
    </div>
  );
}

function LoginForm({ login, ticks, onSaved, onClose }: {
  login: PublicHealthLogin | null;
  ticks: Tick[];
  onSaved: (result: PublicHealthLogin | Issued) => void;
  onClose: () => void;
}) {
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [chosen, setChosen] = useState<string[]>(login?.capabilities ?? []);
  const [active, setActive] = useState(login ? login.status === 'active' : true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const toggle = (key: string, on: boolean) => setChosen((prev) => (on ? [...prev, key] : prev.filter((k) => k !== key)));

  const save = async () => {
    if (!login && (!displayName.trim() || !email.trim())) { setError('Enter their name and email.'); return; }
    if (!chosen.length) { setError('Choose what they can do.'); return; }
    setSaving(true);
    setError('');
    try {
      onSaved(login
        ? await apiClient.patch<PublicHealthLogin>(`/public-health/logins/${login.id}`, { capabilities: chosen, status: active ? 'active' : 'inactive' })
        : await apiClient.post<Issued>('/public-health/logins', { display_name: displayName.trim(), email: email.trim(), capabilities: chosen }));
    } catch (err) {
      setError((err as Error)?.message || 'The login could not be saved.');
      setSaving(false);
    }
  };

  return (
    <Modal title={login ? (login.display_name || login.email) : 'Add login'} onClose={onClose} closeDisabled={saving} closeLabel="Close login form" size="sm">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {!login && (
          <>
            <Field label="Name"><input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className={INPUT} autoComplete="off" /></Field>
            <Field label="Email"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={INPUT} autoComplete="off" /></Field>
          </>
        )}
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold text-gray-700">Access</legend>
          {ticks.map((tick) => (
            <label key={tick.key} className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={chosen.includes(tick.key)} onChange={(e) => toggle(tick.key, e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
              {tick.label}
            </label>
          ))}
        </fieldset>
        {login && (
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
            Active
          </label>
        )}
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving}>{login ? 'Save' : 'Add login'}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
