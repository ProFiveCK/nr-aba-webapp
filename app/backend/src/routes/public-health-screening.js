/**
 * Fit for Duty health screening checklist. Officers keep the list of items;
 * staff with the verify tick record each participant's item as completed (on
 * a date) or not applicable, or put it back to pending. Only the status, the
 * date and who verified it are kept: results stay in the clinical system.
 *
 * Mounted inside the public-health router.
 */
import express from 'express';
import { body, param, handleValidation } from '../middleware/validation.js';
import { pool } from '../db.js';
import { withTransaction } from '../lib/transaction.js';
import { ServiceError, notFound } from '../lib/serviceError.js';
import { requirePermission } from '../services/authService.js';
import { recordAudit } from '../services/auditService.js';
import { PERMISSIONS } from '../config.js';
import { loadParticipantRecord, loadScreeningItems } from '../services/publicHealthRecords.js';

const router = express.Router();
const READ = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE, PERMISSIONS.PUBLIC_HEALTH_ASSESS, PERMISSIONS.PUBLIC_HEALTH_VERIFY);
const MANAGE = requirePermission(PERMISSIONS.PUBLIC_HEALTH_MANAGE);
const VERIFY = requirePermission(PERMISSIONS.PUBLIC_HEALTH_VERIFY);
const TODAY_SQL = "(NOW() AT TIME ZONE 'Pacific/Nauru')::date";
const STATUSES = ['completed', 'not_applicable', 'pending'];

/** A YYYY-MM-DD day that exists: 31 February does not survive the round trip. */
const isCalendarDay = (text) => /^\d{4}-\d{2}-\d{2}$/.test(text)
  && !Number.isNaN(Date.parse(`${text}T00:00:00Z`))
  && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;

const itemName = body('name').isString().bail().trim().isLength({ min: 1, max: 80 })
  .withMessage('Enter the item name, up to 80 characters.');

/** The same name twice on the checklist is refused with a message, not a server error. */
async function savingName(work) {
  try {
    return await work();
  } catch (err) {
    if (err.code === '23505') throw new ServiceError(409, 'That item is already on the checklist.');
    throw err;
  }
}

// ===== The checklist =====

router.get('/screening-items', READ, async (_req, res) => {
  res.json(await loadScreeningItems());
});

router.post('/screening-items', MANAGE, [itemName], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const item = await savingName(async () => (await pool.query(
    'INSERT INTO public_health_screening_items (name, created_by) VALUES ($1, $2) RETURNING id, name',
    [req.body.name, req.user.id]
  )).rows[0]);
  await recordAudit({
    actor: req.user, action: 'public_health.screening_item.created', entityType: 'public_health_screening_item', entityId: item.id, after: item,
  });
  res.status(201).json(item);
});

router.patch('/screening-items/:id', MANAGE, [param('id').isUUID(), itemName], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { before, after } = await withTransaction(pool, async (client) => {
    const { rows: [current] } = await client.query(
      'SELECT id, name FROM public_health_screening_items WHERE id = $1 AND retired_at IS NULL FOR UPDATE', [req.params.id]);
    if (!current) throw notFound('That item is not on the checklist.');
    const { rows: [renamed] } = await savingName(() => client.query(
      'UPDATE public_health_screening_items SET name = $2 WHERE id = $1 RETURNING id, name', [req.params.id, req.body.name]));
    return { before: current, after: renamed };
  });
  await recordAudit({
    actor: req.user, action: 'public_health.screening_item.renamed', entityType: 'public_health_screening_item', entityId: after.id, before, after,
  });
  res.json(after);
});

// Taken off the list, not deleted: checks already made against it stay on record.
router.delete('/screening-items/:id', MANAGE, [param('id').isUUID()], async (req, res) => {
  if (!handleValidation(req, res)) return;
  const { rows: [retired] } = await pool.query(
    'UPDATE public_health_screening_items SET retired_at = NOW() WHERE id = $1 AND retired_at IS NULL RETURNING id, name', [req.params.id]);
  if (!retired) throw notFound('That item is not on the checklist.');
  await recordAudit({
    actor: req.user, action: 'public_health.screening_item.retired', entityType: 'public_health_screening_item', entityId: retired.id, before: retired,
  });
  res.status(204).end();
});

// ===== One participant's item =====

router.put(
  '/participants/:id/screening/:itemId',
  VERIFY,
  [
    param('id').isUUID(),
    param('itemId').isUUID(),
    body('status').isIn(STATUSES).withMessage('Choose completed, not applicable or pending.'),
    body('completed_on').optional({ nullable: true }).isString(),
  ],
  async (req, res) => {
    if (!handleValidation(req, res)) return;
    const { status } = req.body;
    const completedOn = status === 'completed' ? String(req.body.completed_on || '') : null;
    if (status === 'completed' && !isCalendarDay(completedOn)) {
      throw new ServiceError(422, 'Enter the date it was completed.');
    }
    await withTransaction(pool, async (client) => {
      const { rows: [participant] } = await client.query(
        `SELECT id, ${TODAY_SQL} AS today FROM public_health_participants WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!participant) throw notFound('Participant not found.');
      const { rows: [item] } = await client.query(
        'SELECT id, name FROM public_health_screening_items WHERE id = $1 AND retired_at IS NULL', [req.params.itemId]);
      if (!item) throw notFound('That item is no longer on the checklist.');
      if (completedOn && completedOn > participant.today) {
        throw new ServiceError(422, 'The completion date cannot be after today.');
      }
      const { rows: [existing] } = await client.query(
        'SELECT status, completed_on FROM public_health_screening_checks WHERE participant_id = $1 AND item_id = $2',
        [participant.id, item.id]);
      if (status === 'pending') {
        await client.query('DELETE FROM public_health_screening_checks WHERE participant_id = $1 AND item_id = $2', [participant.id, item.id]);
      } else {
        await client.query(
          `INSERT INTO public_health_screening_checks (participant_id, item_id, status, completed_on, verified_by)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (participant_id, item_id)
           DO UPDATE SET status = EXCLUDED.status, completed_on = EXCLUDED.completed_on,
                         verified_by = EXCLUDED.verified_by, verified_at = NOW()`,
          [participant.id, item.id, status, completedOn, req.user.id]
        );
      }
      await recordAudit({
        client, actor: req.user, action: 'public_health.screening.recorded', entityType: 'public_health_participant', entityId: participant.id,
        before: { item: item.name, status: existing?.status ?? 'pending', completed_on: existing?.completed_on ?? null },
        after: { item: item.name, status, completed_on: completedOn },
      });
    });
    res.json(await loadParticipantRecord(pool, req.params.id, req.user));
  }
);

export default router;
