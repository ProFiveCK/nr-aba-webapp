import express from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'fs/promises';
import { pool } from '../db.js';
import { requireAuth, requirePermission } from '../services/authService.js';
import { actorFrom, recordAudit } from '../services/auditService.js';
import { PERMISSIONS, SFTP_SYNC_METHOD, WINDOWS_SYNC_URL, SYNC_TRIGGER_PATH,
  SYNC_TIMEOUT, SYNC_ALLOWED_HOSTS, PAYEFTS_SYNC_TOKEN } from '../config.js';

const router = express.Router();

// SSRF protection for the Windows sync service. The URL is env-configured,
// but we validate the resolved host against an allowlist before issuing any request to prevent
// the server being used to reach internal metadata/loopback endpoints.
// Private/loopback IPv4 ranges and cloud metadata endpoints we always block.
const BLOCKED_IP_PATTERNS = [
  /^127\./,                        // loopback
  /^10\./,                         // private
  /^192\.168\./,                   // private
  /^172\.(1[6-9]|2[0-9]|3[01])\./, // private
  /^169\.254\./,                   // link-local / metadata (AWS/GCP/Azure)
  /^0\./,                          // 0.0.0.0/8
];

function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  // IPv6 loopback and metadata
  if (host === '::1' || host === '::' || host === '[::1]' || host === 'metadata.google.internal') return true;
  // Allowlist takes precedence if configured
  if (SYNC_ALLOWED_HOSTS.length && SYNC_ALLOWED_HOSTS.includes(host)) return false;
  // Block RFC1918 / loopback / metadata by default
  if (BLOCKED_IP_PATTERNS.some((re) => re.test(host))) return true;
  // host.docker.internal is a Docker alias to the host — allow it only when explicitly allowlisted
  if (host === 'host.docker.internal') return SYNC_ALLOWED_HOSTS.includes(host) ? false : true;
  return false;
}

async function safeFetchSyncUrl(url, init) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('WINDOWS_SYNC_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WINDOWS_SYNC_URL must use http or https.');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(`WINDOWS_SYNC_URL host "${parsed.hostname}" is blocked by SSRF protection. Add it to SYNC_ALLOWED_HOSTS if it is legitimate.`);
  }
  return fetch(url, init);
}

// ========== SFTP SYNC ENDPOINTS ==========

// The Windows service owns both paths. Its worker saves every result under the
// request ID, so the outcome survives a dropped connection or a backend restart.
// The worker stops WinSCP after five minutes and then copies the files.
const payEftsWaitMs = 360_000;
const payEftsPath = '/payroll/payefts/sync';
const payEftsFailures = ['timeout', 'connect', 'transfer', 'access', 'busy', 'setup', 'copy'];
let payEftsCurrent = null;
const payEftsRecoveries = new Map();

async function askPayEfts(path, { timeoutMs, ...init }) {
  try {
    const response = await safeFetchSyncUrl(new URL(path, WINDOWS_SYNC_URL), {
      ...init,
      redirect: 'error',
      headers: { ...init.headers, Authorization: `Bearer ${PAYEFTS_SYNC_TOKEN}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

const isCount = n => Number.isSafeInteger(n) && n >= 0;
// Windows PowerShell 5.1 can serialise an array as { value: [...], Count }.
const listOf = value => (Array.isArray(value) ? value : Array.isArray(value?.value) ? value.value : []);
const fileNames = list => listOf(list)
  .filter(name => typeof name === 'string').slice(0, 20).map(name => name.slice(0, 200));

// What happened to each file the worker found: copied, present (already in the
// folder), duplicate (same contents as the delivered file `sameAs`), conflict
// or failed.
const payEftsFileResults = ['copied', 'present', 'duplicate', 'conflict', 'failed'];
const payEftsFiles = list => listOf(list)
  .filter(file => typeof file?.name === 'string' && payEftsFileResults.includes(file.result))
  .slice(0, 200)
  .map(({ name, result, sameAs }) => ({
    name: name.slice(0, 200), result,
    ...(typeof sameAs === 'string' && sameAs ? { sameAs: sameAs.slice(0, 200) } : {}),
  }));

// Results recorded before the worker listed every file named only the skipped ones.
function payEftsFilesOf(metadata) {
  return metadata.files ?? [
    ...fileNames(metadata.seenBeforeFiles).map(name => ({ name, result: 'duplicate' })),
    ...fileNames(metadata.conflictFiles).map(name => ({ name, result: 'conflict' })),
  ];
}

// Turns a worker result into the audit entry to record. Anything unexpected is
// no outcome. Older workers report success without the breakdown.
function payEftsOutcome(result, requestId) {
  if (!result || typeof result !== 'object') return null;
  const { success, downloaded, duplicates, conflicts, alreadyPresent, seenBefore } = result;
  if (success === true && [downloaded, duplicates, conflicts].every(isCount)) {
    const metadata = { downloaded, duplicates, conflicts };
    if (isCount(alreadyPresent) && isCount(seenBefore)) {
      Object.assign(metadata, {
        alreadyPresent, seenBefore,
        files: result.files === undefined ? payEftsFilesOf(result) : payEftsFiles(result.files),
      });
    }
    return { action: 'payroll.payefts.completed', metadata };
  }
  if (success === false && String(result.requestId).toLowerCase() === requestId) {
    const reason = payEftsFailures.includes(result.reason) ? result.reason : 'error';
    return {
      action: 'payroll.payefts.failed',
      metadata: { reason, downloaded: isCount(downloaded) ? downloaded : 0, files: payEftsFiles(result.files) },
    };
  }
  return null;
}

// The listener handles one request at a time, so asking for a saved result
// waits for a run that is still in progress.
async function settlePayEfts(audit, posted, timeoutMs, recordUnconfirmed = true) {
  const outcome = payEftsOutcome(posted, audit.entityId) ?? payEftsOutcome(
    await askPayEfts(`/payroll/payefts/result?requestId=${audit.entityId}`, { timeoutMs }), audit.entityId,
  );
  if (outcome || recordUnconfirmed) {
    await recordAudit({ ...audit, ...(outcome ?? { action: 'payroll.payefts.unconfirmed' }) });
  }
}

async function runPayEfts(audit) {
  try {
    const posted = await askPayEfts('/payroll/payefts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: audit.entityId }),
      timeoutMs: payEftsWaitMs,
    });
    await settlePayEfts(audit, posted, payEftsWaitMs);
  } finally {
    payEftsCurrent = null;
  }
}

// A started request that this process is not running was cut off by a restart.
// Collect its saved result. It stays unsettled while the run may still finish.
function recoverPayEfts(audit, requestedAt) {
  const id = audit.entityId;
  if (!payEftsRecoveries.has(id)) {
    const expired = Date.now() - requestedAt.getTime() >= payEftsWaitMs;
    payEftsRecoveries.set(id, settlePayEfts(audit, null, 15_000, expired).finally(() => payEftsRecoveries.delete(id)));
  }
  return payEftsRecoveries.get(id);
}

router.post(payEftsPath, requirePermission(PERMISSIONS.PAYROLL_ACCESS), async (req, res) => {
  const audit = { actor: actorFrom(req), entityType: 'payroll_payefts', entityId: randomUUID() };
  const requesterName = req.user.display_name || req.user.login_alias || req.user.email;
  if (SFTP_SYNC_METHOD !== 'direct' || !PAYEFTS_SYNC_TOKEN) {
    await recordAudit({ ...audit, action: 'payroll.payefts.not_configured', metadata: { requesterName } });
    return res.status(503).json({ message: 'Payroll downloads are not configured. Contact ICT.' });
  }
  if (payEftsCurrent) {
    await recordAudit({ ...audit, action: 'payroll.payefts.busy', metadata: { requesterName } });
    return res.status(409).json({ message: 'A PayEFTs download is already running.' });
  }
  payEftsCurrent = audit.entityId;
  await recordAudit({ ...audit, action: 'payroll.payefts.started', metadata: { requesterName } });
  void runPayEfts(audit);
  return res.status(202).json({ status: 'processing', requestId: audit.entityId });
});

function payEftsStatus(action, requestedAt, requestId) {
  if (action === 'payroll.payefts.started') {
    return requestId === payEftsCurrent || Date.now() - requestedAt.getTime() < payEftsWaitMs
      ? 'processing' : 'unconfirmed';
  }
  return action.replace('payroll.payefts.', '');
}

async function latestPayEfts(userId, requestId) {
  const { rows: [entry] } = await pool.query(`
    SELECT entity_id, action, metadata, created_at
    FROM audit_log
    WHERE actor_id = $1 AND entity_type = 'payroll_payefts' AND entity_id IS NOT NULL
      AND action IN ('payroll.payefts.started', 'payroll.payefts.completed',
                     'payroll.payefts.failed', 'payroll.payefts.unconfirmed')
      AND ($2::text IS NULL OR entity_id = $2)
    ORDER BY id DESC LIMIT 1
  `, [userId, requestId ?? null]);
  return entry;
}

router.get(payEftsPath, requirePermission(PERMISSIONS.PAYROLL_ACCESS), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  let entry = await latestPayEfts(req.user.id, req.query.requestId);
  if (!entry) return res.json({ status: req.query.requestId ? 'unconfirmed' : 'idle' });
  const requestId = entry.entity_id;
  if (entry.action === 'payroll.payefts.started' && requestId !== payEftsCurrent) {
    await recoverPayEfts({ actor: actorFrom(req), entityType: 'payroll_payefts', entityId: requestId }, entry.created_at);
    entry = await latestPayEfts(req.user.id, requestId);
  }
  const status = payEftsStatus(entry.action, entry.created_at, requestId);
  if (status === 'completed' || status === 'failed') {
    const { seenBeforeFiles, conflictFiles, ...metadata } = entry.metadata;
    return res.json({
      status, requestId, completedAt: entry.created_at, ...metadata,
      files: payEftsFilesOf(entry.metadata),
    });
  }
  return res.json({ status, requestId });
});

// Older runs recorded only the outcome, without a request ID. Give each of
// those events its own row and leave the original request time unknown.
router.get('/payroll/payefts/history', requirePermission(PERMISSIONS.PAYROLL_ACCESS), async (req, res) => {
  const page = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
    return res.status(400).json({ message: 'Invalid history page.' });
  }
  const pageSize = 15;
  res.set('Cache-Control', 'private, no-store');
  const { rows } = await pool.query(`
    WITH requests AS (
      SELECT COALESCE(entity_id, 'legacy:' || id) AS request_id,
             actor_id, MAX(actor_email) AS email, MAX(metadata->>'requesterName') AS saved_name,
             MIN(created_at) FILTER (WHERE action IN (
               'payroll.payefts.started', 'payroll.payefts.busy', 'payroll.payefts.not_configured'
             )) AS requested_at,
             MAX(created_at) FILTER (WHERE action IN (
               'payroll.payefts.completed', 'payroll.payefts.failed', 'payroll.payefts.unconfirmed'
             )) AS finished_at,
             MAX((metadata->>'downloaded')::int) AS downloaded,
             MAX((metadata->>'duplicates')::int) AS duplicates,
             MAX((metadata->>'alreadyPresent')::int) AS already_present,
             MAX((metadata->>'seenBefore')::int) AS seen_before,
             MAX((metadata->>'conflicts')::int) AS conflicts,
             MAX(metadata->>'reason') AS reason,
             (array_agg(action ORDER BY id DESC))[1] AS last_action,
             MIN(id) AS first_id, COUNT(*) OVER()::int AS total
      FROM audit_log
      WHERE entity_type = 'payroll_payefts'
      GROUP BY COALESCE(entity_id, 'legacy:' || id), actor_id
      ORDER BY first_id DESC LIMIT $1 OFFSET $2
    )
    SELECT requests.*, COALESCE(NULLIF(saved_name, ''), NULLIF(r.display_name, ''),
             NULLIF(requests.email, ''), r.login_alias, 'Unknown') AS requester
    FROM requests LEFT JOIN reviewers r ON r.id = requests.actor_id
    ORDER BY first_id DESC
  `, [pageSize, (page - 1) * pageSize]);
  const entries = rows.map(row => ({
    id: row.request_id,
    requestedAt: row.requested_at,
    finishedAt: row.finished_at,
    requester: row.requester,
    status: payEftsStatus(row.last_action, row.requested_at, row.request_id),
    reason: row.reason,
    downloaded: row.downloaded,
    duplicates: row.duplicates,
    alreadyPresent: row.already_present,
    seenBefore: row.seen_before,
    conflicts: row.conflicts,
  }));
  return res.json({ entries, total: rows[0]?.total ?? 0, pageSize });
});

// Trigger a manual SFTP sync (admin only)
router.post('/saas/sync-trigger', requireAuth(['admin']), async (req, res) => {
  try {
    const client = await pool.connect();
    try {
      const requesterEmail = req.user?.email || 'unknown';
      const requesterName = req.user?.display_name || req.user?.email || 'unknown';
      const requesterId = req.user?.id || null;
      
      // Auto-cleanup: Delete sync records older than 30 days
      await client.query(`
        DELETE FROM sftp_sync_requests 
        WHERE requested_at < NOW() - INTERVAL '30 days'
      `);
      
      // Check if there's already a pending request in the last 5 minutes
      const recent = await client.query(`
        SELECT id FROM sftp_sync_requests 
        WHERE status IN ('pending', 'processing')
        AND requested_at > NOW() - INTERVAL '5 minutes'
        ORDER BY requested_at DESC 
        LIMIT 1
      `);
      
      if (recent.rows.length > 0) {
        return res.status(429).json({ 
          message: 'A sync request is already pending or processing from the last 5 minutes. Please wait before requesting another sync.' 
        });
      }
      
      // Insert new sync request
      const result = await client.query(`
        INSERT INTO sftp_sync_requests (requested_by, requester_email, requester_name, status, notes) 
        VALUES ($1, $2, $3, $4, $5) 
        RETURNING id, requested_at
      `, [
        requesterId, 
        requesterEmail,
        requesterName,
        SFTP_SYNC_METHOD === 'database' ? 'pending' : 'processing',
        req.body?.notes || 'Manual sync triggered from web interface'
      ]);
      
      const requestId = result.rows[0].id;
      
      // Handle different sync methods
      if (SFTP_SYNC_METHOD === 'direct') {
        // Call Windows web service directly
        try {
          console.log(`[SFTP Sync] Attempting direct sync to ${WINDOWS_SYNC_URL}`);
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), SYNC_TIMEOUT);
          
          const windowsResponse = await safeFetchSyncUrl(WINDOWS_SYNC_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
              requestId, 
              requestedBy: requesterEmail,
              timestamp: new Date().toISOString()
            }),
            signal: controller.signal
          });
          
          clearTimeout(timeoutId);
          
          if (!windowsResponse.ok) {
            const errorText = await windowsResponse.text().catch(() => 'No error details');
            throw new Error(`Windows service responded with status ${windowsResponse.status}: ${errorText}`);
          }
          
          const syncResult = await windowsResponse.json();
          console.log(`[SFTP Sync] Direct sync completed:`, syncResult);
          
          // Update database with success
          await client.query(`
            UPDATE sftp_sync_requests 
            SET status = 'completed', completed_at = NOW(), files_synced = $2
            WHERE id = $1
          `, [requestId, syncResult.filesCount || 0]);
          
          res.json({
            success: true,
            message: 'Sync completed successfully',
            requestId: requestId,
            filesCount: syncResult.filesCount || 0,
            method: 'direct'
          });
          
        } catch (syncError) {
          console.error(`[SFTP Sync] Direct sync failed:`, syncError);
          
          // Determine the specific error type
          let errorMessage = syncError.message;
          if (syncError.name === 'AbortError' || syncError.message.includes('aborted')) {
            errorMessage = `Sync request timed out after ${SYNC_TIMEOUT}ms. The Windows sync service may be unreachable at ${WINDOWS_SYNC_URL}`;
          } else if (syncError.message.includes('fetch failed') || syncError.message.includes('ECONNREFUSED') || syncError.message.includes('ENOTFOUND')) {
            errorMessage = `Cannot connect to Windows sync service at ${WINDOWS_SYNC_URL}. Please ensure the service is running and accessible.`;
          } else if (syncError.message.includes('ECONNRESET')) {
            errorMessage = `Connection to Windows sync service was reset. The service may have crashed or closed the connection.`;
          }
          
          // Update database with failure
          await client.query(`
            UPDATE sftp_sync_requests 
            SET status = 'failed', completed_at = NOW(), error_message = $2
            WHERE id = $1
          `, [requestId, errorMessage]);
          
          throw new Error(`Sync failed: ${errorMessage}`);
        }
        
      } else if (SFTP_SYNC_METHOD === 'file' && SYNC_TRIGGER_PATH) {
        // File-based trigger
        try {
          const triggerData = {
            requestId,
            requestedBy: requesterEmail,
            requestedAt: new Date().toISOString()
          };
          
          await fs.writeFile(SYNC_TRIGGER_PATH, JSON.stringify(triggerData));
          
          // For file-based, we return immediately and let the scheduled script handle it
          res.json({
            success: true,
            message: 'Sync request submitted. The Windows service will process this shortly.',
            requestId: requestId,
            method: 'file'
          });
          
        } catch (fileError) {
          await client.query(`
            UPDATE sftp_sync_requests 
            SET status = 'failed', completed_at = NOW(), error_message = $2
            WHERE id = $1
          `, [requestId, `File trigger failed: ${fileError.message}`]);
          
          throw new Error(`Failed to create trigger file: ${fileError.message}`);
        }
        
      } else {
        // Database-only method (original approach)
        res.json({ 
          success: true, 
          message: 'Sync request submitted. The next scheduled sync (within 15 minutes) will process this request.',
          requestId: requestId,
          method: 'database',
          warning: 'This method requires waiting for the next scheduled sync cycle.'
        });
      }
      
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Failed to create sync request:', error);
    res.status(500).json({ 
      success: false,
      message: error.message || 'Failed to submit sync request.' 
    });
  }
});

// Get sync configuration info
router.get('/saas/config', requireAuth(), async (req, res) => {
  const config = {
    method: SFTP_SYNC_METHOD,
    immediateSync: SFTP_SYNC_METHOD !== 'database',
    description: {
      'direct': 'Immediate sync via Windows web service',
      'file': 'Immediate sync via file trigger',
      'database': 'Scheduled sync (up to 15 minute delay)'
    }[SFTP_SYNC_METHOD] || 'Unknown method',
    windowsSyncUrl: SFTP_SYNC_METHOD === 'direct' ? WINDOWS_SYNC_URL : null,
    syncTriggerPath: SFTP_SYNC_METHOD === 'file' ? SYNC_TRIGGER_PATH : null,
    syncTimeout: SYNC_TIMEOUT
  };
  
  console.log(`[SFTP Sync] Config requested:`, config);
  res.json(config);
});

// Get recent sync requests for status display
router.get('/saas/sync-history', requireAuth(), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 10, 50);
    const client = await pool.connect();
    try {
      // Auto-cleanup: Delete sync records older than 30 days
      await client.query(`
        DELETE FROM sftp_sync_requests 
        WHERE requested_at < NOW() - INTERVAL '30 days'
      `);
      
      const result = await client.query(`
        SELECT 
          id, 
          requested_at, 
          requester_email,
          requester_name,
          status, 
          completed_at, 
          error_message, 
          files_synced,
          notes
        FROM sftp_sync_requests 
        ORDER BY requested_at DESC 
        LIMIT $1
      `, [limit]);
      
      res.json(result.rows);
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Failed to fetch sync history:', error);
    res.status(500).json({ message: 'Failed to load sync history.' });
  }
});

export default router;
