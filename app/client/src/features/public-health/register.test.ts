import { describe, expect, it } from 'vitest';
import { cardKey } from './offlineScans';
import { mergeRegister, registerMatches, scanMessage } from './register';
import type { PublicHealthAttendee, PublicHealthScanResult } from './types';

const row = (id: string, at: string, out: string | null = null) => ({
  participant_id: id, full_name: id, recorded_at: at, checked_out_at: out,
}) as PublicHealthAttendee;

describe('the register at the door', () => {
  it('adds and updates people from changes, latest arrival first', () => {
    const merged = mergeRegister([row('a', '2026-12-04T09:00:00.000Z'), row('b', '2026-12-04T09:05:00.000Z')],
      [row('a', '2026-12-04T09:00:00.000Z', '2026-12-04T10:00:00.000Z'), row('c', '2026-12-04T09:02:00.000Z')]);
    expect(merged.map((r) => r.participant_id)).toEqual(['b', 'c', 'a']);
    expect(merged.find((r) => r.participant_id === 'a')?.checked_out_at).toBe('2026-12-04T10:00:00.000Z');
  });

  it('spots when the counts say something was missed', () => {
    const rows = [row('a', '2026-12-04T09:00:00.000Z', '2026-12-04T10:00:00.000Z'), row('b', '2026-12-04T09:05:00.000Z')];
    expect(registerMatches(rows, { attended: 2, checked_out: 1 })).toBe(true);
    expect(registerMatches(rows, { attended: 3, checked_out: 1 })).toBe(false);
    expect(registerMatches(rows, { attended: 2, checked_out: 2 })).toBe(false);
  });

  it('reads a card however the scanner or a person typed it', () => {
    expect(cardKey('FFD-K7QM-2XPA')).toBe('K7QM2XPA');
    expect(cardKey('ffd k7qm 2xpa')).toBe('K7QM2XPA');
    expect(cardKey('k7qm2xpa')).toBe('K7QM2XPA');
  });

  it('says who came and who left', () => {
    const participant = {
      id: 'a', full_name: 'Ana Example', participant_code: 'FFD-0001', current_level: 'LV1', ready_level: null,
      phase: { number: 2, held: 4, attended: 3 },
    } as unknown as PublicHealthScanResult['participant'];
    const reply = (fields: Partial<PublicHealthScanResult>) => ({
      result: 'recorded', recorded_at: null, participant, entry: null, attended: 1, checked_out: 0, ...fields,
    }) as PublicHealthScanResult;
    expect(scanMessage(reply({}))).toMatchObject({ tone: 'good', title: 'Ana Example', detail: 'FFD-0001 · LV1 · Phase 2: 3 of 4' });
    expect(scanMessage(reply({ result: 'checked_out' }))).toMatchObject({ tone: 'good', title: 'Ana Example checked out' });
    expect(scanMessage(reply({ result: 'already', entry: row('a', '2026-12-04T09:00:00Z', '2026-12-04T10:40:00Z') })).title).toBe('Ana Example has checked out');
    expect(scanMessage(reply({ result: 'already', recorded_at: '2026-12-04T09:00:00+12:00' })))
      .toMatchObject({ title: 'Ana Example is already in', detail: 'FFD-0001 · LV1 · Phase 2: 3 of 4 · in at 9:00 am' });
  });
});
