# Fit for Duty: attendance, points and levels

Review and plan, 27 November 2026. This replaces the health records plan of 26 November 2026. Health measurements are taken in a separate system because of privacy law. This app keeps the participant register, programme attendance, points, levels and pay.

## 1. Fit for purpose today

| Area | Verdict |
|---|---|
| Participant register, bank details, CSV import | Keep. Remove the health notes field. |
| Levels LV0–LV3, level history, allowance per level | Keep. Points replace goals as the reason someone is ready to move up. |
| Pay runs, ABA, review, department code | Keep as they are. |
| Access ticks, audit log, printing, CSV export | Keep. |
| Health measures, check-ins, goals, BMI, check-in sheet, results by measure | Remove, and delete the stored data (section 6). |
| Programmes, sessions, attendance, points | Missing. Build them. |
| Participant cards with QR codes, scanning | Missing. Build them. |

Two blockers for scanning were found on the live site:

- The web server sends `Permissions-Policy: camera=()`, which stops every page on the site from using a camera. The scanner needs `camera=(self)` in `app/docker/nginx.conf`.
- Browsers only allow the camera over HTTPS. That is already in place (`https://apps.naurufinance.info`, behind Cloudflare), so it is not a problem.

## 2. How it works

1. **Register.** An officer adds the participant. The system gives them a card code. The officer prints the card: name, reference and a QR code.
2. **Programmes.** An officer sets up each programme, such as a walking group or a cooking class, with the points one attendance earns (1 by default).
3. **On the day.** Staff open **Check-in** on a phone, choose the programme and scan cards. The first scan creates the day's session.
   - A good scan shows a green tick, the name and the points earned.
   - A second scan of the same card shows "Already checked in".
   - An unknown, replaced or inactive card is refused.
   - Someone without their card is found by name.
4. **Progress.** Points build up. Progress lists who is ready to move up and who has stopped coming. An officer confirms every level change, because it changes pay.
5. **Pay.** Pay runs work as they do now (see question 2).

## 3. Data (as built)

- `public_health_programmes`: name, when, where, points per session (1–10), running or ended.
- `public_health_sessions`: programme, date, and points (copied from the programme when the session opens, so later changes don't rewrite history).
  - There is one session per programme per day. A second session on the same day is a separate programme, for example "Walking group (evening)".
  - A session counts once somebody attended it, so one opened by mistake counts against no one.
- `public_health_attendance`: session, participant, how it was recorded (card or name), who recorded it, and when. There is one row per participant per session.
- Participants gain `card_code` (unique) and `card_issued_on`.
  - The code is 8 characters with no look-alike letters, printed as `FFD-K7QM-2XPA`.
  - The QR code holds only that text: no name, link or personal details.
  - Replacing a card gives a new code, and the old card stops working.
- Settings gain **phase length** (weeks) and **sessions to attend** (%).
- Pay run rows keep the attendance they were decided on, and whether the officer set them against the default.

**The rule.** It lives in `app/backend/src/lib/fitForDutyRules.js`, and the screens show the server's answer.

## 4. Screens

Tabs: Participants · Programmes · Check-in · Progress · Pay runs · Settings · Review.

- **Participants:** as now, without health fields. Includes card status and **Print cards** (selected or all, card size, 10 per A4 sheet).
- **Participant:** card with Print and Reissue, points at this level with a bar to the next level, attendance history, levels, and bank details (managers only).
- **Programmes:** points, sessions held, average attendance and last session for each programme. Each programme lists its sessions. A session shows who attended, can add someone by name or remove a mistake, and prints a register. Adding by name is also the paper-list fallback.
- **Check-in:** made for a phone. A programme picker, the camera, a large result banner with a vibration, and the list of who is in. It also works with a handheld USB or Bluetooth scanner, which types the code into the page.
- **Progress:** attendance per week by programme, ready to move up, not attending, and a participant table (points at level, sessions this month, last attended). Includes CSV and print.
- **Settings:** allowance and points needed for each level, weeks without attendance, and department code. Health measures are removed.

## 5. Access

- The specialist tick `public_health_assess` becomes **Take attendance**: scan cards, run sessions, and see names and cards. It does not show bank details or pay runs. Existing grants move to it in the migration.
- Setting up programmes and changing points, levels and pay stays with **Manage participants, levels and pay runs**.
- Adding or removing attendance is recorded in the audit log, because points lead to pay.

## 6. Removing the health data

- Remove the screens, routes, rules, tests and prints for measures, check-ins and goals.
- In the migration:
  - Drop `public_health_goals`, `public_health_assessment_values`, `public_health_assessments` and `public_health_kpis`.
  - Drop the `health_notes` column.
- **The audit log holds measurement values too.** Recorded, updated and deleted check-ins, goals, and participant edits that touched health notes all stored them. The audit log is append-only by database trigger. A one-off migration would turn the trigger off, blank only those health values, turn it back on, and add an audit entry saying the purge happened.
- **Database backups** made since 26 November 2026 still contain whatever health data was entered. How long those are kept is a decision for whoever is responsible for privacy.

## 7. Scanning

- **Android:** Chrome reads QR codes natively.
- **iPhone:** Safari does not, so the page adds a small QR-reading library as a fallback.
- **Making codes:** QR codes are generated in the browser.
- No data is sent to an outside service.
- **Connectivity:** the venue needs internet (phone data is fine). If venues have no signal, an offline queue that sends scans later is phase 2.

## 8. Decisions (27 November 2026)

- **Moving up.** A participant is ready for the next level after a phase in which they attended every session of every programme. A phase is a set number of weeks at their level, starting the day they reached it.
  - The phase length (12 weeks to start with) and the share of sessions needed (100%) are set in Settings, because the rule is still to be confirmed.
  - A session counts once somebody attended it, and each session is worth its programme's points.
  - An officer confirms every move, and a move starts the phases again.
- **Pay.** A participant who came to none of the sessions held in the 14 days before the pay date is unticked in the pay run and flagged. The officer can tick them back, and Update amounts keeps that choice.
- **Health data.** Deleted, including the values in the audit log.
- **Registration.** Officers register participants and assign the starting level. There is no self-registration.

- **Participant IDs.** Each participant gets an ID numbered in joining order (FFD-0001, FFD-0002, and so on), printed on the card. The QR code still holds a separate random card code, so an ID alone cannot be forged into a card.
- **Departments.** A participant's department is chosen from Administration > Department Heads (code and name). CSV import matches a two-digit department code.
- **Participant portal.** Participants sign in at `/my-fit-for-duty` with their participant ID and a password of their own.
  - An officer clicks **Set up sign-in** on the profile, which shows a temporary password once and can print it on a slip. The participant replaces it at first sign-in.
  - **Reset password** issues a new temporary password and signs them out everywhere.
  - Five wrong passwords lock the sign-in for 15 minutes.
  - This is apart from staff sign-in: its own table, session and cookie (`routes/fit-for-duty-portal.js`), and it opens nothing but the participant's own record.
  - It replaced a first version that linked participants to employee accounts. Those exist only for Treasury's Leave app, so most participants would have had no way in.

## 9. Questions (answered above)

1. **Points rule.** Points since the current level (proposed), points since joining, or points in the last N weeks?
2. **Not attending and pay.** Proposed: a pay run leaves participants with no attendance in the fortnight before the pay date unticked, and the officer can tick them back. Alternatives are flagging them only, or no effect.
3. **Delete the stored health data now**, including the values in the audit log? Proposed: yes.
4. **Numbers.** What are the points per programme, the points needed for each level, and the weeks without attendance? All of them can be changed in Settings later.
5. **Self-registration.** Do participants register themselves, or do officers enter them? Officer entry is what exists today.

## 10. Phases

- **Phase 1 (one release).**
  - Remove the health features and delete the health data.
  - Build programmes, sessions, attendance, cards and the scanner.
  - Build the points rule, the ready and not-attending lists, and the new Progress page.
  - Add the Take attendance tick and the camera policy change.
- **Phase 2.**
  - An offline scan queue.
  - Weekly sessions created automatically.
  - Participants seeing their own points, for example by SMS.
  - Attendance certificates.
