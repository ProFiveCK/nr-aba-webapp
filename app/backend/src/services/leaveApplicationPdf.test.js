import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { generateLeaveApplicationPdf } from './leaveApplicationPdf.js';

const form = {
  id: 'leave-001', employee_name: 'Ana Example', department_code: 'TRE',
  leave_type_name: 'Annual', start_date: '2026-10-12', end_date: '2026-10-16',
  days: 5, reason: 'Family responsibilities', approved_by_name: 'Treasury Approver',
  approved_at: '2026-10-01', approval_snapshot_available: true,
  balances: [{ leave_type_name: 'Annual', before: 18, after: 13 }],
};

test('approved leave is stamped onto the supplied 2026 NPS form', async () => {
  const template = await PDFDocument.load(readFileSync(new URL('../../assets/nps-leave-application-2026.pdf', import.meta.url)));
  const pdf = await PDFDocument.load(await generateLeaveApplicationPdf(form));
  assert.equal(pdf.getPageCount(), 1);
  assert.deepEqual(pdf.getPage(0).getSize(), template.getPage(0).getSize());
  assert.match(pdf.getTitle(), /Ana Example/);
});

test('a long explanation is retained on a continuation page', async () => {
  const pdf = await PDFDocument.load(await generateLeaveApplicationPdf({
    ...form, reason: 'Family responsibilities and travel arrangements. '.repeat(35),
  }));
  assert.equal(pdf.getPageCount(), 2);
});

test('line breaks in an explanation continue onto further pages', async () => {
  const pdf = await PDFDocument.load(await generateLeaveApplicationPdf({
    ...form, reason: Array.from({ length: 60 }, (_, index) => `Reason line ${index + 1}`).join('\n'),
  }));
  assert.equal(pdf.getPageCount(), 3);
});

test('older approvals and unlisted leave types remain printable', async () => {
  const pdf = await PDFDocument.load(await generateLeaveApplicationPdf({
    ...form, employee_name: 'Jos\u00e9 Example', reason: null, leave_type_name: 'Compassionate',
    approval_snapshot_available: false, balances: null,
  }));
  assert.equal(pdf.getPageCount(), 1);
});

test('existing approvals use Naoero branding in newly downloaded forms',async()=>{
  const {generatedPdfText}=await import('../test-support/pdfText.js');
  const bytes=await generateLeaveApplicationPdf(form),pdf=await PDFDocument.load(bytes);
  assert.match(pdf.getSubject(),/Naoero/);
  const text=await generatedPdfText(bytes);
  assert.match(text,/Naoero Public Service/);assert.doesNotMatch(text,/NAURU|Nauru/);
});

test('first-page downloads omit explanation appendices and refer to the retained record',async()=>{
 const {generatedPdfText}=await import('../test-support/pdfText.js');
 const long={...form,reason:'Supporting explanation retained with this application. '.repeat(100)};
 const bytes=await generateLeaveApplicationPdf(long,{firstPageOnly:true}),pdf=await PDFDocument.load(bytes);
 assert.equal(pdf.getPageCount(),1);
 const text=await generatedPdfText(bytes);assert.match(text,/Full explanation is retained in the application record/);assert.doesNotMatch(text,/attached on page 2/);
});

test('the form carries the applicant, period, balances, next due date and electronic sign-offs',async()=>{
 const {generatedPdfText}=await import('../test-support/pdfText.js');
 const text=await generatedPdfText(await generateLeaveApplicationPdf({...form,email:'ana@example.test',position_title:'Finance Officer',division_code:'Treasury',applied_at:'2026-09-20',next_due_date:'2027-03-15'}));
 for(const value of ['Ana Example','ana@example.test','TRE / Treasury','Finance Officer','12 Oct 2026','16 Oct 2026','5.00 days','18.00 days','13.00 days','15 Mar 2027','Submitted electronically','Approved electronically 01 Oct 2026','Treasury Approver'])assert.ok(text.includes(value),value);
});

// A 1x1 PNG, enough to check a signature image is placed on the page.
const PNG_SIGNATURE = { content_type: 'image/png', image_data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') };
const imageCount = async (bytes) => {
  const { PDFName, PDFDict } = await import('pdf-lib');
  const xobjects = (await PDFDocument.load(bytes)).getPage(0).node.Resources().lookup(PDFName.of('XObject'), PDFDict);
  return xobjects ? xobjects.keys().length : 0;
};

test('scanned signatures on file are drawn on the applicant and Section Head lines', async () => {
  const plain = await imageCount(await generateLeaveApplicationPdf(form, { firstPageOnly: true }));
  const signed = await generateLeaveApplicationPdf({ ...form, applicant_signature: PNG_SIGNATURE, section_head_signature: PNG_SIGNATURE }, { firstPageOnly: true });
  assert.equal(await imageCount(signed), plain + 2);
  assert.equal(await imageCount(await generateLeaveApplicationPdf({ ...form, applicant_signature: PNG_SIGNATURE }, { firstPageOnly: true })), plain + 1);
});

test('an unreadable signature is left off without failing the form', async () => {
  const plain = await imageCount(await generateLeaveApplicationPdf(form));
  const bytes = await generateLeaveApplicationPdf({ ...form, applicant_signature: { content_type: 'image/jpeg', image_data: Buffer.from('not an image') } });
  assert.equal(await imageCount(bytes), plain);
});

test('the Section Head note names the head of division who approved', async () => {
  const { generatedPdfText } = await import('../test-support/pdfText.js');
  const text = await generatedPdfText(await generateLeaveApplicationPdf({ ...form, section_head_name: 'Division Head', section_head_approved_at: '2026-09-30' }));
  assert.match(text, /Division Head/); assert.match(text, /Approved electronically 30 Sept? 2026/); assert.doesNotMatch(text, /Treasury Approver/);
});

// A solid-ink PNG of the given size, standing in for a cleaned-up signature.
function inkPng(width, height) {
  const crc = (bytes) => { let c = ~0; for (const b of bytes) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set([20, 30, 90, 255], y * (width * 4 + 1) + 1 + x * 4);
  return { content_type: 'image/png', image_data: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]) };
}
// Where the portal drew on the form: each image's box and each text's start,
// in points from the top-left, read from the content pdf-lib adds to the page.
async function placements(bytes) {
  const { PDFArray, decodePDFRawStream } = await import('pdf-lib');
  const pdf = await PDFDocument.load(bytes), page = pdf.getPage(0), contents = page.node.Contents();
  const added = (contents instanceof PDFArray ? contents.asArray() : [contents]).at(-1);
  const ops = Buffer.from(decodePDFRawStream(pdf.context.lookup(added)).decode()).toString('latin1');
  const height = page.getHeight();
  const images = [...ops.matchAll(/1 0 0 1 ([\d.-]+) ([\d.-]+) cm\s+1 0 0 1 0 0 cm\s+([\d.]+) 0 0 ([\d.]+) 0 0 cm\s+1 0 0 1 0 0 cm\s+\/Image/g)]
    .map(([, x, y, w, h]) => ({ left: +x, right: +x + +w, top: height - +y - +h, bottom: height - +y }));
  const texts = [...ops.matchAll(/1 0 0 1 ([\d.-]+) ([\d.-]+) Tm/g)].map(([, x, y]) => ({ x: +x, top: height - +y }));
  return { images, texts };
}

test('wide, tall and tiny signatures are scaled to fit their space on the line', async () => {
  const { SIGNATURE_BOXES } = await import('./leaveApplicationPdf.js');
  for (const [width, height] of [[1200, 40], [60, 400], [12, 4], [600, 200]]) {
    const signature = inkPng(width, height);
    const { images } = await placements(await generateLeaveApplicationPdf({ ...form, applicant_signature: signature, section_head_signature: signature }));
    assert.equal(images.length, 2);
    for (const [image, box] of [[images[0], SIGNATURE_BOXES.applicant], [images[1], SIGNATURE_BOXES.sectionHead]]) {
      const near = (a, b) => Math.abs(a - b) < 0.01;
      assert.ok(near(image.left, box.left) && near(image.bottom, box.bottom), `${width}x${height} rests on the line at the left`);
      assert.ok(image.right <= box.right + 0.01 && image.top >= box.top - 0.01, `${width}x${height} stays inside its space`);
      assert.ok(near(image.right, box.right) || near(image.top, box.top), `${width}x${height} fills the width or the height`);
      assert.ok(near((image.right - image.left) / (image.bottom - image.top), width / height), `${width}x${height} keeps its shape`);
    }
  }
});

test('the Head of Department line is left blank for signing by hand', async () => {
  const signature = inkPng(300, 100);
  const { images, texts } = await placements(await generateLeaveApplicationPdf({ ...form, applied_at: '2026-09-28', applicant_signature: signature, section_head_signature: signature,
    section_head_name: 'A very long division head name that must stay within the Section Head space' }));
  const inHodSpace = (x, top) => x >= 376 && top > 563 && top < 606;
  assert.ok(images.every((image) => image.right <= 376));
  assert.deepEqual(texts.filter((t) => inHodSpace(t.x, t.top)), []);
});
