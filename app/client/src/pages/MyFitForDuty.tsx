import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { TrendingUp } from 'lucide-react';
import { apiClient } from '../lib/api';
import { EmptyState, LoadingState } from '../components/Ui';
import { formatDate } from '../lib/date';
import { formatBSB } from '../lib/utils';
import { attendedText, money, phaseText } from '../features/public-health/format';
import { AttendanceMeter, QrCode } from './PublicHealth/charts';
import { LevelBadge } from './PublicHealth/fields';
import type { PublicHealthOwnRecord } from '../features/public-health/types';
import './PublicHealth/wellness.css';

/**
 * A participant's own Fit for Duty record, for the employee account an officer
 * linked them to: their card to show at sessions, where they stand in this
 * phase, what they attended, and their level and allowance. Read only.
 */
export function MyFitForDuty() {
  const [record, setRecord] = useState<PublicHealthOwnRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    apiClient.get<PublicHealthOwnRecord>('/public-health/me')
      .then(setRecord)
      .catch((err) => setError((err as Error)?.message || 'Your record could not be loaded.'))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="app-panel p-6"><LoadingState label="Loading…" /></div>;
  if (error || !record) return <div className="app-panel p-6"><EmptyState title={error || 'No Fit for Duty record is linked to this account.'} /></div>;

  const phase = record.phase;
  return (
    <div className="wellness mx-auto max-w-3xl space-y-5">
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
