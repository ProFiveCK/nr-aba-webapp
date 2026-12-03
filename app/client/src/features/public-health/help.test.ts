import { describe, expect, it } from 'vitest';
import { HELP_TOPICS, helpTopicsFor } from './help';

const none = {
  isManager: false, canTakeAttendance: false, canRegister: false, canVerify: false, seesPay: false, seesProgramme: false, canManageLogins: false,
};
const headings = (topics: ReturnType<typeof helpTopicsFor>, id: string) =>
  topics.find((t) => t.id === id)?.parts.map((p) => p.heading).filter(Boolean);

describe('Fit for Duty help', () => {
  it('shows the programme manager every topic', () => {
    const pm = { ...none, isManager: true, canTakeAttendance: true, canRegister: true, seesPay: true, seesProgramme: true, canManageLogins: true };
    expect(helpTopicsFor(pm).map((t) => t.id)).toEqual(HELP_TOPICS.map((t) => t.id));
    expect(headings(helpTopicsFor(pm), 'pay')).toContain('Payment holds');
    expect(headings(helpTopicsFor(pm), 'calendar')).toEqual(['Planning sessions', 'Changes', 'On the day']);
    expect(headings(helpTopicsFor(pm), 'participants')).toContain('Moving up a level');
  });

  it('shows Edit staff check-in, participant updates and screening; pay runs only to read; not setup, logins or portal', () => {
    const entry = helpTopicsFor({ ...none, canTakeAttendance: true, canRegister: true, canVerify: true, seesPay: true, seesProgramme: true });
    const ids = entry.map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining(['start', 'participants', 'attendance', 'screening', 'routine']));
    for (const id of ['setup', 'logins', 'portal']) expect(ids).not.toContain(id);
    expect(headings(entry, 'pay')).toEqual(['Reading a pay run']);
    expect(headings(entry, 'participants')).toEqual(['Finding someone', 'Registering', 'A complete registration', 'Updating']);
    expect(headings(entry, 'levels')).toEqual([]);
    expect(headings(entry, 'routine')).toEqual(['Each session', 'Each week']);
  });

  it('shows view only how to read pay runs, not how to make them', () => {
    const viewer = helpTopicsFor({ ...none, seesPay: true, seesProgramme: true });
    expect(headings(viewer, 'pay')).toEqual(['Reading a pay run']);
    expect(headings(viewer, 'calendar')).toEqual([]);
    expect(viewer.map((t) => t.id)).not.toContain('attendance');
  });

  it('shows anyone else only how to get started', () => {
    expect(helpTopicsFor(none).map((t) => t.id)).toEqual(['start']);
  });

  it('has unique topics and closed bold marks', () => {
    expect(new Set(HELP_TOPICS.map((t) => t.id)).size).toBe(HELP_TOPICS.length);
    const texts = HELP_TOPICS.flatMap((t) => t.parts.flatMap((p) => [p.heading, p.text, ...(p.steps ?? []), ...(p.points ?? [])]))
      .filter((s): s is string => Boolean(s));
    for (const text of texts) expect((text.match(/\*\*/g) ?? []).length % 2, text).toBe(0);
  });
});
