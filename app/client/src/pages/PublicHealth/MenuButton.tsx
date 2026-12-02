import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Left out of the menu, for an action this person may not take. */
  hidden?: boolean;
  danger?: boolean;
}

/**
 * A button that opens a short list of actions, so a screen shows one button
 * instead of several. Closes on a choice, Escape or a click elsewhere.
 */
export function MenuButton({ label, items, heading, primary = false }: {
  label: string;
  items: MenuItem[];
  /** What the actions apply to, shown at the top of the list. */
  heading?: string;
  primary?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const shown = items.filter((item) => !item.hidden);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  if (!shown.length) return null;
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}
        className={`toolbar-button ${primary ? 'wellness-primary' : ''}`}>
        {label}<ChevronDown size={15} aria-hidden="true" />
      </button>
      {open && (
        <div role="menu" aria-label={label} className="absolute right-0 z-30 mt-1.5 min-w-56 rounded-xl border border-gray-200 bg-white p-1.5 shadow-xl">
          {heading && <div className="px-2.5 pb-1 pt-0.5 text-xs font-semibold text-gray-500">{heading}</div>}
          {shown.map((item) => (
            <button key={item.label} type="button" role="menuitem" disabled={item.disabled}
              onClick={() => { setOpen(false); item.onSelect(); }}
              className={`block w-full rounded-lg px-2.5 py-2 text-left text-sm disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-transparent ${
                item.danger ? 'text-rose-700 hover:bg-rose-50' : 'text-gray-700 hover:bg-[#eef3fb] hover:text-brand'}`}>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
