import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

// The approved copy is the official 2026 NPS Leave Application form
// (assets/nps-leave-application-2026.pdf) with this application's answers
// stamped onto it. The form itself stays exactly as HR designed it; anything
// filled in for this application is drawn in the portal's brand blue, so a
// reader can tell at a glance what's "the form" and what's "this person's
// answer".
const TEMPLATE = readFileSync(new URL('../../assets/nps-leave-application-2026.pdf', import.meta.url));

const ink = rgb(0, 0, 0);
const fill = rgb(0, 0.169, 0.498); // #002B7F
const muted = rgb(0.45, 0.47, 0.52);
const footerBand = rgb(0.106, 0.165, 0.29);
const footerInk = rgb(0.659, 0.784, 0.804);

// Positions on the template, in points measured from the top-left corner.
// `line` is the top of the field's underline; values sit just above it.
const FIELDS = {
  name: { x: 38, right: 285, line: 161.85 },
  email: { x: 299.65, right: 547, line: 161.85 },
  department: { x: 38, right: 285, line: 185.55 },
  position: { x: 299.65, right: 547, line: 185.55 },
  dateFrom: { x: 38, right: 232, line: 227.6 },
  dateTo: { x: 246.4, right: 337, line: 227.6 },
  total: { x: 38, right: 232, line: 260 },
};

// The electronic record is printed beneath each signature line as two small
// lines beside its printed caption ("Applicant Signature", "Section Head"),
// within the signature line's width.
const SIGNATURE_NOTES = {
  applicant: { x: 108, right: 201, baselines: [592.6, 599.8] },
  sectionHead: { x: 271, right: 375, baselines: [592.6, 599.8] },
};
// The space above each signature line (top at 585.5) where a scanned
// signature on file is drawn, sitting on the line: 149 x 22.5 points, the
// same shape as the preview shown when it is uploaded. The top stays clear of
// the second "Reason for leave" line at 563. Without a signature on file the
// line stays blank for a wet signature; the Head of Department line is always
// left blank for signing by hand.
export const SIGNATURE_BOXES = {
  applicant: { left: 40, right: 189, top: 564.5, bottom: 587 },
  sectionHead: { left: 224, right: 373, top: 564.5, bottom: 587 },
};

// Left edge and baseline of each printed tick box in Section 3.
const TYPE_BOXES = {
  annual: { x: 36, baseline: 293 },
  furlough: { x: 36, baseline: 322 },
  sick: { x: 36, baseline: 351 },
  sickWithMc: { x: 329, baseline: 360 },
  sickWithoutMc: { x: 381, baseline: 360 },
  special: { x: 36, baseline: 386 },
  unpaid: { x: 36, baseline: 404 },
  medical: { x: 36, baseline: 421 },
  parental: { x: 36, baseline: 444 },
  study: { x: 36, baseline: 468 },
  official: { x: 36, baseline: 491 },
  adoption: { x: 36, baseline: 514 },
};

const APPROVED_BOX = { left: 189.5, right: 197.9, top: 721, bottom: 729.7 };
const REASON ={ x: 38, right: 557, baselines: [543.5, 560] };
const HR_NOTES = { x: 322, right: 553, baselines: [627, 635.2, 643.4, 651.6, 659.8] };
const HR_CELLS = { before: [31, 124.75], after: [124.75, 218.5], nextDue: [218.5, 312.3], top: 641.35, bottom: 662.4 };

export function leaveApplicationFormKind(name) {
  const value = String(name || '').trim().toLowerCase();
  if (value === 'annual' || value === 'annual leave') return 'annual';
  if (value === 'furlough' || value === 'furlough leave') return 'furlough';
  if (value === 'sick (with mc)' || value === 'sick leave (with mc)') return 'sickWithMc';
  if (value === 'sick (without mc)' || value === 'sick leave (without mc)') return 'sickWithoutMc';
  if (value === 'medical (with mc)') return 'sickWithMc';
  if (value === 'medical (without mc)') return 'sickWithoutMc';
  if (value === 'medical (certificate status not recorded)') return 'sickUnspecified';
  if (value === 'sick' || value === 'sick leave') return 'sickUnspecified';
  if (value === 'special' || value === 'special leave') return 'special';
  if (value === 'leave without pay') return 'unpaid';
  if (value === 'medical' || value === 'medical leave') return 'medical';
  if (/^(maternity|paternity|maternity\/paternity)( leave)?$/.test(value)) return 'parental';
  if (value === 'study' || value === 'study leave') return 'study';
  if (value === 'official' || value === 'special leave (official)') return 'official';
  if (value === 'adoption' || value === 'adoption leave') return 'adoption';
  return null;
}
const formKind = leaveApplicationFormKind;

// Any sick-leave kind ticks the parent "Sick Leave" box, same as a person
// would tick both the category and the with/without-certificate option on
// the paper form.
function isSickKind(kind) {
  return kind === 'sickWithMc' || kind === 'sickWithoutMc' || kind === 'sickUnspecified';
}

function printable(value) {
  return String(value ?? '')
    .replace(/[‐-―]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7e\xA0-\xFF\n]/g, '?');
}

function dateOnly(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
}

const dayCount = (value) => `${Number(value).toFixed(2)} days`;

function wrap(text, font, size, maxWidth) {
  const lines = [];
  for (const paragraph of printable(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
      } else {
        if (line) lines.push(line);
        line = word;
        while (font.widthOfTextAtSize(line, size) > maxWidth) {
          let end = line.length - 1;
          while (end > 1 && font.widthOfTextAtSize(line.slice(0, end), size) > maxWidth) end--;
          lines.push(line.slice(0, end));
          line = line.slice(end);
        }
      }
    }
    if (line) lines.push(line);
    if (!paragraph.trim()) lines.push('');
  }
  return lines;
}

// Context the form has no box for - amendments, unlisted leave types,
// parental entitlements, missing balances. Printed in the free space beside
// the Section 4 table, so "Reason for leave" only ever holds the reason.
function systemNotes(form, selected) {
  const notes = [];
  if (form.amendment_note) notes.push(form.amendment_note);
  if (!selected || selected === 'sickUnspecified') {
    const credit = form.balances?.find((balance) => balance.leave_type_name === form.leave_type_name)?.before;
    const label = selected === 'sickUnspecified'
      ? 'Sick leave: certificate status not recorded'
      : `Leave type not listed on this form: ${form.leave_type_name}`;
    notes.push(`${label} - ${dayCount(form.days)}${credit != null && Number.isFinite(Number(credit)) ? `; credit ${dayCount(credit)}` : ''}.`);
  }
  if (form.parental_note) notes.push(form.parental_note);
  if (!form.approval_snapshot_available) notes.push('Approval-time balance unavailable; HR to verify.');
  return notes;
}

function totalRequested(form) {
  if (form.duration_unit === 'hours') return `${Number(form.hours)} hours (${Number(form.days)} days from the leave balance)`;
  return dayCount(form.days);
}

// A scanned signature ({ content_type, image_data }) scaled to fit its box,
// keeping its shape, left-aligned and resting on the signature line. An
// unreadable image is left off rather than failing the whole form.
async function drawSignature(pdf, page, box, signature) {
  if (!signature?.image_data) return;
  let image;
  try {
    image = signature.content_type === 'image/png' ? await pdf.embedPng(signature.image_data) : await pdf.embedJpg(signature.image_data);
  } catch { return; }
  const scale = Math.min((box.right - box.left) / image.width, (box.bottom - box.top) / image.height);
  const width = image.width * scale, height = image.height * scale;
  page.drawImage(image, { x: box.left, y: page.getHeight() - box.bottom, width, height });
}

export async function generateLeaveApplicationPdf(form, { firstPageOnly = false } = {}) {
  const pdf = await PDFDocument.load(TEMPLATE);
  const page = pdf.getPage(0);
  const { width: pageWidth, height: pageHeight } = page.getSize();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  // Everything is placed in "distance from the top" coordinates and converted
  // to PDF's bottom-up space here, in one place.
  const toY = (top) => pageHeight - top;

  const text = (str, x, top, opts = {}) => {
    const face = opts.bold ? bold : font;
    let size = opts.size ?? 9;
    let content = printable(str).replace(/\s+/g, ' ').trim();
    if (opts.maxWidth) {
      // Shrink a little before truncating, so a long name stays whole.
      const minSize = opts.minSize ?? size;
      while (size > minSize && face.widthOfTextAtSize(content, size) > opts.maxWidth) size -= 0.25;
      while (content && face.widthOfTextAtSize(content, size) > opts.maxWidth) content = content.slice(0, -1);
    }
    const width = face.widthOfTextAtSize(content, size);
    const drawX = opts.align === 'center' ? x - width / 2 : x;
    page.drawText(content, { x: drawX, y: toY(top), size, font: face, color: opts.color ?? fill });
  };

  const field = (key, value, opts = {}) => {
    const f = FIELDS[key];
    if (value) text(value, f.x, f.line - 3, { size: 9, minSize: 6.5, maxWidth: f.right - f.x, ...opts });
  };

  // An X drawn inside one of the form's printed boxes (given by its inner
  // edges, from the top). The APPROVED box sits on a dark band, so it gets a
  // white fill first to keep the blue mark readable.
  const tick = ({ left, right, top, bottom }, { background, thickness = 0.9 } = {}) => {
    if (background) page.drawRectangle({ x: left, y: toY(bottom), width: right - left, height: bottom - top, color: background });
    const inset = thickness * 0.8;
    const [x1, x2, y1, y2] = [left + inset, right - inset, toY(bottom) + inset, toY(top) - inset];
    page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color: fill });
    page.drawLine({ start: { x: x1, y: y2 }, end: { x: x2, y: y1 }, thickness, color: fill });
  };
  // The small Section 3 boxes are text glyphs: TYPE_BOXES holds each glyph's
  // left edge and baseline, and the visible square sits just inside that.
  const typeTick = ({ x, baseline }) => tick({ left: x + 0.9, right: x + 5, top: baseline - 4.1, bottom: baseline - 0.2 });

  // --- Section 1: applicant ------------------------------------------------
  field('name', form.employee_name);
  field('email', form.email);
  field('department', [form.department_code, form.division_code].filter(Boolean).join(' / '));
  field('position', form.position_title);

  // --- Section 2: leave period ---------------------------------------------
  field('dateFrom', dateOnly(form.start_date));
  field('dateTo', dateOnly(form.end_date));
  field('total', totalRequested(form));

  // --- Section 3: type of leave --------------------------------------------
  const selected = formKind(form.leave_type_name);
  if (TYPE_BOXES[selected]) typeTick(TYPE_BOXES[selected]);
  if (isSickKind(selected)) typeTick(TYPE_BOXES.sick);

  const reasonWidth = REASON.right - REASON.x;
  const reason = String(form.reason || '').trim();
  // Wrapped at the continuation page's font/size (9pt, full width) since
  // those are the lines actually drawn there when it overflows.
  const reasonLines = wrap(reason || 'No explanation recorded for this earlier application.', font, 9, reasonWidth);
  const reasonOverflow = reasonLines.length > REASON.baselines.length;
  if (!reasonOverflow) {
    reasonLines.forEach((line, index) => text(line, REASON.x, REASON.baselines[index], { size: 9 }));
  } else {
    text(firstPageOnly ? 'Full explanation is retained in the application record.' : 'See explanation attached on page 2.',
      REASON.x, REASON.baselines[0], { size: 9, bold: true });
  }

  // The applicant's and the Section Head's scanned signatures on file are
  // drawn on their lines; the electronic submission and approval are
  // recorded beneath them, beside each caption.
  const signatureNote = (key, lines) => {
    const n = SIGNATURE_NOTES[key];
    lines.forEach((line, index) => text(line, n.x, n.baselines[index], { size: 6, minSize: 4.75, maxWidth: n.right - n.x }));
  };
  await drawSignature(pdf, page, SIGNATURE_BOXES.applicant, form.applicant_signature);
  await drawSignature(pdf, page, SIGNATURE_BOXES.sectionHead, form.section_head_signature);
  if (form.applied_at) signatureNote('applicant', ['Submitted electronically', dateOnly(form.applied_at)]);
  signatureNote('sectionHead', [`Approved electronically ${dateOnly(form.section_head_approved_at || form.approved_at)}`.trim(),
    form.section_head_name || form.approved_by_name || 'Recorded approver']);

  // --- Section 4: HR verification ------------------------------------------
  const cellCentre = ([left, right]) => (left + right) / 2;
  const cellBaseline = (HR_CELLS.top + HR_CELLS.bottom) / 2 + 3;
  if (form.approval_snapshot_available && Array.isArray(form.balances)) {
    const balance = form.balances.find((b) => b.leave_type_name === form.leave_type_name)
      || form.balances.find((b) => selected && formKind(b.leave_type_name) === selected);
    if (balance && form.balance_column_label) {
      // Paternity reports a single service-year figure, not a before/after
      // pair; show it with its own caption rather than as a "before" value.
      text(dayCount(balance.after), cellCentre(HR_CELLS.after), cellBaseline - 3, { size: 8, align: 'center' });
      text(form.balance_column_label, cellCentre(HR_CELLS.after), cellBaseline + 5, { size: 5.5, align: 'center', color: muted });
    } else if (balance) {
      if (Number.isFinite(Number(balance.before))) text(dayCount(balance.before), cellCentre(HR_CELLS.before), cellBaseline, { size: 8.5, align: 'center' });
      if (balance.after != null && Number.isFinite(Number(balance.after))) text(dayCount(balance.after), cellCentre(HR_CELLS.after), cellBaseline, { size: 8.5, align: 'center' });
    }
  }
  const notes = systemNotes(form, selected).join(' ');
  const noteLines = notes ? wrap(notes, font, 7, HR_NOTES.right - HR_NOTES.x) : [];
  const notesOverflow = noteLines.length > HR_NOTES.baselines.length;
  noteLines.slice(0, HR_NOTES.baselines.length).forEach((line, index, shown) => {
    const last = notesOverflow && index === shown.length - 1;
    text(last ? `${line.replace(/\s+\S*$/, '')} ...` : line, HR_NOTES.x, HR_NOTES.baselines[index], { size: 7 });
  });
  // The next service anniversary, when the charged leave entitlement renews.
  if (form.next_due_date) text(dateOnly(form.next_due_date), cellCentre(HR_CELLS.nextDue), cellBaseline, { size: 8.5, align: 'center' });

  // --- Section 7: final approval -------------------------------------------
  // This copy only ever exists for an approved application. The Chief
  // Secretary's signature and date are left blank for signing.
  tick(APPROVED_BOX, { background: rgb(1, 1, 1), thickness: 1.4 });

  // The supplied form's footer still reads "Nauru"; restate it with the
  // Naoero name used everywhere else in the portal.
  page.drawRectangle({ x: 27, y: toY(814.5), width: 521, height: 14, color: footerBand });
  text('Naoero Public Service \xB7 Human Resource Division \xB7 Leave Application Form \xB7 2026', pageWidth / 2, 809.9,
    { size: 6.95, align: 'center', color: footerInk });

  text(`Application ref: ${form.id}`, 36, 794, { size: 6, color: muted });

  pdf.setTitle(`Approved leave application - ${printable(form.employee_name)}`);
  pdf.setSubject('Approved Naoero Public Service leave application');
  pdf.setProducer('Naoero Public Service leave portal');

  const continuation = [
    ...(reasonOverflow ? reasonLines : []),
    ...(notesOverflow ? [...(reasonOverflow ? [''] : []), ...wrap(notes, font, 9, reasonWidth)] : []),
  ];
  if (continuation.length && !firstPageOnly) {
    let extra;
    let extraY;
    const nextPage = () => {
      extra = pdf.addPage([pageWidth, pageHeight]);
      extra.drawText('LEAVE APPLICATION - EXPLANATION', { x: 42, y: pageHeight - 60, font: bold, size: 13, color: ink });
      extra.drawText(`Application ref: ${printable(form.id)}`, { x: 42, y: pageHeight - 82, font, size: 9, color: ink });
      extraY = pageHeight - 110;
    };
    nextPage();
    for (const line of continuation) {
      if (extraY < 55) nextPage();
      extra.drawText(line, { x: 42, y: extraY, font, size: 9, color: fill });
      extraY -= 14;
    }
  }

  return pdf.save();
}
