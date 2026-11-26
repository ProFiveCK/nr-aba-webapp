import type { ReactNode } from 'react';
import { levelClass } from '../../features/public-health/format';

export const INPUT = 'wellness-input w-full';

/** A labelled form control with an optional hint or error underneath. */
export function Field({ label, hint, error, children, className = '' }: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={`block text-sm font-medium text-gray-700 ${className}`}>
      {label}
      <div className="mt-1">{children}</div>
      {error
        ? <p className="mt-1 text-xs font-medium text-rose-700">{error}</p>
        : hint && <p className="mt-1 text-xs font-normal text-gray-500">{hint}</p>}
    </label>
  );
}

/** A titled group of fields inside a form. */
export function FieldSet({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 text-xs font-bold uppercase tracking-wider text-gray-500">{title}</legend>
      {children}
    </fieldset>
  );
}

export function LevelBadge({ level, className = '' }: { level: string; className?: string }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-bold ring-1 ring-inset ${levelClass(level)} ${className}`}>{level}</span>;
}
