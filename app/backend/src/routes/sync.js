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

// The Windows service owns both paths. The audit trail lets a user recover
// the outcome after refreshing the page or losing the original connection.
const payEftsTimeoutMs = 180_000;
const payEftsPath = '/payroll/payefts/sync';
let payEftsRunning = false;

async function runPayEfts(audit) {
  try {
    const url = new URL('/payroll/payefts', WINDOWS_SYNC_URL);
    const response = await safeFetchSyncUrl(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${PAYEFTS_SYNC_TOKEN}` },
      signal: AbortSignal.timeout(payEftsTimeoutMs),
    });
    if (!response.ok) throw new Error('Windows service rejected the download.');
    const { success, downloaded, duplicates, conflicts } = await response.json();
    if (success !== true || ![downloaded, duplicates, conflicts].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Unconfirmed PayEFTs result.');
    }
    await recordAudit({ ...audit, action: 'payroll.payefts.completed', metadata: { downloaded, duplicates, conflicts } });
  } catch {
    await recordAudit({ ...audit, action: 'payroll.payefts.unconfirmed' });
  } finally {
    payEftsRunning = false;
  }
}

router.post(payEftsPath, requirePermission(PERMISSIONS.PAYROLL_ACCESS), async (req, res) => {
  const audit = { actor: actorFrom(req), entityType: 'payroll_payefts', entityId: randomUUID() };
  const requesterName = req.user.display_name || req.user.login_alias || req.user.email;
  if (SFTP_SYNC_METHOD !== 'direct' || !PAYEFTS_SYNC_TOKEN) {
    await recordAudit({ ...audit, action: 'payroll.payefts.not_configured', metadata: { requesterName } });
    return res.status(503).json({ message: 'Payroll downloads are not configured. Contact ICT.' });
  }
  if (payEftsRunning) {
    await recordAudit({ ...audit, action: 'payroll.payefts.busy', metadata: { requesterName } });
    return res.status(409).json({ message: 'A PayEFTs download is already running.' });
  }
  payEftsRunning = true;
  await recordAudit({ ...audit, action: 'payroll.payefts.started', metadata: { requesterName } });
  void runPayEfts(audit);
  return res.status(202).json({ status: 'processing', requestId: audit.entityId });
});

function payEftsStatus(action, requestedAt) {
  if (action === 'payroll.payefts.started') {
    // A restart can interrupt a transfer before its final audit event is recorded.
    return Date.now() - requestedAt.getTime() < payEftsTimeoutMs + 10_000 ? 'processing' : 'unconfirmed';
  }
  return action.replace('payroll.payefts.', '');
}

router.get(payEftsPath, requirePermission(PERMISSIONS.PAYROLL_ACCESS), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const { rows: [entry] } = await pool.query(`
    SELECT entity_id, action, metadata, created_at
    FROM audit_log
    WHERE actor_id = $1 AND entity_type = 'payroll_payefts' AND entity_id IS NOT NULL
      AND action IN ('payroll.payefts.started', 'payroll.payefts.completed', 'payroll.payefts.unconfirmed')
      AND ($2::text IS NULL OR entity_id = $2)
    ORDER BY id DESC LIMIT 1
  `, [req.user.id, req.query.requestId ?? null]);
  if (!entry) return res.json({ status: req.query.requestId ? 'unconfirmed' : 'idle' });
  const requestId = entry.entity_id;
  if (entry.action === 'payroll.payefts.completed') {
    return res.json({ status: 'completed', requestId, completedAt: entry.created_at, ...entry.metadata });
  }
  return res.json({ status: payEftsStatus(entry.action, entry.created_at), requestId });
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
               'payroll.payefts.completed', 'payroll.payefts.unconfirmed'
             )) AS finished_at,
             MAX((metadata->>'downloaded')::int) AS downloaded,
             MAX((metadata->>'duplicates')::int) AS duplicates,
             MAX((metadata->>'conflicts')::int) AS conflicts,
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
    status: payEftsStatus(row.last_action, row.requested_at),
    downloaded: row.downloaded,
    duplicates: row.duplicates,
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
