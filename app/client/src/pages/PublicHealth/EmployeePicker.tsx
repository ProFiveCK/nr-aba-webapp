import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { apiClient } from '../../lib/api';
import { PORTAL_TEXT } from '../../features/public-health/format';
import { INPUT } from './fields';
import type { PublicHealthEmployeeMatch } from '../../features/public-health/types';

/**
 * Finds the participant's employee record (name, email or Payroll ID), so
 * they can sign in with that account to see their own Fit for Duty details.
 */
export function EmployeePicker({ value, label, onChange }: {
  value: string;
  /** What to show for the linked employee before any search. */
  label: string | null;
  onChange: (match: PublicHealthEmployeeMatch | null) => void;
}) {
  const [text, setText] = useState('');
  const [matches, setMatches] = useState<PublicHealthEmployeeMatch[]>([]);
  const [picked, setPicked] = useState<string | null>(label);

  useEffect(() => {
    const term = text.trim();
    if (term.length < 2) return undefined;
    const timer = window.setTimeout(() => {
      apiClient.get<PublicHealthEmployeeMatch[]>(`/public-health/employees?q=${encodeURIComponent(term)}`)
        .then((rows) => setMatches(rows || []))
        .catch(() => setMatches([]));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [text]);

  if (value) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
        <span className="min-w-0 truncate font-medium text-gray-900">{picked || 'Linked'}</span>
        <button type="button" onClick={() => { onChange(null); setPicked(null); setText(''); setMatches([]); }}
          className="rounded p-1 text-gray-500 hover:bg-gray-200 hover:text-gray-800" aria-label="Remove employee link">
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const shown = text.trim().length >= 2 ? matches : [];
  return (
    <div className="relative">
      <input type="search" value={text} onChange={(e) => setText(e.target.value)} className={INPUT}
        placeholder="Name, email or Payroll ID" autoComplete="off" aria-label="Find employee" />
      {shown.length > 0 && (
        <ul className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-xl border border-gray-200 bg-white shadow-lg">
          {shown.map((m) => (
            <li key={m.id}>
              <button type="button" disabled={Boolean(m.linked_participant)}
                onClick={() => { const text = [m.display_name, m.payroll_id].filter(Boolean).join(' · '); setPicked(text); onChange(m); }}
                className="block w-full px-3 py-2 text-left text-sm hover:bg-[#f5f8fc] disabled:cursor-not-allowed disabled:text-gray-400">
                <span className="font-medium">{m.display_name}</span>
                <span className="ml-2 text-xs text-gray-500">{[m.payroll_id, m.email, m.department_label].filter(Boolean).join(' · ')}</span>
                <span className="block text-xs text-gray-500">{m.linked_participant ? `Linked to ${m.linked_participant}` : PORTAL_TEXT[m.portal]}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
