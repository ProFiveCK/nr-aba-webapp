import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { ServiceError } from '../lib/serviceError.js';
import { withTransaction } from '../lib/transaction.js';
import { sha256 } from '../middleware/upload.js';
import { recordAudit } from './auditService.js';

// A staff member's scanned signature, stamped onto their approved leave forms.
export const SIGNATURE_MAX_BYTES = 1024 * 1024;
const SIGNATURE_MESSAGE = 'Upload the signature as a PNG or JPEG image, no larger than 1 MB.';
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: SIGNATURE_MAX_BYTES, files: 1, fields: 2, fieldSize: 2000 } }).single('signature');

/** Reads one `signature` file and checks it is a PNG or JPEG the PDF can draw. */
export function signatureUpload(req, res, next) {
  upload(req, res, async (err) => {
    try {
      if (err) throw new ServiceError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400, SIGNATURE_MESSAGE);
      const data = req.file?.buffer;
      if (!data?.length) throw new ServiceError(400, SIGNATURE_MESSAGE);
      const contentType = data.subarray(0, 8).equals(PNG) ? 'image/png'
        : data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'image/jpeg' : null;
      if (!contentType) throw new ServiceError(400, SIGNATURE_MESSAGE);
      try {
        const pdf = await PDFDocument.create();
        await (contentType === 'image/png' ? pdf.embedPng(data) : pdf.embedJpg(data));
      } catch { throw new ServiceError(400, 'This image could not be read. Save it again as PNG or JPEG and retry.'); }
      req.signature = { content_type: contentType, image_data: data };
      next();
    } catch (error) { next(error); }
  });
}

export async function saveEmployeeSignature(pool, { employeeId, signature, actor, reason, authorize }) {
  return withTransaction(pool, async (client) => {
    await authorize(client);
    const hash = sha256(signature.image_data);
    const { rows: [row] } = await client.query(
      `INSERT INTO hr_employee_signatures (employee_id, content_type, image_data, sha256, uploaded_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (employee_id) DO UPDATE SET content_type = EXCLUDED.content_type, image_data = EXCLUDED.image_data,
         sha256 = EXCLUDED.sha256, uploaded_by = EXCLUDED.uploaded_by, uploaded_at = NOW()
       RETURNING employee_id, content_type, sha256, uploaded_at`,
      [employeeId, signature.content_type, signature.image_data, hash, actor.id]);
    await recordAudit({ client, actor, action: 'hr.employee.signature.uploaded', entityType: 'hr_employee', entityId: employeeId,
      after: { content_type: row.content_type, sha256: row.sha256, byte_size: signature.image_data.length, reason } });
    return { signature_uploaded_at: row.uploaded_at };
  });
}

export async function removeEmployeeSignature(pool, { employeeId, actor, reason, authorize }) {
  return withTransaction(pool, async (client) => {
    await authorize(client);
    const { rows: [removed] } = await client.query('DELETE FROM hr_employee_signatures WHERE employee_id = $1 RETURNING sha256', [employeeId]);
    if (removed) await recordAudit({ client, actor, action: 'hr.employee.signature.removed', entityType: 'hr_employee', entityId: employeeId,
      before: { sha256: removed.sha256 }, after: { reason } });
    return { signature_uploaded_at: null };
  });
}

export async function employeeSignature(db, employeeId) {
  if (!employeeId) return null;
  const { rows: [row] } = await db.query('SELECT content_type, image_data FROM hr_employee_signatures WHERE employee_id = $1', [employeeId]);
  return row || null;
}

