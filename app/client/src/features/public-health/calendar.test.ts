import { describe, expect, it } from 'vitest';
import { addDays, addMonths, monthOf, sessionTime, weekOf, weekday } from './calendar';

describe('Fit for Duty calendar', () => {
  it('starts weeks on Monday', () => {
    // Wednesday 17 February 2027.
    expect(weekday('2027-02-17')).toBe(3);
    expect(weekOf('2027-02-17')).toEqual(['2027-02-15', '2027-02-16', '2027-02-17', '2027-02-18', '2027-02-19', '2027-02-20', '2027-02-21']);
    expect(weekOf('2027-02-21')[0]).toBe('2027-02-15');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
  });

  it('covers a whole month in whole weeks', () => {
    const weeks = monthOf('2027-02-17');
    expect(weeks[0][0]).toBe('2027-02-01');
    expect(weeks.at(-1)?.at(-1)).toBe('2027-02-28');
    expect(weeks).toHaveLength(4);
    const march = monthOf('2027-03-01');
    expect(march[0][0]).toBe('2027-03-01');
    expect(march.at(-1)?.at(-1)).toBe('2027-04-04');
  });

  it('moves a month at a time without spilling over', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2027-01-15', -1)).toBe('2026-12-15');
  });

  it('shows the time when there is one', () => {
    expect(sessionTime({ starts_at: '17:00', ends_at: '18:00' })).toBe('17:00–18:00');
    expect(sessionTime({ starts_at: '17:00', ends_at: null })).toBe('17:00');
    expect(sessionTime({ starts_at: null, ends_at: null })).toBe('');
  });
});
