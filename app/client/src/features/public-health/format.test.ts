import { describe, expect, it } from 'vitest';
import { ageFrom, attendedText, formatBsbInput, looksLikeCard, payRunStatus, paysOf, percentText, share } from './format';

describe('Fit for Duty display helpers', () => {
    it('describes attendance against what was held', () => {
        expect(attendedText({ held: 4, attended: 3 })).toBe('3 of 4');
        expect(attendedText({ held: 0, attended: 0 })).toBe('—');
        expect(share({ available: 8, earned: 6 })).toBe(0.75);
        expect(share({ available: 0, earned: 0 })).toBeNull();
        expect(percentText(0.875)).toBe('88%');
        expect(percentText(null)).toBe('—');
    });

    it('tells a card code from a name', () => {
        expect(looksLikeCard('FFD-K7QM-2XPA')).toBe(true);
        expect(looksLikeCard('k7qm 2xpa')).toBe(true);
        expect(looksLikeCard('Mere')).toBe(false);
        expect(looksLikeCard('Ana Tsiode')).toBe(false);
        expect(looksLikeCard('Deiranauw')).toBe(false);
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

    it('pays the allowance when included, plus any repayment', () => {
        expect(paysOf({ active: true, amount: '100.00', repayment: 0 })).toBe(100);
        expect(paysOf({ active: false, amount: '100.00', repayment: 100 })).toBe(100);
        expect(paysOf({ active: true, amount: 150, repayment: 100 })).toBe(250);
    });

    it('names where a pay run stands', () => {
        expect(payRunStatus({ status: 'draft' }).label).toBe('Draft');
        expect(payRunStatus({ status: 'submitted', review_stage: 'submitted' }).label).toBe('Awaiting review');
        expect(payRunStatus({ status: 'submitted', review_stage: 'approved' }).label).toBe('Approved');
        expect(payRunStatus({ status: 'submitted', review_stage: 'rejected' }).label).toBe('Rejected');
    });
});
