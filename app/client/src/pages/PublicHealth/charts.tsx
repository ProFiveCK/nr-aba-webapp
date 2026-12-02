import { useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import type { AttendanceTally, PublicHealthMonitoring } from '../../features/public-health/types';
import { attendedText, rateText, share } from '../../features/public-health/format';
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

type Month = PublicHealthMonitoring['months'][number];

/** The two monthly rates, each with its own colour and marker shape, so neither relies on colour alone. */
const TREND_SERIES = [
  { key: 'participation', label: 'Participation', color: '#2a78d6', shape: 'circle' },
  { key: 'attendance', label: 'Attendance', color: '#eb6834', shape: 'square' },
] as const;

const PLOT_TOP = 12;
const PLOT_HEIGHT = 150;
const CHART_HEIGHT = PLOT_TOP + PLOT_HEIGHT + 26;
const yOf = (value: number) => PLOT_TOP + PLOT_HEIGHT * (1 - value / 100);

const monthLabel = (month: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-AU', { ...options, timeZone: 'UTC' });

function Marker({ shape, x, y, color }: { shape: 'circle' | 'square'; x: string; y: number; color: string }) {
  // A 2px surface ring keeps markers apart where the lines meet.
  return shape === 'circle'
    ? <circle cx={x} cy={y} r={5} fill={color} stroke="#fff" strokeWidth={2} />
    : <svg x={x} y={y} overflow="visible"><rect x={-5} y={-5} width={10} height={10} rx={1.5} fill={color} stroke="#fff" strokeWidth={2} /></svg>;
}

/**
 * Participation and attendance (%) by month on one 0-100% scale. Hovering
 * or focusing a month shows its figures; the table beside it holds them all.
 */
export function TrendChart({ months }: { months: Month[] }) {
  const [shown, setShown] = useState<number | null>(null);
  const n = months.length;
  const xOf = (i: number) => `${((i + 0.5) * 100) / n}%`;
  const labelEvery = Math.ceil(n / 12);
  const active = shown === null ? null : months[shown];

  return (
    <figure className="m-0">
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600">
        {TREND_SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <svg width="14" height="14" aria-hidden="true">
              {s.shape === 'circle' ? <circle cx="7" cy="7" r="5" fill={s.color} /> : <rect x="2" y="2" width="10" height="10" rx="1.5" fill={s.color} />}
            </svg>
            {s.label} (%)
          </span>
        ))}
      </figcaption>
      <div className="relative mt-2 flex">
        <div className="relative w-10 shrink-0 text-right text-[11px] tabular-nums text-gray-500" aria-hidden="true">
          {[100, 50, 0].map((v) => <span key={v} className="absolute right-2 -translate-y-1/2" style={{ top: yOf(v) }}>{v}%</span>)}
        </div>
        <div className="relative min-w-0 flex-1">
          <svg width="100%" height={CHART_HEIGHT} role="img" aria-label="Participation and attendance by month" onMouseLeave={() => setShown(null)}>
            {[100, 50, 0].map((v) => <line key={v} x1="0" x2="100%" y1={yOf(v)} y2={yOf(v)} stroke="#e5e7eb" strokeWidth={1} />)}
            {active && <line x1={xOf(shown!)} x2={xOf(shown!)} y1={PLOT_TOP} y2={PLOT_TOP + PLOT_HEIGHT} stroke="#9ca3af" strokeWidth={1} />}
            {TREND_SERIES.map((s) => months.slice(1).map((m, i) => {
              const a = months[i][s.key];
              const b = m[s.key];
              return a === null || b === null ? null : (
                <line key={`${s.key}-${m.month}`} x1={xOf(i)} x2={xOf(i + 1)} y1={yOf(a)} y2={yOf(b)}
                  stroke={s.color} strokeWidth={2} strokeLinecap="round" />
              );
            }))}
            {TREND_SERIES.map((s) => months.map((m, i) => (m[s.key] === null ? null
              : <Marker key={`${s.key}-${m.month}`} shape={s.shape} x={xOf(i)} y={yOf(m[s.key]!)} color={s.color} />)))}
            {months.map((m, i) => (i % labelEvery ? null : (
              <text key={m.month} x={xOf(i)} y={CHART_HEIGHT - 6} textAnchor="middle" className="fill-gray-500 text-[11px]">
                {monthLabel(m.month, { month: 'short' })}
              </text>
            )))}
            {months.map((m, i) => (
              <rect key={m.month} x={`${(i * 100) / n}%`} width={`${100 / n}%`} y={0} height={CHART_HEIGHT} fill="transparent"
                tabIndex={0} aria-label={`${monthLabel(m.month, { month: 'long', year: 'numeric' })}: participation ${rateText(m.participation)}, attendance ${rateText(m.attendance)}`}
                onMouseEnter={() => setShown(i)} onFocus={() => setShown(i)} onBlur={() => setShown(null)} className="outline-none" />
            ))}
          </svg>
          {active && (
            <div className="pointer-events-none absolute top-0 z-10 w-max -translate-x-1/2 rounded-lg bg-gray-900 px-2.5 py-1.5 text-xs text-white shadow-lg"
              style={{ left: `clamp(4.5rem, ${((shown! + 0.5) * 100) / n}%, calc(100% - 4.5rem))` }}>
              <div className="font-semibold">{monthLabel(active.month, { month: 'long', year: 'numeric' })}</div>
              {TREND_SERIES.map((s) => (
                <div key={s.key} className="flex items-center gap-1.5 tabular-nums">
                  <span className="inline-block h-2 w-2 rounded-full" style={{ background: s.color }} />
                  {s.label} {rateText(active[s.key])}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </figure>
  );
}
