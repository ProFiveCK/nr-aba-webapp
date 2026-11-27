import { useMemo } from 'react';
import { Check } from 'lucide-react';
import type { AttendanceTally } from '../../features/public-health/types';
import { attendedText, share } from '../../features/public-health/format';
import { QUIET, qrPath } from './qr';

/**
 * Attendance so far against what was held, as "3 of 4" and a bar of the
 * points earned. Being on track says so in words, not by colour alone.
 */
export function AttendanceMeter({ tally, onTrack, label, compact = false }: {
  tally: AttendanceTally;
  onTrack?: boolean;
  label: string;
  compact?: boolean;
}) {
  const value = share(tally);
  const fill = value === null ? 0 : Math.max(0, Math.min(1, value));
  const tone = onTrack === undefined ? 'bg-brand' : onTrack ? 'bg-emerald-600' : 'bg-amber-500';
  return (
    <div className={`flex items-center gap-2 ${compact ? 'w-36' : ''}`}>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fill * 100)}
        aria-valuetext={tally.held ? `${attendedText(tally)} sessions` : 'No sessions held yet'}
        className="h-2 min-w-12 flex-1 overflow-hidden rounded-full bg-[#dbe4f3]"
      >
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${fill * 100}%` }} />
      </div>
      <span className="whitespace-nowrap text-xs font-semibold tabular-nums text-gray-700">
        {attendedText(tally)}
        {onTrack && tally.held > 0 && <Check size={13} className="ml-0.5 inline text-emerald-700" aria-label="on track" />}
      </span>
    </div>
  );
}

/** A participant's card code as a QR code, drawn on the page. */
export function QrCode({ text, className = '' }: { text: string; className?: string }) {
  const { size, path } = useMemo(() => qrPath(text), [text]);
  const box = size + QUIET * 2;
  return (
    <svg viewBox={`-${QUIET} -${QUIET} ${box} ${box}`} className={className} shapeRendering="crispEdges" role="img" aria-label={`QR code for card ${text}`}>
      <rect x={-QUIET} y={-QUIET} width={box} height={box} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
