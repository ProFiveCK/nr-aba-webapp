import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Modal, ModalActions } from '../../components/Ui';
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

/** Asks for a short reason, as for a payment hold or a returned payment. */
export function ReasonDialog({ title, onSave, onClose }: {
  title: string;
  onSave: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={title} onClose={onClose} closeDisabled={saving} size="sm">
      <form className="space-y-4" onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        setError('');
        try {
          await onSave(reason.trim());
        } catch (err) {
          setError((err as Error)?.message || 'It could not be saved.');
          setSaving(false);
        }
      }}>
        <Field label="Reason">
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} className={INPUT} autoFocus />
        </Field>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" loading={saving} disabled={!reason.trim()}>Save</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
