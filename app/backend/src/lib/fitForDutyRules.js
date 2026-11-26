/**
 * Fit for Duty rules, in one place: when a goal counts as met, how far along
 * it is, when a participant is ready to move up a level, how BMI is worked
 * out, and when bank details are good enough to pay.
 *
 * The server applies these and sends the answers; the screens and printouts
 * show what they are given and never work any of it out again.
 */

/**
 * Fit for Duty levels, lowest first. LV0 = demoted, no payment. Defined here
 * so this module needs nothing else; config.js re-exports it.
 */
export const PUBLIC_HEALTH_TIERS = ['LV0', 'LV1', 'LV2', 'LV3'];

/** LV0 < LV1 < LV2 < LV3; anything unknown sorts after them. */
export function levelRank(level) {
  const index = PUBLIC_HEALTH_TIERS.indexOf(level);
  return index === -1 ? PUBLIC_HEALTH_TIERS.length : index;
}

/** The level above `level`, or null at the top. */
export function nextLevel(level) {
  return PUBLIC_HEALTH_TIERS[levelRank(level) + 1] ?? null;
}

/** Which way a goal on a measure points, from the way the measure improves. */
export function defaultComparator(direction) {
  if (direction === 'lower') return 'at_most';
  if (direction === 'higher') return 'at_least';
  return null;
}

const toNumber = (value) => (value === null || value === undefined || value === '' ? null : Number(value));

export function meetsTarget(comparator, value, target) {
  const v = toNumber(value);
  const t = toNumber(target);
  if (v === null || t === null || Number.isNaN(v) || Number.isNaN(t)) return false;
  return comparator === 'at_most' ? v <= t : v >= t;
}

/**
 * Where a goal stands, given the participant's latest value for its measure.
 *
 * Only a measurement taken on or after the day the goal was set counts: the
 * value before that is the baseline the goal was set against. Progress runs
 * from 0 at the baseline to 1 at the target, so a bar can show it; it is null
 * when there is no baseline to measure from.
 */
export function goalProgress(goal, latest) {
  const counts = latest && latest.assessed_on && String(latest.assessed_on) >= String(goal.set_on);
  const latestValue = counts ? toNumber(latest.value) : null;
  const met = latestValue !== null && meetsTarget(goal.comparator, latestValue, goal.target_value);
  const baseline = toNumber(goal.baseline_value);
  const target = toNumber(goal.target_value);
  let progress = null;
  if (met) {
    progress = 1;
  } else if (baseline !== null && target !== null) {
    const span = goal.comparator === 'at_most' ? baseline - target : target - baseline;
    if (span > 0) {
      const current = latestValue ?? baseline;
      const moved = goal.comparator === 'at_most' ? baseline - current : current - baseline;
      progress = Math.min(1, Math.max(0, moved / span));
    } else {
      progress = 0;
    }
  }
  return {
    latest_value: latestValue,
    latest_on: counts ? latest.assessed_on : null,
    met,
    progress,
  };
}

/**
 * The highest level a participant has earned through their goals, if it is
 * above the level they hold: there are open goals toward it, and every open
 * goal toward it or any level in between is met. Goals toward a level the
 * participant already holds are ignored.
 *
 * `goals` are open goals that already carry `met` (see goalProgress).
 */
export function readyLevel(currentLevel, goals) {
  const current = levelRank(currentLevel);
  const open = goals.filter((goal) => goal.status === 'open' && levelRank(goal.target_level) > current);
  let ready = null;
  for (const level of PUBLIC_HEALTH_TIERS) {
    const rank = levelRank(level);
    if (rank <= current) continue;
    const upTo = open.filter((goal) => levelRank(goal.target_level) <= rank);
    if (!upTo.some((goal) => goal.target_level === level)) continue;
    if (upTo.every((goal) => goal.met)) ready = level;
    else break;
  }
  return ready;
}

/** BMI to one decimal place, from weight in kg and height in cm. */
export function calculateBmi(weightKg, heightCm) {
  const weight = toNumber(weightKg);
  const height = toNumber(heightCm);
  if (!weight || !height || weight <= 0 || height <= 0) return null;
  const metres = height / 100;
  return Math.round((weight / (metres * metres)) * 10) / 10;
}

/**
 * Whether a participant can be paid by ABA: the same checks the ABA builder
 * makes (client/src/lib/generator-utils.ts), asked before the pay run, so the
 * officer is told who is missing details instead of "Row 12: BSB must be 6
 * digits".
 */
export function bankDetailsComplete(bsb, account) {
  const bsbDigits = String(bsb || '').replace(/[^0-9]/g, '');
  const accountText = String(account || '');
  const accountDigits = accountText.replace(/[^0-9]/g, '');
  return bsbDigits.length === 6
    && !/[^\d\s-]/.test(accountText)
    && accountDigits.length >= 5
    && accountDigits.length <= 9;
}
