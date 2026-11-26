import { describe, expect, it } from 'vitest';
import { ageFrom, change, formatBsbInput, formatValue, goalText, healthyRangeText, rangeFlag } from './format';
import type { PublicHealthKpi } from './types';

const kpi = (overrides: Partial<PublicHealthKpi> = {}): PublicHealthKpi => ({
    id: 'k', code: 'waist', label: 'Waist circumference', unit: 'cm', decimals: 1, direction: 'lower',
    healthy_min: null, healthy_max: null, min_value: 40, max_value: 250, calculation: null,
    description: null, active: true, sort_order: 0, ...overrides,
});

describe('Fit for Duty display helpers', () => {
    it('formats values to the measure\'s decimals and unit', () => {
        expect(formatValue(kpi(), 94)).toBe('94.0 cm');
        expect(formatValue(kpi({ decimals: 0, unit: 'mmHg' }), 121.4)).toBe('121 mmHg');
        expect(formatValue(kpi(), null)).toBe('—');
    });

    it('says whether a change is for the better, by the way the measure improves', () => {
        expect(change(kpi(), 104, 98)).toEqual({ delta: -6, better: true, text: '−6.0 cm' });
        expect(change(kpi({ direction: 'higher', unit: 'm', decimals: 0 }), 300, 280)).toEqual({ delta: -20, better: false, text: '−20 m' });
        expect(change(kpi({ direction: 'none' }), 170, 171)?.better).toBeNull();
        expect(change(kpi(), 100, 100)?.better).toBeNull();
        expect(change(kpi(), undefined, 100)).toBeNull();
    });

    it('flags values outside the healthy range only when one is set', () => {
        const bmi = kpi({ healthy_min: 18.5, healthy_max: 24.9 });
        expect(rangeFlag(bmi, 30.9)).toBe('above');
        expect(rangeFlag(bmi, 17)).toBe('below');
        expect(rangeFlag(bmi, 22)).toBeNull();
        expect(rangeFlag(kpi(), 300)).toBeNull();
        expect(healthyRangeText(bmi)).toBe('18.5–24.9 cm');
        expect(healthyRangeText(kpi({ healthy_max: 5 }))).toBe('up to 5.0 cm');
    });

    it('describes goals in words', () => {
        expect(goalText({ comparator: 'at_most', target_value: 95 }, kpi())).toBe('at most 95.0 cm');
        expect(goalText({ comparator: 'at_least', target_value: 400 })).toBe('at least 400');
    });

    it('works out age in whole years from the date of birth', () => {
        const today = new Date(2026, 10, 26);
        expect(ageFrom('1985-11-26', today)).toBe(41);
        expect(ageFrom('1985-11-27', today)).toBe(40);
        expect(ageFrom(null, today)).toBeNull();
    });

    it('formats a BSB as it is typed', () => {
        expect(formatBsbInput('064000')).toBe('064-000');
        expect(formatBsbInput('06')).toBe('06');
        expect(formatBsbInput('064-0001234')).toBe('064-000');
    });
});
