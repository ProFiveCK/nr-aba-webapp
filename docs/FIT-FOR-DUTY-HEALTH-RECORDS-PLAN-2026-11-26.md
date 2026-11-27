# Fit for Duty — participant health records, goals and levels

Review and plan, 26 November 2026. Branch `claude/fit-duty-participant-records-1c6851`.

**Superseded on 27 November 2026** by `FIT-FOR-DUTY-ATTENDANCE-PLAN-2026-11-27.md`: health measurements are taken in a separate system, and this app tracks attendance and points instead.

## 1. What the programme needs

Fit for Duty does two jobs:

1. **A health record for each participant.** A specialist measures each participant at regular check-ins and sets goals (milestones). When a participant meets their goals, they move up a level.
2. **A fortnightly allowance.** Each level has a set allowance. Pay runs pay every active participant at their level, through the ABA review workflow.

## 2. Review of the current module

Today, the module handles only job 2. A participant is a payee: name, village, bank details and a level (LV0–LV3).

| Area | Finding |
|---|---|
| Health data | None. There is nowhere to record check-ins or measurements, and nowhere to keep goals. |
| Levels | Level changes are manual, with a free-text reason. Nothing links a promotion to evidence. |
| Bug | The edit form shows **External reference**, but the server ignores it on save, so changes to it are silently lost. |
| Bug | **Deactivate** has no undo. The screens offer no way to reactivate a participant. |
| Bug | Editing a participant does not check the BSB format or the status value. A bad value fails with a server error, not a clear message. |
| Bug | CSV import picks the first column whose heading *contains* "account". With "Account name" before "Account number", the name is read as the account number. |
| Labels | Tier amounts are labelled **monthly**, but each pay run pays them once, and pay runs are fortnightly. |
| Pay runs | A participant with no bank details is still included. ABA generation then fails with "Row 12: BSB must be 6 digits", which does not say who row 12 is. |
| Pay runs | A draft pay run keeps the levels from when it was created. A later level change does not reach that draft. This is by design, but the screen does not say so. |
| Privacy | Everyone in Fit for Duty sees everything, including bank details. A health specialist who records measurements would also see bank accounts and pay runs. |

## 3. Design

### 3.1 The KPIs are data, not columns

The measures still have to be agreed with the specialist. They must not be built as fixed database columns. Instead, there is a **KPI catalogue** (`public_health_kpis`). Each measure has:

- a name and unit;
- the number of decimal places;
- which direction is better (lower, higher, or record only);
- an optional healthy range, used to flag results in reports;
- plausible entry limits, to catch typing mistakes (for example 850 kg).

The catalogue is edited in **Settings → Health measures**. After the specialist meeting, you add, rename or retire measures there, with no code change. A measure that has recorded values is retired, not deleted, so the history stays readable.

BMI is calculated from weight and height when a check-in is saved. It is never typed in. If height is not measured at a visit, the participant's last recorded height is used.

### 3.2 Check-ins (assessments)

Each visit is one **check-in** (`public_health_assessments`). It holds:

- the date;
- who measured;
- notes;
- the next check-in date;
- one value per measure taken (`public_health_assessment_values`).

You can leave out measures that were not taken. Changing or deleting a check-in is recorded in the audit log.

### 3.3 Goals and milestones

A **goal** (`public_health_goals`) is a target on one measure for one participant, set toward a level. For example: *waist at most 95 cm, toward LV2*. When a goal is set, the participant's latest value is saved as its **baseline**, so progress can be shown as a bar from the baseline to the target.

One rule, kept in one place on the server, decides:

- **Goal met:** the most recent value measured on or after the goal was set reaches the target.
- **Ready to move up:** every open goal toward a level is met, and that level is above the current one.

**Promotion is never automatic, because it changes pay.** A participant who is ready shows a **Ready for LV2** badge. The officer confirms the move with one click, and the reason (for example "Met all LV2 goals at the check-in on 20 Nov 2026") is filled in. When the level changes, the goals toward that level close: met goals become *achieved* and the rest become *withdrawn*. New goals can then be set toward the next level.

### 3.4 Participant master record

New fields:

- date of birth (age is shown);
- sex (the reference ranges for waist and body fat depend on it);
- phone;
- workplace;
- emergency contact;
- enrolment date;
- consent date (the date the participant agreed to have health data recorded);
- health notes (conditions, medication, restrictions).

The existing name, village, reference and bank fields stay.

### 3.5 Who can do what

There is a new tick: **Record health checks and goals** (`public_health_assess`). It is for the specialist.

| | Officer (`public_health_manage`) | Specialist (`public_health_assess`) |
|---|---|---|
| See participants, check-ins, goals and progress | ✓ | ✓ |
| Record or edit check-ins, set or withdraw goals | ✓ | ✓ |
| See bank details | ✓ | — |
| Edit participant details, change levels | ✓ | — |
| Pay runs, allowance amounts, settings | ✓ | — |

Existing officers keep everything they have today, because the officer tick covers health records too. The Admin page has a new preset, **Fit for Duty health specialist**.

### 3.6 Screens

- **Participants:** a list with the level and allowance, the last check-in, the next check-in date (with an overdue flag), goal progress, a **Ready for LVx** badge and a **Bank details missing** flag. Quick filters: *Ready to move up*, *Check-in due* (overdue, or never checked in), *No goals set*, *Bank details missing*. Click a row to open the profile.
- **Participant profile:** a new page, with:
  - a header showing the level, allowance, age and status;
  - a "ready to move up" banner;
  - goal cards with progress bars;
  - the latest result for each measure, with a trend line and the change since enrolment;
  - the full check-in history, level history and details.
  - Actions: **Record check-in**, **Set goal**, **Change level**, **Edit details** and **Print**.
- **Progress:** a new tab for the whole programme. It shows:
  - participants and fortnightly cost by level;
  - who is ready to move up;
  - overdue check-ins;
  - a table of every participant's latest results against their enrolment results.

  It can be printed or downloaded as CSV.
- **Settings:** allowance per level, relabelled **per fortnight**, and the health-measures catalogue.

### 3.7 Printing

| Print | Where | What |
|---|---|---|
| Participant progress report | Profile | Details, level and allowance, goals with baseline, latest and target, the latest results with healthy-range flags, check-in history and level history. |
| Programme progress report | Progress tab | A summary by level, then one row per participant with their latest results and goal progress. |
| Check-in sheet | Progress tab | A blank form to take to a clinic day, with one row per participant and one column per active measure. Values are entered on screen afterwards. |
| Health measures list | Settings | The catalogue. Take it to the specialist meeting to confirm the measures. |
| Participant list, pay-run summary | (existing) | Unchanged. |

## 4. Proposed measures, to confirm with the specialist

These are set up in the catalogue now, so the system can be used straight away. Every one can be changed in Settings. The healthy ranges are general adult reference values and **must be confirmed by the specialist**.

| Measure | Unit | Better | Healthy range | Active at start |
|---|---|---|---|---|
| Weight | kg | lower | — | yes |
| Height | cm | record only | — | yes |
| BMI (calculated) | kg/m² | lower | 18.5–24.9 | yes |
| Waist circumference | cm | lower | — (differs for men and women) | yes |
| Blood pressure, systolic | mmHg | lower | 90–120 | yes |
| Blood pressure, diastolic | mmHg | lower | 60–80 | yes |
| Resting heart rate | bpm | lower | 60–100 | yes |
| Blood glucose (fasting) | mmol/L | lower | 3.9–5.5 | yes |
| Body fat | % | lower | — | no |
| HbA1c | % | lower | up to 5.6 | no |
| Total cholesterol | mmol/L | lower | up to 5.0 | no |
| 6-minute walk distance | m | higher | — | no |

### Questions for the specialist

1. Which measures should we take, and are the units right?
2. How often are check-ins: fortnightly with the pay cycle, or monthly?
3. Are goals personal (set per participant), or the same for everyone at a level? The system supports personal goals. A standard goal is a personal goal set to the same target for each participant.
4. To move up a level, must every goal be met, or only some of them? The system currently requires all of them.
5. Should a participant lose a level (to LV0) for missed check-ins or for results getting worse? Today this is a manual decision with a reason, and the system flags overdue check-ins.
6. Is there a consent form? The consent date is recorded on the participant.
7. Are any measures lab results that arrive after the visit (for example HbA1c or cholesterol)? Those can be added to the check-in later.

## 5. Delivery

**Built in this change (phase 1):**

- the data model and migrations;
- the API with integration tests;
- the specialist tick and preset;
- the Participants list and profile, the check-in and goal forms, and the Progress tab;
- Settings for health measures and allowances;
- the printouts listed above;
- fixes for the bugs found in the review.

Testing in the running app found three more issues, which are also fixed:

- **Account deletion.** Deleting the login of an officer who had added participants failed. The records now stay and only the link to the login is cleared, as elsewhere in the portal.
- **Dates of level changes.** These showed the UTC day. A change made in the Nauru morning showed the previous day.
- **Redirect loop.** Opening a Fit for Duty page you cannot use (for example, the specialist opening Pay runs) looped. The ABA, FOREX TT and Admin apps have the same redirect pattern and are left for a separate fix.

**Later, once the specialist confirms (phase 2):**

- adjust the catalogue and healthy ranges in Settings, with no code change;
- if goals turn out to be the same for everyone at a level, add **goal templates** per level, so they are not entered one by one;
- if a draft pay run should follow level changes, add **Refresh levels** to draft pay runs;
- optionally, sex-specific healthy ranges, if the specialist wants waist and body fat flagged.
