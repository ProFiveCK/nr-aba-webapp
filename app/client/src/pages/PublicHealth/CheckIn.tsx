import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronRight, CloudOff, ScanLine } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { useToast } from '../../contexts/useToast';
import { EmptyState, LoadingState } from '../../components/Ui';
import { formatDate, todayIsoDate } from '../../lib/date';
import { useKeptScans } from '../../features/public-health/offlineScans';
import { byTime, sessionTime } from '../../features/public-health/calendar';
import { prepareSound } from './scanner';
import type { PublicHealthProgramme, PublicHealthSession } from '../../features/public-health/types';

/**
 * Where staff start at the door: pick today's programme and the scanner
 * opens on its register. Two phones picking the same programme share one.
 */
export function CheckIn() {
  const navigate = useNavigate();
  const { addToast } = useToast();
  const [programmes, setProgrammes] = useState<PublicHealthProgramme[]>([]);
  const [today, setToday] = useState<PublicHealthSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState('');
  const { kept, send } = useKeptScans({
    onRefused: (scan, message) => addToast(`${scan.name || scan.card || 'Kept scan'}: ${message}`, 'error'),
  });

  useEffect(() => {
    const date = todayIsoDate();
    Promise.all([
      apiClient.get<PublicHealthProgramme[]>('/public-health/programmes'),
      apiClient.get<PublicHealthSession[]>(`/public-health/sessions?from=${date}&to=${date}`),
    ])
      .then(([p, s]) => {
        // Programmes on today's calendar first, by start time.
        const sessions = (s || []).sort(byTime);
        const order = (x: PublicHealthProgramme) => { const i = sessions.findIndex((t) => t.programme_id === x.id); return i < 0 ? sessions.length : i; };
        setProgrammes((p || []).filter((x) => x.active).sort((a, b) => order(a) - order(b)));
        setToday(sessions);
      })
      .catch((err) => addToast((err as Error)?.message || 'Programmes could not be loaded.', 'error'))
      .finally(() => setLoading(false));
  }, [addToast]);

  const start = async (programme: PublicHealthProgramme) => {
    prepareSound();
    setOpening(programme.id);
    try {
      const session = await apiClient.post<PublicHealthSession>('/public-health/sessions', { programme_id: programme.id, held_on: todayIsoDate() });
      navigate(`/fit-for-duty/sessions/${session.id}?scan=1`);
    } catch (err) {
      addToast((err as Error)?.message || 'The session could not be opened.', 'error');
      setOpening('');
    }
  };

  return (
    <section className="app-panel mx-auto max-w-xl p-5 sm:p-6">
      <h2 className="wellness-section-title">Check-in</h2>
      <p className="mt-0.5 text-sm text-gray-600">{formatDate(todayIsoDate())}</p>
      {kept.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-950 ring-1 ring-inset ring-amber-200">
          <CloudOff size={16} aria-hidden="true" />
          <span className="font-semibold">{kept.length} kept on this phone</span>
          <button onClick={() => void send()} className="ml-auto font-semibold underline">Send now</button>
        </div>
      )}
      {loading ? <LoadingState label="Loading programmes…" /> : !programmes.length ? (
        <div className="mt-4"><EmptyState title="No programmes running." /></div>
      ) : (
        <ul className="mt-4 space-y-2">
          {programmes.map((p) => {
            const open = today.find((s) => s.programme_id === p.id);
            const cancelled = Boolean(open?.cancelled_at);
            const when = open?.planned ? [sessionTime(open), open.location] : [p.schedule, p.location];
            return (
              <li key={p.id}>
                <button
                  onClick={() => start(p)}
                  disabled={Boolean(opening) || cancelled}
                  className="flex w-full items-center gap-3 rounded-xl border border-gray-200 bg-white px-4 py-4 text-left shadow-sm transition hover:border-[#9bb5dc] hover:bg-[#f5f8fc] active:bg-[#eef3fb] disabled:opacity-60"
                >
                  <ScanLine size={22} className="shrink-0 text-brand" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className={`block font-semibold ${cancelled ? 'text-gray-400 line-through' : 'text-gray-900'}`}>{p.name}</span>
                    <span className="block truncate text-xs text-gray-500">{cancelled ? 'Cancelled' : when.filter(Boolean).join(' · ')}</span>
                  </span>
                  {open && open.attended > 0 && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800 ring-1 ring-inset ring-emerald-200">{open.attended} in</span>}
                  {opening === p.id ? <span className="text-xs text-gray-500">Opening…</span> : <ChevronRight size={18} className="text-gray-400" aria-hidden="true" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
