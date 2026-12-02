import type { useFitForDutyAccess } from './format';

/**
 * The Fit for Duty help centre: how to set up and run the programme. Each
 * topic and part says which access it is for, using the same flags as the
 * tabs (useFitForDutyAccess), so people read only about what they can do.
 * `**words**` are shown bold, for the names of buttons and tabs.
 */

type Access = ReturnType<typeof useFitForDutyAccess>;
type Who = 'everyone' | { [K in keyof Access]: Access[K] extends boolean ? K : never }[keyof Access];

export interface HelpPart {
  heading?: string;
  text?: string;
  steps?: string[];
  points?: string[];
  /** Narrower than the topic: only these see this part. */
  who?: Who[];
}

export interface HelpTopic {
  id: string;
  title: string;
  who: Who[];
  parts: HelpPart[];
}

const OFFICER: Who[] = ['isManager'];

export const HELP_TOPICS: HelpTopic[] = [
  {
    id: 'start',
    title: 'Getting started',
    who: ['everyone'],
    parts: [
      {
        points: [
          'Sign in with your email, then open **Fit for Duty**.',
          'You see only the tabs your access allows.',
          'Forgotten password or the wrong access: ask your programme manager.',
        ],
      },
    ],
  },
  {
    id: 'setup',
    title: 'Programme setup',
    who: OFFICER,
    parts: [
      {
        text: 'Do these once, in order, before the first session.',
        steps: [
          '**Settings → Payment details:** the 2-digit department code and the funding account reference. No ABA file can be made without them.',
          '**Settings → Programme settings:** Expected participants (640).',
          '**Settings → Levels:** the allowance per fortnight for LV1 to LV3, and for every level the phase length in weeks and the attendance needed (%). LV0 is never paid.',
          '**Settings → Screening checklist:** each item the clinical lead names. Until there is one, a complete registration counts as verified.',
          '**Programmes → Add programme:** one per activity, with its category, when, where and points per session (10). Tick **Check-out** only where it is needed.',
          '**Calendar → Plan sessions:** each programme\'s sessions.',
          '**Settings → Objectives:** each objective, what measures it and the target.',
          '**Logins:** add your staff.',
          '**Participants:** register or import everyone, then **Actions → Print cards**.',
          'Run one small session end to end before the first large one.',
        ],
      },
      {
        heading: 'Kept by the main administrator',
        points: [
          'Your own login and password.',
          'Treasury review of the ABA files.',
          'Logins that also use other apps.',
        ],
      },
    ],
  },
  {
    id: 'logins',
    title: 'Staff logins',
    who: ['canManageLogins'],
    parts: [
      {
        heading: 'Which access to give',
        points: [
          '**Programme officer:** Manage participants, programmes, levels and pay runs.',
          '**Data entry:** Register and update participants, and Take attendance.',
          '**Attendance staff:** Take attendance. No bank details or pay runs.',
          '**Clinic screening staff:** Verify health screening.',
          '**Manager who only reads:** View only. No changes, no bank details.',
        ],
      },
      {
        heading: 'Add a login',
        steps: [
          '**Logins → Add login**: their name, email and access.',
          'The temporary password shows once. Give it to them with the sign-in address.',
          'They sign in with their email and choose their own password.',
        ],
      },
      {
        heading: 'Change, deactivate or reset',
        points: [
          '**Change:** tick or untick access. Untick **Active** when someone leaves; they are signed out at once.',
          '**Reset password:** a new temporary password, shown once.',
          'An email that already has a login: the main administrator adds Fit for Duty to it.',
        ],
      },
    ],
  },
  {
    id: 'participants',
    title: 'Participants',
    who: ['seesProgramme', 'canRegister', 'canVerify'],
    parts: [
      {
        heading: 'Finding someone',
        points: [
          'Search by name, FFD ID, department or village, and filter by status, level and department.',
          'Filters such as **Registration incomplete** and **Screening pending** list who needs attention.',
          '**Actions** works on the people ticked, or on everyone shown when none are ticked: print the list or their cards, and more.',
        ],
      },
      {
        heading: 'Registering',
        who: ['canRegister'],
        points: [
          '**Register participant** for one person. A warning shows if they may already be registered.',
          '**Import → Import Excel** takes an .xlsx file with a Master sheet, up to 300 rows. **Import CSV** is also available. Anyone already registered with the same name and date of birth is skipped.',
          'New participants start at LV0, unpaid, with an FFD ID and a card.',
        ],
      },
      {
        heading: 'A complete registration',
        who: ['canRegister'],
        text: 'Date of birth, phone, department, emergency contact (name and phone) and bank details.',
      },
      {
        heading: 'Updating',
        who: ['canRegister'],
        points: [
          'One person: open their record, then **Edit details**.',
          'Many people: tick them or filter the list, **Actions → Update in a spreadsheet**, download the sheet, edit it and upload it (up to 1,000 rows). Blank cells change nothing. Every row is saved, or none.',
          'Bank details are not in the sheet. Change them on each record.',
        ],
      },
      {
        heading: 'Possible duplicates',
        who: OFFICER,
        text: 'Listed on the Participants page. Select **Not a duplicate** when they are different people.',
      },
      {
        heading: 'Moving up a level',
        who: OFFICER,
        steps: [
          'At LV0, a complete registration and screening make someone **Ready for LV1**. Above LV0, a phase met makes them ready for the next level.',
          'Filter by **Ready to move up**, then **Actions → Move up a level**. Each person moves to their own next level; anyone ticked who is not ready stays.',
          'One person: **Move to** on their record.',
        ],
      },
      {
        heading: 'Leaving the programme',
        who: OFFICER,
        points: [
          '**More → Deactivate participant** on the record, with the reason they are leaving, leaves them out of new pay runs and stops their card. **Reactivate** brings them back.',
          '**More → Delete participant** only works for someone with no attendance and no pay runs.',
        ],
      },
    ],
  },
  {
    id: 'calendar',
    title: 'Calendar',
    who: ['seesProgramme'],
    parts: [
      {
        points: [
          '**Calendar** shows each week or month\'s sessions: time, programme and venue, and the attendance against its target.',
          'Select a session for its officer, instructor, capacity and target.',
        ],
      },
      {
        heading: 'Planning sessions',
        who: OFFICER,
        steps: [
          '**Plan sessions**: the programme and date. For a regular session, tick **Repeat weekly**, choose the days and the last date.',
          'Add the time, venue, responsible officer, instructor, capacity and attendance target.',
          'Planning the same days again changes their details.',
        ],
      },
      {
        heading: 'Changes',
        who: OFFICER,
        points: [
          '**Edit** a session to change its time, venue or people, or move it to another day before anyone has attended.',
          '**Cancel session** with a reason. It counts against no one. **Reinstate** brings it back.',
          '**Delete** removes one planned by mistake.',
        ],
      },
      {
        heading: 'On the day',
        who: ['canTakeAttendance'],
        text: 'Select today\'s session, then **Open register**. A cancelled session cannot take attendance.',
      },
    ],
  },
  {
    id: 'attendance',
    title: 'Check-in and attendance',
    who: ['canTakeAttendance'],
    parts: [
      {
        heading: 'At a session',
        steps: [
          'Open **Check-in** and choose today\'s programme.',
          'Scan each card with the camera or a handheld scanner, or type the card code.',
          'No card: type their name or FFD ID.',
          'Phones on the same programme share one register. A second scan shows **Already checked in**.',
          'Programmes with check-out: the next scan of a card checks that person out.',
        ],
      },
      {
        heading: 'No signal',
        text: 'Scans are kept on the phone and sent when the signal returns. **Send now** sends them straight away. Stay signed in until they have gone.',
      },
      {
        heading: 'After the session',
        points: [
          '**Record a past session** (on the programme) opens a register for an earlier date.',
          '**Enter paper register** adds a paper list in one go.',
          'Take a mistake off the register with the cross beside the name. Every change is kept with who made it.',
        ],
      },
      {
        heading: 'Cards',
        points: [
          '**Actions → Print cards** on the Participants page prints the active people ticked or shown, 10 to an A4 sheet.',
          '**Print card** on a record prints one.',
        ],
      },
      {
        who: OFFICER,
        text: 'Lost card: **Replace** on the record issues a new one. The old card stops working.',
      },
    ],
  },
  {
    id: 'screening',
    title: 'Health screening',
    who: ['canVerify', 'isManager'],
    parts: [
      {
        who: ['canVerify'],
        steps: [
          'Open the participant\'s record.',
          'Under **Screening**, select **Completed** and the date, or **Not applicable**.',
          '**Undo** sets an item back to pending.',
        ],
      },
      {
        who: OFFICER,
        text: 'The items are set in **Settings → Screening checklist**. Only staff with Verify health screening can record them.',
      },
    ],
  },
  {
    id: 'levels',
    title: 'Levels and progress',
    who: ['seesProgramme'],
    parts: [
      {
        text: 'Each level runs in phases. A phase is met by earning the attendance share set for the level.',
        points: [
          '**Progress** shows everyone by level, who is **Ready to move up**, and who has had **No attendance in 2 weeks**. **Download CSV** exports it.',
          'A record shows this phase\'s points, the sessions missed, completed phases and level history.',
        ],
      },
      {
        heading: 'Changing a level',
        who: OFFICER,
        text: '**More → Change level** on the record, with a reason. It is kept with your name and the date.',
      },
      {
        heading: 'Absences and medical exemptions',
        who: OFFICER,
        steps: [
          'On the record, **Absences and exemptions → Add**.',
          'Choose Approved absence or Medical exemption, the days and the reason.',
          'Sessions missed in those days count neither for nor against progress. Pay is unchanged.',
        ],
      },
    ],
  },
  {
    id: 'portal',
    title: 'Participant portal',
    who: OFFICER,
    parts: [
      {
        text: 'Participants sign in at {site}/my-fit-for-duty with their FFD ID and a password.',
      },
      {
        heading: 'Set up a sign-in',
        steps: [
          'On the record, **Portal sign-in → Set up sign-in**. Active participants only.',
          'The temporary password shows once. **Print slip** to hand it over.',
          'They choose their own password at first sign-in.',
        ],
      },
      {
        heading: 'Problems',
        points: [
          '**Forgotten password:** **Reset password** on the record.',
          '**Locked out:** 5 wrong passwords lock it for 15 minutes. A reset clears it.',
          '**Deactivated:** they cannot sign in until reactivated.',
        ],
      },
      {
        heading: 'What they see',
        text: 'Their card, level, this phase\'s progress, attendance, level history, allowance, and the last 3 digits of the account they are paid to.',
      },
    ],
  },
  {
    id: 'pay',
    title: 'Pay runs',
    who: ['seesPay'],
    parts: [
      {
        heading: 'Each fortnight',
        who: OFFICER,
        steps: [
          '**Pay runs → New pay run** and the pay date. A date within 13 days of another run is refused.',
          'Everyone active is listed at their level. They are ticked unless at LV0, held, or they attended none of the sessions in the 14 days before.',
          'Tick or untick, then **Save changes**. **More → Update amounts** brings a draft up to date and keeps your ticks.',
          'Clear any alert: bank details incomplete, or no allowance set.',
          '**Generate ABA** sends the file to Treasury.',
          'If Treasury rejects it, the reason shows on the run. **Reopen**, fix it, and generate it again.',
        ],
      },
      {
        heading: 'Reading a pay run',
        points: [
          'The summary shows totals by level, department and village, and **Changes since** the run before: who is newly paid, no longer paid, or paid differently.',
          '**Print Summary** prints all of it.',
          '**Projected cost** (on Pay runs) shows the cost each fortnight and to 30 June, now and at 640 participants.',
          'Each participant\'s record lists their **Payments**.',
        ],
      },
      {
        heading: 'Payment holds',
        who: OFFICER,
        text: '**More → Hold payment** on a record, with a reason, leaves the person out of pay runs, including drafts they are in. **Release** pays them again.',
      },
      {
        heading: 'Returned payments',
        who: OFFICER,
        steps: [
          'Open the approved pay run and select **Returned** on the person\'s row, with the reason.',
          'It is repaid in the next draft pay run, unless their payment is held.',
          '**Undo** removes one recorded by mistake, until its repayment has been sent.',
        ],
      },
    ],
  },
  {
    id: 'reports',
    title: 'Dashboard and reports',
    who: ['seesProgramme'],
    parts: [
      {
        text: 'The **Dashboard** covers any reporting period you choose.',
        points: [
          'Registered against 640, active and inactive, complete and incomplete, screened and pending.',
          'Active participants by level.',
          'By department: registrations against target and attendance rate.',
          'By month: sessions, check-ins and people attended.',
        ],
      },
      {
        heading: 'Monitoring',
        text: '**Monitoring** evaluates the programme over a period you choose.',
        points: [
          '**Objectives**: each against its target, met or not.',
          '**Participation** is the share of participants who attended at least once; **attendance** the share of sessions they attended; **retention** the share who did not leave.',
          '**Phases by level**: phases completed, passed, and people moved up.',
          '**By department** and **by month**, with a chart of the monthly trend.',
        ],
      },
    ],
  },
  {
    id: 'routine',
    title: 'Routine',
    who: ['canTakeAttendance', 'canRegister', 'isManager'],
    parts: [
      {
        heading: 'Each session',
        who: ['canTakeAttendance'],
        points: [
          'Phones charged, with mobile data, and signed in.',
          'Everyone scanning opens the same programme in **Check-in**.',
          'Afterwards: kept scans sent, paper registers entered.',
        ],
      },
      {
        heading: 'Each week',
        who: ['canRegister'],
        points: ['**Registration incomplete**: chase the missing details.'],
      },
      {
        heading: 'Each week, officers',
        who: OFFICER,
        points: [
          '**Screening pending**: book the clinic staff.',
          '**Ready to move up**: **Actions → Move up a level**.',
          '**No attendance in 2 weeks**: follow up, and record any approved absence.',
        ],
      },
      {
        heading: 'Each fortnight, before the pay date',
        who: OFFICER,
        points: [
          '**Ready to move up**: move them up first, so the pay run pays the new level.',
          'Create the pay run, clear the alerts, **Generate ABA**.',
          'Check Treasury\'s decision.',
        ],
      },
      {
        heading: 'Each month',
        who: OFFICER,
        points: [
          'The Calendar for the month ahead.',
          'The Dashboard for the month and by department.',
          'The possible duplicates.',
        ],
      },
    ],
  },
];

const allowed = (who: Who[], access: Access) => who.some((key) => key === 'everyone' || access[key] === true);

/** The topics and parts this person's access covers, in order. */
export function helpTopicsFor(access: Access): HelpTopic[] {
  return HELP_TOPICS
    .filter((topic) => allowed(topic.who, access))
    .map((topic) => ({ ...topic, parts: topic.parts.filter((part) => !part.who || allowed(part.who, access)) }))
    .filter((topic) => topic.parts.length > 0);
}
