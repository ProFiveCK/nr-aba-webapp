import { describe, expect, it } from 'vitest';
import { convertRblInCsvToFmis } from './rblInConverter';

const account = '409000123456';

function convertRow(withdrawal: string, deposit: string, date = '01/11/2026'): string {
    const csv = [
        `Statement Of Transactions in Account Number:,${account}`,
        'Transaction Date,Transaction Details,Cheque ID,Value Date,Withdrawl Amt,Deposit Amt,Balance (₹)',
        `${date},NEFT,123,01/11/2026,${withdrawal},${deposit},5000.00`,
        'Statement Summary',
    ].join('\n');
    return convertRblInCsvToFmis(csv).content.split('\r\n')[2];
}

describe('convertRblInCsvToFmis', () => {
    it.each([
        ['1000.00', '-1000.00'],
        ['"1,00,000.00"', '-100000.00'],
        ['-1000.00', '-1000.00'],
        ['1000.00 Cr', '-1000.00'],
        ['INR 1000.00', '-1000.00'],
        ['₹ 1 000.00', '-1000.00'],
    ])('writes deposit %s as a negative DEP', (deposit, amount) => {
        expect(convertRow('', deposit)).toBe(`${account},DEP,01/11/2026,123,${amount},,,,NEFT,,`);
    });

    it.each(['0.00', '-', ' '])('treats a %j withdrawal as blank on a deposit row', (withdrawal) => {
        expect(convertRow(withdrawal, '500.00')).toBe(`${account},DEP,01/11/2026,123,-500.00,,,,NEFT,,`);
    });

    it.each([
        ['250.50', '250.50'],
        ['-250.50', '250.50'],
        ['"1,250.00 Dr"', '1250.00'],
    ])('writes withdrawal %s as a positive CHQ', (withdrawal, amount) => {
        expect(convertRow(withdrawal, '')).toBe(`${account},CHQ,01/11/2026,123,${amount},,,,NEFT,,`);
    });

    it.each(['1/11/2026', '01-11-2026'])('pads the date %s to DD/MM/YYYY', (date) => {
        expect(convertRow('250', '', date)).toBe(`${account},CHQ,01/11/2026,123,250.00,,,,NEFT,,`);
    });
});
