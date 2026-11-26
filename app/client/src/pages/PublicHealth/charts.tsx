import { Check } from 'lucide-react';
import { formatDate } from '../../lib/date';
import { formatValue } from '../../features/public-health/format';
import type { PublicHealthKpi } from '../../features/public-health/types';

/**
 * A measure's trend across check-ins: a thin line in a recessive grey, with
 * the latest reading picked out in the brand colour. One series, so no legend;
 * the tile's title names it. Each reading has a hover title, and the check-in
 * history table on the same page is the full table view.
 */
export function Sparkline({ kpi, points, width = 96, height = 34 }: {
  kpi: PublicHealthKpi;
  points: { date: string; value: number }[];
  width?: number;
  height?: number;
}) {
  if (points.length < 2) return null;
  const pad = 6;
  const values = points.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (i: number) => pad + (i * (width - pad * 2)) / (points.length - 1);
  const y = (v: number) => (max === min ? height / 2 : pad + ((max - v) * (height - pad * 2)) / span);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const first = points[0];
  const last = points[points.length - 1];
  const label = `${kpi.label} over ${points.length} check-ins: ${formatValue(kpi, first.value)} on ${formatDate(first.date)} to ${formatValue(kpi, last.value)} on ${formatDate(last.date)}`;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} className="shrink-0">
      <path d={path} fill="none" stroke="#94a3b8" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
      {points.map((p, i) => {
        const latest = i === points.length - 1;
        return (
          <g key={`${p.date}-${i}`}>
            {latest
              ? <circle cx={x(i)} cy={y(p.value)} r={4} fill="var(--color-brand)" stroke="white" strokeWidth={2} />
              : <circle cx={x(i)} cy={y(p.value)} r={2} fill="#94a3b8" />}
            {/* A wider target than the dot, so the reading is easy to hover. */}
            <circle cx={x(i)} cy={y(p.value)} r={9} fill="transparent">
              <title>{`${formatDate(p.date)}: ${formatValue(kpi, p.value)}`}</title>
            </circle>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * How far a goal has come from its baseline toward its target. The track is a
 * light step of the fill's own hue; a met goal says so in words and an icon,
 * not by colour alone.
 */
export function GoalMeter({ progress, met, label }: { progress: number | null; met: boolean; label: string }) {
  const share = met ? 1 : Math.max(0, Math.min(1, progress ?? 0));
  return (
    <div className="flex items-center gap-2">
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        aria-valuetext={met ? 'Met' : progress === null ? 'Not yet measured against a baseline' : `${Math.round(share * 100)}% of the way`}
        className={`h-2 min-w-16 flex-1 overflow-hidden rounded-full ${met ? 'bg-emerald-100' : 'bg-[#dbe4f3]'}`}
      >
        <div
          className={`h-full rounded-full ${met ? 'bg-emerald-600' : 'bg-brand'}`}
          style={{ width: `${share * 100}%` }}
        />
      </div>
      {met
        ? <span className="inline-flex items-center gap-0.5 text-xs font-semibold text-emerald-700"><Check size={14} aria-hidden="true" />Met</span>
        : <span className="w-9 text-right text-xs font-semibold tabular-nums text-gray-600">{progress === null ? '—' : `${Math.round(share * 100)}%`}</span>}
    </div>
  );
}
