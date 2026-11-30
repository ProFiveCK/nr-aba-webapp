# Fit for Duty clinical capture design

The clinical team needs one participant history for baseline screening, questionnaire answers, clinic checks and follow-up visits. The Fit for Duty portal records programme registration, attendance, levels and pay. Clinical capture belongs in the separate clinical system described in the [attendance and programme design](FIT-FOR-DUTY-ATTENDANCE-PLAN-2026-11-27.md).

## Clinical records

| Record | Fields to agree with the clinical team | Source |
|---|---|---|
| Participant identity | Assigned MRID and the identity details needed to verify it. Include the programme participant ID in a restricted cross-reference if programme reporting requires it. | Registration form and the ID field in the screening tabs |
| Screening visit | MRID, visit date, baseline or follow-up, facility, recording clinician and verification date. Capture measurements as typed values with units. Store the completion or missing-data reason separately from each measurement. | Baseline and Follow Up Screening tabs |
| Previous check-up | Date, facility, scope of the previous check-up and the clinician’s verification if used as baseline evidence. | Registration form section A1 |
| Questionnaire | One set of answers for each assessment date. Map the overlapping lifestyle and health questionnaire columns to the same fields, including activity, smoking, alcohol, kava, diet, reported conditions, medication, exercise limitations and optional wellness goals. | Baseline lifestyle columns, Health Questionnaire tab and registration form |
| Clinic check | Check type, applicable status, completion date and verifying clinician. Use separate completion records for the checks that the paper form distinguishes. Keep any findings in the relevant clinical record. | Registration form sections A2 and C and screening columns |
| Follow-up | MRID, related screening visit, next appointment or due date, follow-up status and restricted visit notes. Use a new dated visit when a participant returns. | Follow Up Screening tab |

The clinical lead should agree which measurements repeat at follow-up, the units and validation for each measurement, the questionnaire options and which check-ups count toward a completed baseline. Derive measurements such as BMI from their recorded inputs. Give a missing, deferred or inapplicable measurement its own status so a blank or placeholder cannot be read as a result.

## Linking and checking the workbook

1. Reconcile the date-of-birth differences and assign or verify MRIDs before linking baseline rows to a clinical participant. A name match can help an officer find a candidate record for review.
2. Record source sheet and row, import time, and verification status in the clinical intake. Standardise dates, units, status text and missing-value codes. Exclude template rows that contain only calculated cells.
3. Agree whether the Log Book is registration evidence or a working roster. When a signature or actual verification date is required, keep its evidence with the responsible record system and verify it against the paper source.
4. Pilot the import with synthetic records and a small, approved clinical sample. Have the clinical team reconcile counts, check unresolved identities, and verify that repeat visits attach to the right person.

## Access and reporting

Give clinical access to named roles responsible for recording or verifying clinical records. Record changes and verification by user and date. Keep the MRID cross-reference, measurements, screening findings, questionnaires and visit notes within that access boundary.

The programme dashboard derives registration and attendance from Fit for Duty. Agree the reporting period, eligible cohort, and what qualifies as screened before exchanging any clinical counts. A suitable reporting feed would carry authorised aggregate totals by period and department, with the definition and data date. It would distinguish a verified zero from a missing return. The dashboard can then show screened and pending totals using the agreed cohort denominator. Programme level decisions remain with authorised programme officers.
