import { describe, expect, it } from 'vitest';
import { convertWbcFjCsvToFmis } from './wbcFjConverter';

function convertRow(debit: string, credit: string): string {
    return convertWbcFjCsvToFmis(`Current,ACC1,FJD,01112026,NARR,${debit},${credit},5000.00`).content.split('\r\n')[2];
}

describe('convertWbcFjCsvToFmis', () => {
    it.each([
        ['1000.00', '-1000.00'],
        ['"1,000.00"', '-1000.00'],
        ['-1000.00', '-1000.00'],
        ['1000.00 CR', '-1000.00'],
        ['$1000.00', '-1000.00'],
    ])('writes credit %s as a negative D001', (credit, amount) => {
        expect(convertRow('', credit)).toBe(`ACC1,D001,01/11/2026,,${amount},,,,NARR,,`);
    });

    it.each(['0.00', '-'])('treats a %j debit as blank on a credit row', (debit) => {
        expect(convertRow(debit, '500.00')).toBe('ACC1,D001,01/11/2026,,-500.00,,,,NARR,,');
    });

    it.each([
        ['250.50', '250.50'],
        ['-250.50', '250.50'],
    ])('writes debit %s as a positive C001', (debit, amount) => {
        expect(convertRow(debit, '')).toBe(`ACC1,C001,01/11/2026,,${amount},,,,NARR,,`);
    });
});
