import pg from 'pg';
import { readFileSync } from 'node:fs';
import {initOrganisationHierarchySchema,initParentApproverSchema} from './services/organisationHierarchy.js';
import { initGovernmentLeaveSchema } from './services/governmentLeaveSchema.js';
import { initPolicySchema, addMissingPolicyHeadingIds } from './services/policySchema.js';
import dotenv from 'dotenv';
import { newCardCode } from './lib/fitForDutyRules.js';
import { ALL_CAPABILITIES, LEAVE_ONLY_CAPABILITIES, PERMISSIONS, PREFERENCE_KEYS, RETIRED_LEAVE_GRANTS, ROLE_CAPABILITIES } from './config.js';

dotenv.config();

/**
 * Seeds reviewer_capabilities from the legacy `role` column plus any explicit
 * `permissions` JSONB overrides, so every existing account keeps exactly the
 * access it had before capabilities existed.
 *
 * Runs once, guarded by reviewer_settings.capabilities_backfilled_at — without
 * that guard it would re-grant capabilities an administrator had revoked.
 */
/**
 * Writes down the access that `reviewerSummary`'s role floor used to grant
 * implicitly, so the floor can be deleted.
 *
 * Every account used to receive its role's capabilities whether or not anyone
 * had granted them — which meant a `user` always held `aba_access`, and an
 * administrator could not take it away: the checkbox was disabled, and
 * revoking it in the database changed nothing because the floor put it back
 * on the next request. Somebody who only needs Leave still got ABA.
 *
 * Removing the floor on its own would quietly *reduce* access for any account
 * leaning on it. So this runs first and makes the implicit grants real, one
 * row each, leaving effective permissions identical on the day it runs and
 * editable from then on.
 *
 * Runs once, guarded by reviewer_settings.role_floor_materialised_at.
 */
async function materialiseRoleFloor(client) {
  const { rows: flag } = await client.query(
    'SELECT role_floor_materialised_at FROM reviewer_settings WHERE id = TRUE'
  );
  if (flag.length && flag[0].role_floor_materialised_at) return;

  const { rows: reviewers } = await client.query('SELECT id, role, permissions FROM reviewers');
  let granted = 0;
  for (const reviewer of reviewers) {
    let overrides = reviewer.permissions;
    if (typeof overrides === 'string') {
      try { overrides = JSON.parse(overrides); } catch { overrides = {}; }
    }
    for (const capability of ROLE_CAPABILITIES[reviewer.role] ?? []) {
      // An explicit `false` was already winning over the floor; honour it.
      if (overrides?.[capability] === false) continue;
      const { rowCount } = await client.query(
        `INSERT INTO reviewer_capabilities (reviewer_id, capability)
         VALUES ($1, $2) ON CONFLICT (reviewer_id, capability) DO NOTHING`,
        [reviewer.id, capability]
      );
      granted += rowCount;
    }
  }

  await client.query(
    `INSERT INTO reviewer_settings (id, role_floor_materialised_at) VALUES (TRUE, NOW())
     ON CONFLICT (id) DO UPDATE SET role_floor_materialised_at = NOW()`
  );
  console.info(`[schema] materialised ${granted} role-floor capability grants across ${reviewers.length} accounts`);
}

async function backfillCapabilities(client) {
  const { rows: flag } = await client.query(
    'SELECT capabilities_backfilled_at FROM reviewer_settings WHERE id = TRUE'
  );
  if (flag.length && flag[0].capabilities_backfilled_at) return;

  const { rows: reviewers } = await client.query(
    'SELECT id, role, status, permissions, account_type FROM reviewers'
  );

  let granted = 0;
  for (const reviewer of reviewers) {
    const capabilities = new Set(reviewer.account_type === 'employee' ? [] : ROLE_CAPABILITIES[reviewer.role] ?? []);

    // Active accounts could always submit, regardless of role.
    if (reviewer.account_type !== 'employee' && reviewer.status === 'active') {
      capabilities.add('submit_aba');
      capabilities.add('submit_forex_tt');
    }

    // Explicit JSONB overrides win in both directions.
    let overrides = reviewer.permissions;
    if (typeof overrides === 'string') {
      try { overrides = JSON.parse(overrides); } catch { overrides = {}; }
    }
    for (const [key, value] of Object.entries(overrides || {})) {
      if (!ALL_CAPABILITIES.includes(key)) continue;
      if (value === true) capabilities.add(key);
      else capabilities.delete(key);
    }

    for (const capability of capabilities) {
      await client.query(
        `INSERT INTO reviewer_capabilities (reviewer_id, capability)
         VALUES ($1, $2) ON CONFLICT (reviewer_id, capability) DO NOTHING`,
        [reviewer.id, capability]
      );
      granted += 1;
    }
  }

  await client.query(
    `INSERT INTO reviewer_settings (id, capabilities_backfilled_at) VALUES (TRUE, NOW())
     ON CONFLICT (id) DO UPDATE SET capabilities_backfilled_at = NOW()`
  );
  console.info(`[schema] backfilled ${granted} capability grants across ${reviewers.length} accounts`);
}

/**
 * Makes reviewer_capabilities (plus active HR scopes) the only source of
 * access, without changing what any account can do on the day it runs.
 *
 * Before this, three things decided an account's access and the account page
 * showed one of them:
 * - its ticked capabilities;
 * - the reviewers.permissions JSONB, where `true` granted and `false` denied
 *   any key, and which survived role changes (a reviewer approved through
 *   signup kept FOREX TT review after being made a `user` with every box
 *   unticked);
 * - its role, which added review to reviewers, submit to every active account
 *   and everything to administrators, so unticking those did nothing.
 *
 * This computes each account's effective access exactly as reviewerSummary
 * used to, then:
 * - writes every grant that did not come from an HR scope as an ordinary
 *   capability row, and deletes rows a denial was cancelling;
 * - applies a denial of a scoped Leave capability to the scope rows
 *   themselves, so the scope says what it really grants (a scope left with
 *   nothing is revoked); a denial of hr_access revokes the account's scopes,
 *   since an active scope always implies it;
 * - removes access keys from the JSONB, leaving notification preferences.
 *
 * One deliberate change: full administration (the `admin` key) now comes from
 * the Administrator role alone. A non-administrator who held it loses the
 * staff-account provisioning it unlocked, and the audit entry records that.
 *
 * Runs once, guarded by reviewer_settings.hidden_permissions_retired_at.
 */
async function retireHiddenPermissions(client) {
  const { rows: flag } = await client.query(
    'SELECT hidden_permissions_retired_at FROM reviewer_settings WHERE id = TRUE'
  );
  if (flag.length && flag[0].hidden_permissions_retired_at) return;

  const today = "(NOW() AT TIME ZONE 'Pacific/Nauru')::date";
  const accessKeys = new Set([...Object.values(PERMISSIONS), ...Object.values(RETIRED_LEAVE_GRANTS)].filter((key) => !PREFERENCE_KEYS.includes(key)));
  const legacyAdminGrants = [...ALL_CAPABILITIES, PERMISSIONS.ADMIN];
  const { rows: reviewers } = await client.query('SELECT id, role, status, permissions, account_type FROM reviewers ORDER BY id FOR UPDATE');
  let changedAccounts = 0;
  let narrowedScopes = 0;

  for (const reviewer of reviewers) {
    let stored = reviewer.permissions;
    if (typeof stored === 'string') {
      try { stored = JSON.parse(stored); } catch { stored = {}; }
    }
    stored = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    const staff = reviewer.account_type !== 'employee';
    const explicit = (await client.query(
      'SELECT capability FROM reviewer_capabilities WHERE reviewer_id = $1 ORDER BY capability', [reviewer.id]
    )).rows.map((row) => row.capability);
    const activeScopes = (await client.query(
      `SELECT capabilities FROM hr_access_scopes WHERE reviewer_id = $1 AND revoked_at IS NULL
         AND effective_from <= ${today} AND (effective_to IS NULL OR effective_to >= ${today})`, [reviewer.id]
    )).rows;
    const scoped = new Set(activeScopes.flatMap((scope) => scope.capabilities));
    if (activeScopes.length) scoped.add(PERMISSIONS.HR_ACCESS);

    // reviewerSummary as it was, for an active account (so a deactivated
    // account gets back on reactivation exactly what it would have before).
    const roleImplied = new Set();
    if (staff) {
      roleImplied.add(PERMISSIONS.SUBMIT_ABA).add(PERMISSIONS.SUBMIT_FOREX_TT);
      if (['reviewer', 'admin'].includes(reviewer.role)) roleImplied.add(PERMISSIONS.REVIEW_ABA).add(PERMISSIONS.REVIEW_FOREX_TT);
      if (reviewer.role === 'admin') legacyAdminGrants.forEach((key) => roleImplied.add(key));
    }
    const effective = { ...stored };
    for (const key of [...explicit, ...scoped, ...roleImplied]) effective[key] ??= true;
    const held = (key) => effective[key] === true && (staff || key.startsWith('hr_'));

    const target = ALL_CAPABILITIES.filter((key) =>
      held(key) && (explicit.includes(key) || stored[key] === true || roleImplied.has(key)));
    const removed = explicit.filter((key) => !target.includes(key));
    const added = target.filter((key) => !explicit.includes(key));
    const lostAdmin = held(PERMISSIONS.ADMIN) && reviewer.role !== 'admin';
    const gainedAdmin = staff && reviewer.role === 'admin' && stored[PERMISSIONS.ADMIN] === false;

    if (removed.length) {
      await client.query('DELETE FROM reviewer_capabilities WHERE reviewer_id = $1 AND capability = ANY($2::text[])', [reviewer.id, removed]);
    }
    for (const capability of added) {
      await client.query(
        `INSERT INTO reviewer_capabilities (reviewer_id, capability) VALUES ($1, $2)
         ON CONFLICT (reviewer_id, capability) DO NOTHING`, [reviewer.id, capability]);
    }

    // Denials of scoped Leave access move onto the scopes, current and future.
    const denied = new Set(Object.keys(stored).filter((key) => stored[key] === false && key.startsWith('hr_')));
    const scopeChanges = [];
    if (denied.size) {
      const { rows: scopes } = await client.query(
        `SELECT * FROM hr_access_scopes WHERE reviewer_id = $1 AND revoked_at IS NULL
           AND (effective_to IS NULL OR effective_to >= ${today}) ORDER BY id FOR UPDATE`, [reviewer.id]);
      for (const scope of scopes) {
        const remaining = denied.has(PERMISSIONS.HR_ACCESS) ? [] : scope.capabilities.filter((key) => !denied.has(key));
        if (remaining.length === scope.capabilities.length) continue;
        const reason = 'Access migration: an explicit denial on the account now applies to this assignment.';
        const { rows: [after] } = remaining.length
          ? await client.query('UPDATE hr_access_scopes SET capabilities = $2 WHERE id = $1 RETURNING *', [scope.id, remaining])
          : await client.query('UPDATE hr_access_scopes SET revoked_at = NOW(), revoke_reason = $2 WHERE id = $1 RETURNING *', [scope.id, reason]);
        await client.query(
          `INSERT INTO audit_log (action, entity_type, entity_id, before, after, metadata)
           VALUES ('hr.access_scope.migrated', 'hr_access_scope', $1, $2, $3, $4)`,
          [scope.id, JSON.stringify(scope), JSON.stringify(after), JSON.stringify({ migration: 'retire_hidden_permissions', denied: [...denied] })]);
        scopeChanges.push(scope.id);
        narrowedScopes += 1;
      }
    }

    const preferences = Object.fromEntries(Object.entries(stored).filter(([key]) => !accessKeys.has(key)));
    const jsonChanged = JSON.stringify(preferences) !== JSON.stringify(stored);
    if (jsonChanged) {
      await client.query('UPDATE reviewers SET permissions = $2::jsonb WHERE id = $1', [reviewer.id, JSON.stringify(preferences)]);
    }
    if (removed.length || added.length || jsonChanged || scopeChanges.length || lostAdmin || gainedAdmin) {
      changedAccounts += 1;
      await client.query(
        `INSERT INTO audit_log (action, entity_type, entity_id, before, after, metadata)
         VALUES ('reviewer.permissions.migrated', 'reviewer', $1, $2, $3, $4)`,
        [reviewer.id,
          JSON.stringify({ capabilities: explicit, permissions: stored }),
          JSON.stringify({ capabilities: [...target].sort(), permissions: preferences }),
          JSON.stringify({
            migration: 'retire_hidden_permissions', added, removed, scopes_changed: scopeChanges,
            admin_capability_removed: lostAdmin, admin_now_from_role: gainedAdmin,
          })]);
      if (lostAdmin) console.warn(`[schema] account ${reviewer.id} held full administration without the Administrator role; it now needs that role`);
    }
  }

  await client.query(
    `INSERT INTO reviewer_settings (id, hidden_permissions_retired_at) VALUES (TRUE, NOW())
     ON CONFLICT (id) DO UPDATE SET hidden_permissions_retired_at = NOW()`
  );
  console.info(`[schema] moved hidden access onto capabilities for ${changedAccounts} of ${reviewers.length} accounts; ${narrowedScopes} HR scope(s) narrowed`);
}

/**
 * "Read supporting evidence" is no longer a separate grant: evidence follows
 * the right to decide the leave. Removes the tick from every account and the
 * right from every HR assignment, revoking an assignment that held nothing
 * else, and records each change. Safe to run on every start: once nothing
 * holds the key there is nothing to do.
 */
async function retireEvidenceGrant(client) {
  const key = RETIRED_LEAVE_GRANTS.HR_EVIDENCE_READ;
  const { rows: grants } = await client.query(
    'DELETE FROM reviewer_capabilities WHERE capability = $1 RETURNING reviewer_id', [key]);
  for (const { reviewer_id: reviewerId } of grants) {
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, metadata)
       VALUES ('reviewer.capability.retired', 'reviewer', $1, $2)`,
      [reviewerId, JSON.stringify({ capability: key, reason: 'Evidence now follows the right to decide leave.' })]);
  }
  const { rows: scopes } = await client.query(
    // Revoked assignments are history and stay as they were.
    'SELECT * FROM hr_access_scopes WHERE $1 = ANY(capabilities) AND revoked_at IS NULL ORDER BY id FOR UPDATE', [key]);
  for (const scope of scopes) {
    const remaining = scope.capabilities.filter((capability) => capability !== key);
    // An assignment that held only evidence is revoked with its rights as they were.
    const { rows: [after] } = remaining.length
      ? await client.query('UPDATE hr_access_scopes SET capabilities = $2 WHERE id = $1 RETURNING *', [scope.id, remaining])
      : await client.query(
        `UPDATE hr_access_scopes SET revoked_at = NOW(),
           revoke_reason = 'Supporting evidence is no longer a separate right; it follows leave decisions.'
         WHERE id = $1 RETURNING *`, [scope.id]);
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, before, after, metadata)
       VALUES ('hr.access_scope.migrated', 'hr_access_scope', $1, $2, $3, $4)`,
      [scope.id, JSON.stringify(scope), JSON.stringify(after), JSON.stringify({ migration: 'retire_evidence_grant' })]);
  }
  if (grants.length || scopes.length) {
    console.info(`[schema] retired the supporting-evidence grant from ${grants.length} account(s) and ${scopes.length} HR scope(s)`);
  }
}

/**
 * Fit for Duty access became three levels on 2 December 2026: View, Edit and
 * Admin. This moves each account across and records it: managing the
 * programme or its logins becomes Admin; attendance, data entry and
 * screening become Edit; view only, or opening the app with nothing more,
 * becomes View. Treasury review is unchanged. Each account keeps one level.
 * Nothing to do once no account holds an earlier tick.
 */
const RETIRED_FIT_FOR_DUTY_TICKS = ['public_health_access', 'public_health_assess', 'public_health_register', 'public_health_verify', 'public_health_logins'];
const FIT_FOR_DUTY_LEVELS = [PERMISSIONS.PUBLIC_HEALTH_VIEW, PERMISSIONS.PUBLIC_HEALTH_EDIT, PERMISSIONS.PUBLIC_HEALTH_MANAGE];

export async function mergeFitForDutyTicks(client) {
  const { rows } = await client.query(
    `SELECT reviewer_id, array_agg(capability ORDER BY capability) AS held FROM reviewer_capabilities
      WHERE reviewer_id IN (SELECT reviewer_id FROM reviewer_capabilities WHERE capability = ANY($1::text[]))
        AND capability = ANY($2::text[])
      GROUP BY reviewer_id`,
    [RETIRED_FIT_FOR_DUTY_TICKS, [...RETIRED_FIT_FOR_DUTY_TICKS, ...FIT_FOR_DUTY_LEVELS, PERMISSIONS.PUBLIC_HEALTH_REVIEW]]);
  for (const { reviewer_id: reviewerId, held } of rows) {
    const has = (...keys) => keys.some((key) => held.includes(key));
    const level = has('public_health_manage', 'public_health_logins') ? PERMISSIONS.PUBLIC_HEALTH_MANAGE
      : has('public_health_edit', 'public_health_assess', 'public_health_register', 'public_health_verify') ? PERMISSIONS.PUBLIC_HEALTH_EDIT
      : has('public_health_view') || !has(PERMISSIONS.PUBLIC_HEALTH_REVIEW) ? PERMISSIONS.PUBLIC_HEALTH_VIEW
      : null;
    await client.query(
      'DELETE FROM reviewer_capabilities WHERE reviewer_id = $1 AND capability = ANY($2::text[])',
      [reviewerId, [...RETIRED_FIT_FOR_DUTY_TICKS, ...FIT_FOR_DUTY_LEVELS.filter((key) => key !== level)]]);
    if (level) {
      await client.query(
        'INSERT INTO reviewer_capabilities (reviewer_id, capability) VALUES ($1, $2) ON CONFLICT (reviewer_id, capability) DO NOTHING',
        [reviewerId, level]);
    }
    const after = held.filter((key) => !RETIRED_FIT_FOR_DUTY_TICKS.includes(key) && !FIT_FOR_DUTY_LEVELS.includes(key)).concat(level ? [level] : []).sort();
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, before, after, metadata)
       VALUES ('reviewer.capabilities.migrated', 'reviewer', $1, $2, $3, $4)`,
      [reviewerId, JSON.stringify({ capabilities: held }), JSON.stringify({ capabilities: after }),
        JSON.stringify({ reason: 'Fit for Duty access is now View, Edit or Admin.' })]);
  }
  if (rows.length) console.info(`[schema] moved ${rows.length} account(s) to Fit for Duty View, Edit or Admin`);
}

/**
 * Leave-only accounts hold Leave access only (LEAVE_ONLY_CAPABILITIES). Writes
 * refuse anything else; this removes what was ticked before that rule, records
 * each removal, and has nothing to do once none is left.
 */
async function fenceLeaveOnlyAccounts(client) {
  const { rows } = await client.query(
    `DELETE FROM reviewer_capabilities c USING reviewers r
      WHERE r.id = c.reviewer_id AND r.account_type = 'employee' AND NOT (c.capability = ANY($1::text[]))
      RETURNING c.reviewer_id, c.capability`, [LEAVE_ONLY_CAPABILITIES]);
  for (const { reviewer_id: reviewerId, capability } of rows) {
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, metadata)
       VALUES ('reviewer.capability.retired', 'reviewer', $1, $2)`,
      [reviewerId, JSON.stringify({ capability, reason: 'Leave-only accounts hold Leave access only.' })]);
  }
  if (rows.length) console.info(`[schema] removed ${rows.length} grant(s) a leave-only account may not hold`);
}

/**
 * Leave rights beyond applying come from Leave settings, not ticks (see
 * services/hrAccess.js). This moves existing accounts across and records each
 * change; once nothing holds an old right there is nothing to do.
 *
 * - The old "Approve leave", "Manage staff", "Manage balances" and "Read
 *   reports" ticks are removed. Approving now follows a nomination, so anyone
 *   who had the approval tick without one is named in a warning.
 * - An HR assignment holding staff, balance or report rights becomes one HR
 *   officer assignment; one that only held leave decisions is revoked, as
 *   decisions follow nominations.
 */
async function moveLeaveRightsToSettings(client) {
  const { approverHolderSql, HR_OFFICER } = await import('./services/hrAccess.js');
  const officerRights = [RETIRED_LEAVE_GRANTS.HR_STAFF_MANAGE, RETIRED_LEAVE_GRANTS.HR_BALANCE_MANAGE, RETIRED_LEAVE_GRANTS.HR_REPORT_READ];
  const retired = [...officerRights, PERMISSIONS.HR_LEAVE_APPROVE];

  // Widen the scope check once so assignments can hold the single right.
  const { rows: checks } = await client.query(
    "SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'hr_access_scopes'::regclass AND contype = 'c'");
  for (const check of checks) {
    if (!check.def.includes('hr_staff_manage') || check.def.includes(HR_OFFICER)) continue;
    await client.query(`ALTER TABLE hr_access_scopes DROP CONSTRAINT "${check.conname.replace(/"/g, '')}"`);
    await client.query(`ALTER TABLE hr_access_scopes ADD CONSTRAINT "${check.conname.replace(/"/g, '')}" CHECK (cardinality(capabilities) BETWEEN 1 AND 6
      AND capabilities <@ ARRAY['hr_officer','hr_staff_manage','hr_leave_approve','hr_balance_manage','hr_report_read','hr_evidence_read']::text[])`);
  }

  const { rows: ticks } = await client.query(
    `DELETE FROM reviewer_capabilities c WHERE c.capability = ANY($1::text[])
     RETURNING c.reviewer_id, c.capability, ${approverHolderSql('c.reviewer_id')} AS nominated`, [retired]);
  const unnominated = new Set();
  for (const { reviewer_id: reviewerId, capability, nominated } of ticks) {
    if (capability === PERMISSIONS.HR_LEAVE_APPROVE && !nominated) unnominated.add(reviewerId);
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, metadata) VALUES ('reviewer.capability.retired', 'reviewer', $1, $2)`,
      [reviewerId, JSON.stringify({ capability, nominated, reason: 'Leave rights now come from Leave settings.' })]);
  }

  const { rows: scopes } = await client.query(
    "SELECT * FROM hr_access_scopes WHERE revoked_at IS NULL AND capabilities <> ARRAY['hr_officer']::text[] ORDER BY id FOR UPDATE");
  let revoked = 0;
  for (const scope of scopes) {
    const officer = scope.capabilities.some((right) => officerRights.includes(right));
    const { rows: [after] } = officer
      ? await client.query('UPDATE hr_access_scopes SET capabilities = $2 WHERE id = $1 RETURNING *', [scope.id, [HR_OFFICER]])
      : await client.query(
        `UPDATE hr_access_scopes SET revoked_at = NOW(),
           revoke_reason = 'Leave decisions now follow approver nominations in Leave settings.' WHERE id = $1 RETURNING *`, [scope.id]);
    if (!officer) revoked += 1;
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, before, after, metadata)
       VALUES ('hr.access_scope.migrated', 'hr_access_scope', $1, $2, $3, $4)`,
      [scope.id, JSON.stringify(scope), JSON.stringify(after), JSON.stringify({ migration: 'leave_rights_to_settings' })]);
  }

  if (ticks.length || scopes.length) {
    console.info(`[schema] Leave rights moved to Leave settings: ${ticks.length} tick(s) removed, ${scopes.length - revoked} HR assignment(s) now HR officer, ${revoked} decisions-only assignment(s) revoked`);
  }
  if (unnominated.size) {
    console.warn(`[schema] ${unnominated.size} account(s) had "Approve leave" but hold no approval nomination; nominate them in Leave settings if they still approve: ${[...unnominated].join(', ')}`);
  }
}

const { Pool } = pg;

const useSSL = process.env.DB_SSL === 'true';

// Block the postgres/postgres both-default combo in production — require explicit config.
// DB_USER=postgres with a real password is fine (it's the standard superuser name).
// Only block when BOTH user and password are the literal default "postgres".
const dbUser = process.env.DB_USER;
const dbPassword = process.env.DB_PASSWORD;

if (!process.env.DATABASE_URL) {
  if (!dbUser || !dbPassword) {
    console.error('FATAL: DB_USER and DB_PASSWORD must be set explicitly (or provide DATABASE_URL). Refusing to start without credentials.');
    process.exit(1);
  }
  // Block the well-known default combo unless explicitly opted in for dev.
  if (dbUser === 'postgres' && dbPassword === 'postgres' && process.env.DB_ALLOW_DEFAULT_CREDS !== 'true') {
    console.error('FATAL: DB_USER=postgres with DB_PASSWORD=postgres is the default combo. Set DB_ALLOW_DEFAULT_CREDS=true for dev or use a real password.');
    process.exit(1);
  }
}

// A DATE column is a calendar day, not an instant. Left to itself pg parses
// one into a JS Date at local midnight, which then serialises to JSON as a UTC
// timestamp — so a leave date written as 2026-08-27 can reach the browser as
// "2026-08-26T12:00:00.000Z" and be read as the day before, and any code that
// expects "YYYY-MM-DD" silently gets nothing usable. Handing DATE back as the
// string Postgres already stores removes that whole class of bug.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

const connectionConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : {
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT) || 5432,
      user: dbUser,
      password: dbPassword,
      database: process.env.DB_NAME || 'aba',
    };

if (useSSL) {
  // Validate the server certificate. Provide the CA via DB_SSL_CA (path or inline PEM),
  // or set DB_SSL_REJECT_UNAUTHORIZED=false only for development to opt into insecure mode.
  const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
  const sslOpts = { rejectUnauthorized };
  if (rejectUnauthorized) {
    const ca = process.env.DB_SSL_CA;
    if (ca) {
      // Treat as a filesystem path if it doesn't look like a PEM block, otherwise inline PEM.
      sslOpts.ca = /-----BEGIN/.test(ca) ? ca : undefined;
      if (!sslOpts.ca) {
        try {
          sslOpts.ca = readFileSync(ca, 'utf8');
        } catch (err) {
          console.error('FATAL: DB_SSL_CA path could not be read:', err.message);
          process.exit(1);
        }
      }
    } else {
      // Fall back to the well-known CA bundle if available, otherwise rely on Node's defaults.
    }
  }
  connectionConfig.ssl = sslOpts;
}

export const pool = new Pool(connectionConfig);

/**
 * Blanks the health values the withdrawn Fit for Duty health records wrote
 * into the audit log: check-in measurements, goals, and health notes on
 * participant records. Those are kept in a separate system under privacy law.
 *
 * The log is append-only by trigger, so the trigger is lifted for these two
 * statements inside the schema transaction, and the purge is itself logged.
 * It does nothing once there is nothing left to remove. Returns the count.
 */
export async function purgeHealthAudit(client) {
  const healthEvent = `(action LIKE 'public_health.assessment.%' OR action LIKE 'public_health.goal.%')
    AND (before IS NOT NULL OR after IS NOT NULL)`;
  const notesEvent = `action LIKE 'public_health.participant.%'
    AND (COALESCE(before ? 'health_notes', FALSE) OR COALESCE(after ? 'health_notes', FALSE))`;
  const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM audit_log WHERE (${healthEvent}) OR (${notesEvent})`);
  if (!n) return 0;
  await client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_change');
  await client.query(`
    UPDATE audit_log SET before = NULL, after = NULL,
           metadata = COALESCE(metadata, '{}'::jsonb) || '{"health_values_removed": true}'::jsonb
     WHERE ${healthEvent}`);
  await client.query(`UPDATE audit_log SET before = before - 'health_notes', after = after - 'health_notes' WHERE ${notesEvent}`);
  await client.query('ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_change');
  await client.query(
    `INSERT INTO audit_log (action, entity_type, entity_id, metadata) VALUES ('public_health.health_records.purged', 'public_health_settings', 'programme', $1)`,
    [JSON.stringify({ entries: n, reason: 'Health measurements are kept in a separate system under privacy law.' })]
  );
  return n;
}

export async function initSchema() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');

    await client.query(`
      CREATE TABLE IF NOT EXISTS sanity_thresholds (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        currency TEXT DEFAULT 'AUD',
        amount_limit NUMERIC(18,2) NOT NULL,
        per_account_daily_limit INTEGER,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE sanity_thresholds ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT FALSE');
    await client.query('UPDATE sanity_thresholds SET active = COALESCE(active, FALSE)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS whitelist_entries (
        id SERIAL PRIMARY KEY,
        bsb VARCHAR(7) NOT NULL,
        account VARCHAR(16) NOT NULL,
        alias TEXT NOT NULL,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (bsb, account)
      );
    `);
    await client.query('ALTER TABLE whitelist_entries ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT FALSE');
    await client.query('UPDATE whitelist_entries SET active = COALESCE(active, FALSE)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS blacklist_entries (
        id SERIAL PRIMARY KEY,
        bsb VARCHAR(7) NOT NULL,
        account VARCHAR(16),
        all_accounts BOOLEAN NOT NULL DEFAULT FALSE,
        label TEXT,
        notes TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (bsb, account)
      );
    `);
    await client.query('ALTER TABLE blacklist_entries ADD COLUMN IF NOT EXISTS label TEXT');
    await client.query('ALTER TABLE blacklist_entries ADD COLUMN IF NOT EXISTS notes TEXT');
    await client.query('ALTER TABLE blacklist_entries ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE');
    await client.query('ALTER TABLE blacklist_entries ADD COLUMN IF NOT EXISTS all_accounts BOOLEAN DEFAULT FALSE');
    await client.query('ALTER TABLE blacklist_entries ALTER COLUMN account DROP NOT NULL');
    await client.query('UPDATE blacklist_entries SET active = COALESCE(active, TRUE)');
    await client.query('UPDATE blacklist_entries SET all_accounts = COALESCE(all_accounts, FALSE)');
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS blacklist_entries_all_accounts_bsb_idx
        ON blacklist_entries (bsb)
        WHERE all_accounts = TRUE
    `);
    await client.query(`
      INSERT INTO blacklist_entries (bsb, account, all_accounts, label, notes, active)
      VALUES ('633-000', NULL, TRUE, 'BSB-wide block', 'Migrated from the previous hard-coded BSB restriction.', TRUE)
      ON CONFLICT DO NOTHING
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS suppliers (
        id SERIAL PRIMARY KEY,
        supplier_id TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL,
        email TEXT,
        bsb VARCHAR(7),
        account VARCHAR(16),
        account_name TEXT,
        need_cba_bank_account BOOLEAN NOT NULL DEFAULT TRUE,
        status TEXT NOT NULL DEFAULT 'blocked' CHECK (status IN ('blocked','enabled','removed')),
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bsb VARCHAR(7)');
    await client.query('ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS account VARCHAR(16)');
    await client.query('ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS account_name TEXT');
    await client.query('ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS status TEXT DEFAULT \'blocked\'');
    await client.query('ALTER TABLE suppliers DROP CONSTRAINT IF EXISTS suppliers_status_check');
    await client.query(`
      ALTER TABLE suppliers
      ADD CONSTRAINT suppliers_status_check CHECK (status IN ('blocked','enabled','removed'))
    `);
    await client.query('ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS need_cba_bank_account BOOLEAN DEFAULT TRUE');
    await client.query('UPDATE suppliers SET need_cba_bank_account = COALESCE(need_cba_bank_account, TRUE)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_suppliers_supplier_id ON suppliers(supplier_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_suppliers_description ON suppliers(description)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_suppliers_status ON suppliers(status)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS reviewers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        display_name TEXT,
        role TEXT NOT NULL DEFAULT 'reviewer',
        password_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
        must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
        last_login_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS department_code TEXT');
    await client.query('ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS division_code TEXT DEFAULT \'00\'');
    await client.query('UPDATE reviewers SET division_code = COALESCE(division_code, \'00\')');
    await client.query('ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS notify_on_submission BOOLEAN DEFAULT TRUE');
    await client.query('ALTER TABLE reviewers DROP COLUMN IF EXISTS default_bank_preset');
    await client.query('ALTER TABLE reviewers ALTER COLUMN notify_on_submission SET DEFAULT TRUE');
    await client.query('UPDATE reviewers SET notify_on_submission = TRUE WHERE notify_on_submission IS NULL');
    await client.query('ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT \'{}\'');
    // Employee self-service identities share the secure session machinery,
    // but receive explicit grants rather than legacy finance-role defaults.
    await client.query(`ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'staff'
      CHECK (account_type IN ('staff','employee'))`);
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reviewers_employee_role_check') THEN
        ALTER TABLE reviewers ADD CONSTRAINT reviewers_employee_role_check
          CHECK (account_type <> 'employee' OR role = 'user');
      END IF;
    END $$`);
    // Email is optional only for explicitly provisioned Payroll-alias employee identities.
    await client.query('ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS login_alias TEXT');
    await client.query("ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS onboarding_state TEXT NOT NULL DEFAULT 'ready' CHECK (onboarding_state IN ('ready','pending','offboarded'))");
    await client.query('ALTER TABLE reviewers ALTER COLUMN email DROP NOT NULL');
    // Every write path lowercases the email, but the plain UNIQUE constraint is case-sensitive.
    // Add the case-insensitive guard only when no legacy rows collide, so a bad row cannot stop boot.
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM reviewers WHERE email IS NOT NULL GROUP BY lower(email) HAVING count(*) > 1) THEN
          CREATE UNIQUE INDEX IF NOT EXISTS idx_reviewers_email_lower ON reviewers (lower(email));
        ELSE
          RAISE NOTICE 'reviewers has emails that differ only by case; idx_reviewers_email_lower not created';
        END IF;
      END $$`);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_reviewers_login_alias ON reviewers(login_alias) WHERE login_alias IS NOT NULL');
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reviewers_login_identity_check') THEN
        ALTER TABLE reviewers ADD CONSTRAINT reviewers_login_identity_check CHECK
          ((email IS NOT NULL OR (account_type='employee' AND login_alias IS NOT NULL))
           AND (login_alias IS NULL OR (account_type='employee' AND length(login_alias) BETWEEN 1 AND 100)));
      END IF;
    END $$`);
    await client.query('ALTER TABLE reviewers DROP CONSTRAINT IF EXISTS reviewers_role_check');
    await client.query(`
      ALTER TABLE reviewers
      ADD CONSTRAINT reviewers_role_check CHECK (role IN ('user','banking','reviewer','admin','payroll','public_health'))
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS reviewer_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reviewer_id UUID NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
        token_id TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_reviewer_sessions_account ON reviewer_sessions(reviewer_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_reviewer_sessions_expiry ON reviewer_sessions(expires_at)');

    // Capability grants. Replaces authorizing on the single `reviewers.role`
    // column, which could not express a user who holds several roles at once.
    await client.query(`
      CREATE TABLE IF NOT EXISTS reviewer_capabilities (
        reviewer_id UUID NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
        capability TEXT NOT NULL,
        granted_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (reviewer_id, capability)
      );
    `);
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_reviewer_capabilities_capability ON reviewer_capabilities(capability)'
    );

    // External sign-in identities (Google today). Keyed by the provider's
    // immutable subject claim rather than email, because emails get reassigned.
    await client.query(`
      CREATE TABLE IF NOT EXISTS reviewer_identities (
        reviewer_id UUID NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        provider_subject TEXT NOT NULL,
        email TEXT NOT NULL,
        linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_login_at TIMESTAMPTZ,
        PRIMARY KEY (provider, provider_subject)
      );
    `);
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_reviewer_identities_reviewer ON reviewer_identities(reviewer_id)'
    );

    await client.query(`
      CREATE TABLE IF NOT EXISTS reviewer_settings (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE,
        passphrase_hash TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS testing_mode BOOLEAN NOT NULL DEFAULT FALSE
    `);
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS capabilities_backfilled_at TIMESTAMPTZ
    `);
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS role_floor_materialised_at TIMESTAMPTZ
    `);
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS hidden_permissions_retired_at TIMESTAMPTZ
    `);
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS testing_mode_set_at TIMESTAMPTZ
    `);
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS testing_mode_set_by UUID REFERENCES reviewers(id) ON DELETE SET NULL
    `);
    await client.query(`
      UPDATE reviewer_settings
         SET testing_mode = COALESCE(testing_mode, FALSE)
    `);
    // First date the fortnightly leave accrual should run. Once set, the
    // scheduler runs accrual on this date and every 14 days after it.
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS accrual_anchor_date DATE
    `);
    // Unused. The leave planning table once listed only staff above a
    // furlough threshold kept here; it now ranks everyone by the leave they
    // hold and has no threshold, so nothing reads this. Kept rather than
    // dropped because removing a column is irreversible and this one costs
    // nothing — delete it if thresholds are definitively not coming back.
    await client.query(`
      ALTER TABLE reviewer_settings
        ADD COLUMN IF NOT EXISTS furlough_review_days NUMERIC(6,2) NOT NULL DEFAULT 0
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS batch_reviews (
        id SERIAL PRIMARY KEY,
        batch_id UUID NOT NULL,
        reviewer TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
        comments TEXT,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE batch_reviews ADD COLUMN IF NOT EXISTS actor_id UUID REFERENCES reviewers(id)');
    await client.query('ALTER TABLE batch_reviews ADD COLUMN IF NOT EXISTS stage TEXT');
    await client.query('ALTER TABLE batch_reviews DROP CONSTRAINT IF EXISTS batch_reviews_status_check');
    await client.query(`
      ALTER TABLE batch_reviews
      ADD CONSTRAINT batch_reviews_status_check CHECK (status IN ('submitted','pending','approved','rejected'))
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS batch_archives (
        id SERIAL PRIMARY KEY,
        batch_id UUID NOT NULL,
        file_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        checksum TEXT,
        duplicate_report_path TEXT,
        transactions JSONB,
        workflow_type TEXT NOT NULL DEFAULT 'aba',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query("ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS workflow_type TEXT NOT NULL DEFAULT 'aba'");
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS code TEXT UNIQUE');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS department_code TEXT');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS file_data BYTEA');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS duplicate_report_data BYTEA');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS pd_number TEXT');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS submitted_email TEXT');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS submitted_by UUID REFERENCES reviewers(id)');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS stage TEXT');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS stage_updated_at TIMESTAMPTZ');
    await client.query("UPDATE batch_archives SET stage = COALESCE(stage, 'submitted')");
    await client.query("ALTER TABLE batch_archives ALTER COLUMN stage SET DEFAULT 'submitted'");
    await client.query('ALTER TABLE batch_archives ALTER COLUMN stage SET NOT NULL');
    await client.query('ALTER TABLE batch_archives DROP CONSTRAINT IF EXISTS batch_archives_stage_check');
    await client.query(`
      ALTER TABLE batch_archives
      ADD CONSTRAINT batch_archives_stage_check CHECK (stage IN ('submitted','approved','rejected'))
    `);
    await client.query('UPDATE batch_archives SET stage_updated_at = COALESCE(stage_updated_at, created_at)');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS root_batch_id UUID');
    await client.query("UPDATE batch_archives SET root_batch_id = COALESCE(root_batch_id, batch_id)");
    await client.query('ALTER TABLE batch_archives ALTER COLUMN root_batch_id SET NOT NULL');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS is_draft BOOLEAN NOT NULL DEFAULT FALSE');
    await client.query('ALTER TABLE batch_archives ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ');
    await client.query('CREATE INDEX IF NOT EXISTS idx_batch_archives_root_batch_id ON batch_archives(root_batch_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_batch_archives_submitted_by ON batch_archives(submitted_by)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_batch_archives_stage_updated_at ON batch_archives(stage, stage_updated_at DESC)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS batch_archives_history (
        id SERIAL PRIMARY KEY,
        batch_id UUID NOT NULL,
        file_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        checksum TEXT,
        duplicate_report_path TEXT,
        transactions JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        code TEXT UNIQUE,
        department_code TEXT,
        file_data BYTEA,
        duplicate_report_data BYTEA,
        pd_number TEXT,
        submitted_email TEXT,
        submitted_by UUID REFERENCES reviewers(id),
        stage TEXT NOT NULL DEFAULT 'submitted'
          CHECK (stage IN ('submitted','approved','rejected')),
        stage_updated_at TIMESTAMPTZ,
        root_batch_id UUID NOT NULL,
        is_draft BOOLEAN NOT NULL DEFAULT FALSE,
        deleted_at TIMESTAMPTZ,
        workflow_type TEXT NOT NULL DEFAULT 'aba',
        archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query("ALTER TABLE batch_archives_history ADD COLUMN IF NOT EXISTS workflow_type TEXT NOT NULL DEFAULT 'aba'");
    await client.query('CREATE INDEX IF NOT EXISTS idx_batch_archives_history_root_batch_id ON batch_archives_history(root_batch_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_batch_archives_history_stage_updated_at ON batch_archives_history(stage, stage_updated_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_batch_archives_history_created_at ON batch_archives_history(created_at DESC)');
    await client.query(`
      CREATE OR REPLACE VIEW combined_batch_archives AS
      SELECT
        id,
        batch_id,
        file_name,
        file_path,
        checksum,
        duplicate_report_path,
        transactions,
        created_at,
        code,
        department_code,
        file_data,
        duplicate_report_data,
        pd_number,
        submitted_email,
        submitted_by,
        stage,
        stage_updated_at,
        root_batch_id,
        is_draft,
        deleted_at,
        NULL::TIMESTAMPTZ AS archived_at,
        FALSE AS from_history,
        workflow_type
      FROM batch_archives
      UNION ALL
      SELECT
        id,
        batch_id,
        file_name,
        file_path,
        checksum,
        duplicate_report_path,
        transactions,
        created_at,
        code,
        department_code,
        file_data,
        duplicate_report_data,
        pd_number,
        submitted_email,
        submitted_by,
        stage,
        stage_updated_at,
        root_batch_id,
        is_draft,
        deleted_at,
        archived_at,
        TRUE AS from_history,
        workflow_type
      FROM batch_archives_history;
    `);

    // Signup requests table for pending user registrations
    await client.query(`
      CREATE TABLE IF NOT EXISTS signup_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        department_code TEXT,
        requested_role TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ,
        reviewer_id UUID REFERENCES reviewers(id),
        review_comment TEXT
      );
    `);
    await client.query("ALTER TABLE signup_requests ADD COLUMN IF NOT EXISTS requested_role TEXT NOT NULL DEFAULT 'user'");
    // Which apps the person asked for. Supersedes requested_role as the thing
    // being requested; the role is what the approving admin assigns.
    await client.query("ALTER TABLE signup_requests ADD COLUMN IF NOT EXISTS requested_apps TEXT[] NOT NULL DEFAULT '{}'");
    // A request reaches the administrators only once the person proves the
    // address is theirs by opening the link emailed to it. Only a hash of the
    // link's token is stored. Requests made before this check existed are
    // treated as confirmed, once, when the column is added, so nothing already
    // waiting for an administrator disappears from the list.
    const { rowCount: hasVerifiedColumn } = await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'signup_requests' AND column_name = 'email_verified_at'`
    );
    await client.query(`ALTER TABLE signup_requests
      ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS verification_token_hash TEXT,
      ADD COLUMN IF NOT EXISTS verification_expires_at TIMESTAMPTZ`);
    if (!hasVerifiedColumn) {
      await client.query('UPDATE signup_requests SET email_verified_at = COALESCE(created_at, NOW()) WHERE email_verified_at IS NULL');
    }
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_signup_requests_verification_token
      ON signup_requests (verification_token_hash) WHERE verification_token_hash IS NOT NULL`);

    // Password reset tokens for self-service password reset
    await client.query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        reviewer_id UUID PRIMARY KEY REFERENCES reviewers(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // SFTP sync requests for triggering manual sync operations
    await client.query(`
      CREATE TABLE IF NOT EXISTS sftp_sync_requests (
        id SERIAL PRIMARY KEY,
        requested_at TIMESTAMPTZ DEFAULT NOW(),
        requested_by UUID REFERENCES reviewers(id),
        requester_email TEXT,
        requester_name TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','failed')),
        completed_at TIMESTAMPTZ,
        error_message TEXT,
        files_synced INTEGER,
        notes TEXT
      );
    `);
    await client.query('ALTER TABLE sftp_sync_requests ADD COLUMN IF NOT EXISTS requester_name TEXT');
    await client.query('CREATE INDEX IF NOT EXISTS idx_sftp_sync_requests_status ON sftp_sync_requests(status, requested_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_sftp_sync_requests_completed_at ON sftp_sync_requests(completed_at DESC)');

    // SMTP settings for runtime email configuration
    await client.query(`
      CREATE TABLE IF NOT EXISTS smtp_settings (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
        smtp_host TEXT NOT NULL,
        smtp_port INTEGER NOT NULL DEFAULT 587,
        smtp_secure BOOLEAN NOT NULL DEFAULT FALSE,
        smtp_user TEXT,
        smtp_pass_encrypted TEXT,
        from_email TEXT NOT NULL,
        reply_to_email TEXT,
        support_email TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        updated_by UUID REFERENCES reviewers(id)
      );
    `);
    await client.query('ALTER TABLE smtp_settings ADD COLUMN IF NOT EXISTS support_email TEXT');

    await client.query(`
      CREATE TABLE IF NOT EXISTS department_profiles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        department_code TEXT NOT NULL,
        division_code TEXT NOT NULL DEFAULT '00',
        name TEXT,
        allowed_bank_presets TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (department_code, division_code)
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_department_profiles_code ON department_profiles(department_code, division_code)');

    // Seed department profiles from existing reviewers so every known department has a profile.
    // Default division is '00' and default allowed preset is CBA-RON; admins can edit later.
    await client.query(`
      INSERT INTO department_profiles (department_code, division_code, name, allowed_bank_presets)
      SELECT DISTINCT r.department_code, '00', 'Department ' || r.department_code, ARRAY['CBA-RON']::TEXT[]
        FROM reviewers r
       WHERE r.department_code IS NOT NULL
         AND r.department_code <> ''
         AND NOT EXISTS (
           SELECT 1 FROM department_profiles dp
            WHERE dp.department_code = r.department_code
              AND dp.division_code = '00'
         )
      ON CONFLICT (department_code, division_code) DO NOTHING
    `);

    // FOREX Telegraphic Transfer module
    await client.query(`
      CREATE TABLE IF NOT EXISTS forex_tt_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id TEXT NOT NULL UNIQUE,
        root_request_id UUID NOT NULL DEFAULT gen_random_uuid(),
        submitted_by UUID REFERENCES reviewers(id),
        department_code TEXT,
        division_code TEXT NOT NULL DEFAULT '00',
        status TEXT NOT NULL DEFAULT 'draft'
          CHECK (status IN ('draft','submitted','claimed','processing','needs_changes','approved','cancelled')),
        version INTEGER NOT NULL DEFAULT 1,
        form_data JSONB NOT NULL DEFAULT '{}'::jsonb,
        bank_confirmation TEXT,
        claimed_by UUID REFERENCES reviewers(id),
        claimed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      );
    `);
    // Existing installations may predate the bank confirmation field.
    await client.query('ALTER TABLE forex_tt_requests ADD COLUMN IF NOT EXISTS bank_confirmation TEXT');
    await client.query('CREATE INDEX IF NOT EXISTS idx_forex_tt_requests_root ON forex_tt_requests(root_request_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_forex_tt_requests_submitted_by ON forex_tt_requests(submitted_by)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_forex_tt_requests_status ON forex_tt_requests(status, updated_at DESC)');
    // Ensure existing tables get the default and any orphaned rows are backfilled.
    await client.query('ALTER TABLE forex_tt_requests ALTER COLUMN root_request_id SET DEFAULT gen_random_uuid()');
    await client.query('UPDATE forex_tt_requests SET root_request_id = id WHERE root_request_id IS NULL');

    await client.query(`
      CREATE TABLE IF NOT EXISTS forex_tt_reviews (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id UUID NOT NULL REFERENCES forex_tt_requests(id) ON DELETE CASCADE,
        reviewer TEXT NOT NULL,
        actor_id UUID REFERENCES reviewers(id),
        status TEXT NOT NULL,
        comments TEXT,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_forex_tt_reviews_request_id ON forex_tt_reviews(request_id)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS forex_tt_attachments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id UUID NOT NULL REFERENCES forex_tt_requests(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_data BYTEA NOT NULL,
        checksum TEXT NOT NULL,
        superseded_at TIMESTAMPTZ,
        uploaded_by UUID REFERENCES reviewers(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_forex_tt_attachments_request_id ON forex_tt_attachments(request_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_forex_tt_attachments_category ON forex_tt_attachments(request_id, category) WHERE superseded_at IS NULL');

    // Public Health Allowance module
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_tiers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE CHECK (code IN ('LV0','LV1','LV2','LV3')),
        label TEXT NOT NULL,
        monthly_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        description TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE public_health_tiers DROP CONSTRAINT IF EXISTS public_health_tiers_code_check');
    await client.query(`
      ALTER TABLE public_health_tiers
        ADD CONSTRAINT public_health_tiers_code_check CHECK (code IN ('LV0','LV1','LV2','LV3'))
    `);
    await client.query(`
      INSERT INTO public_health_tiers (code, label, monthly_amount, sort_order, description)
      VALUES
        ('LV0', 'Level 0', 0, 0, 'Demoted from LV1, no payment'),
        ('LV1', 'Level 1', 0, 1, 'Base allowance'),
        ('LV2', 'Level 2', 0, 2, 'First milestone increment'),
        ('LV3', 'Level 3', 0, 3, 'Second milestone increment and ongoing monitoring')
      ON CONFLICT (code) DO NOTHING
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_participants (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        full_name TEXT NOT NULL,
        bank_bsb VARCHAR(7),
        bank_account_enc TEXT,
        bank_account_name TEXT,
        village TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
        external_ref TEXT,
        created_by UUID REFERENCES reviewers(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE public_health_participants ADD COLUMN IF NOT EXISTS village TEXT');
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_ph_participants_ext_ref ON public_health_participants(external_ref) WHERE external_ref IS NOT NULL');
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_participants_status ON public_health_participants(status)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_participant_levels (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        participant_id UUID NOT NULL REFERENCES public_health_participants(id) ON DELETE CASCADE,
        level TEXT NOT NULL CHECK (level IN ('LV0','LV1','LV2','LV3')),
        effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        effective_to TIMESTAMPTZ,
        reason TEXT,
        notes TEXT,
        created_by UUID REFERENCES reviewers(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE public_health_participant_levels DROP CONSTRAINT IF EXISTS public_health_participant_levels_level_check');
    await client.query(`
      ALTER TABLE public_health_participant_levels
        ADD CONSTRAINT public_health_participant_levels_level_check CHECK (level IN ('LV0','LV1','LV2','LV3'))
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_levels_participant ON public_health_participant_levels(participant_id, effective_from DESC)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_pay_periods (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        paid_date DATE NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved')),
        aba_batch_id UUID,
        created_by UUID REFERENCES reviewers(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('ALTER TABLE public_health_pay_periods ADD COLUMN IF NOT EXISTS paid_date DATE');
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_periods_status ON public_health_pay_periods(status, created_at DESC)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_period_entries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        period_id UUID NOT NULL REFERENCES public_health_pay_periods(id) ON DELETE CASCADE,
        participant_id UUID NOT NULL REFERENCES public_health_participants(id) ON DELETE CASCADE,
        level TEXT NOT NULL CHECK (level IN ('LV0','LV1','LV2','LV3')),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        amount NUMERIC(18,2) NOT NULL DEFAULT 0,
        is_manual_override BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (period_id, participant_id)
      );
    `);
    await client.query('ALTER TABLE public_health_period_entries DROP CONSTRAINT IF EXISTS public_health_period_entries_level_check');
    await client.query(`
      ALTER TABLE public_health_period_entries
        ADD CONSTRAINT public_health_period_entries_level_check CHECK (level IN ('LV0','LV1','LV2','LV3'))
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_entries_period ON public_health_period_entries(period_id)');

    // Fit for Duty participant details. Health measurements are taken in a
    // separate system under privacy law, so nothing about a person's health is
    // kept here: the programme records who came to what.
    await client.query(`
      ALTER TABLE public_health_participants
        ADD COLUMN IF NOT EXISTS date_of_birth DATE,
        ADD COLUMN IF NOT EXISTS sex TEXT,
        ADD COLUMN IF NOT EXISTS phone TEXT,
        ADD COLUMN IF NOT EXISTS workplace TEXT,
        ADD COLUMN IF NOT EXISTS emergency_contact TEXT,
        ADD COLUMN IF NOT EXISTS emergency_contact_name TEXT,
        ADD COLUMN IF NOT EXISTS emergency_contact_phone TEXT,
        ADD COLUMN IF NOT EXISTS email TEXT,
        ADD COLUMN IF NOT EXISTS job_title TEXT,
        ADD COLUMN IF NOT EXISTS enrolled_on DATE,
        ADD COLUMN IF NOT EXISTS consent_on DATE,
        ADD COLUMN IF NOT EXISTS card_code TEXT,
        ADD COLUMN IF NOT EXISTS card_issued_on DATE
    `);
    await client.query('ALTER TABLE public_health_participants DROP CONSTRAINT IF EXISTS public_health_participants_sex_check');
    await client.query(`
      ALTER TABLE public_health_participants
        ADD CONSTRAINT public_health_participants_sex_check CHECK (sex IS NULL OR sex IN ('female','male'))
    `);
    // Everyone already on the programme enrolled on the day they were added.
    await client.query(`UPDATE public_health_participants SET enrolled_on = (created_at AT TIME ZONE 'Pacific/Nauru')::date WHERE enrolled_on IS NULL`);
    await client.query(`ALTER TABLE public_health_participants ALTER COLUMN enrolled_on SET DEFAULT ((NOW() AT TIME ZONE 'Pacific/Nauru')::date)`);
    // Every participant carries a card whose QR code is scanned at sessions.
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_ph_participants_card ON public_health_participants(card_code) WHERE card_code IS NOT NULL');
    const { rows: uncarded } = await client.query('SELECT id FROM public_health_participants WHERE card_code IS NULL');
    for (const { id } of uncarded) {
      await client.query(
        `UPDATE public_health_participants SET card_code = $1, card_issued_on = (NOW() AT TIME ZONE 'Pacific/Nauru')::date WHERE id = $2`,
        [newCardCode(), id]
      );
    }

    // Participant IDs (FFD-0001), numbered in the order people joined; a new
    // participant takes the next number.
    await client.query('CREATE SEQUENCE IF NOT EXISTS public_health_participant_no_seq');
    await client.query('ALTER TABLE public_health_participants ADD COLUMN IF NOT EXISTS participant_no INTEGER');
    const { rows: unnumbered } = await client.query(
      'SELECT id FROM public_health_participants WHERE participant_no IS NULL ORDER BY enrolled_on, created_at, id');
    for (const { id } of unnumbered) {
      await client.query("UPDATE public_health_participants SET participant_no = nextval('public_health_participant_no_seq') WHERE id = $1", [id]);
    }
    await client.query(`
      ALTER TABLE public_health_participants
        ALTER COLUMN participant_no SET DEFAULT nextval('public_health_participant_no_seq'),
        ALTER COLUMN participant_no SET NOT NULL
    `);
    await client.query('ALTER SEQUENCE public_health_participant_no_seq OWNED BY public_health_participants.participant_no');
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_ph_participants_no ON public_health_participants(participant_no)');
    // The department a participant works in, from Administration > Department Heads.
    await client.query(`
      ALTER TABLE public_health_participants
        ADD COLUMN IF NOT EXISTS department_profile_id UUID REFERENCES department_profiles(id) ON DELETE SET NULL
    `);

    // The health records of 26 November 2026 are withdrawn: measurements are
    // taken in a separate system under privacy law, so what was entered here
    // is deleted, not hidden. The audit log's copies go in purgeHealthAudit.
    await client.query('DROP TABLE IF EXISTS public_health_goals, public_health_assessment_values, public_health_assessments, public_health_kpis');
    await client.query('ALTER TABLE public_health_participants DROP COLUMN IF EXISTS health_notes');

    // The participant portal. Participants sign in with their participant ID
    // and a password of their own, apart from staff accounts: an officer
    // issues a temporary password, the participant replaces it at first
    // sign-in. Kept in its own table so no participant query can carry a
    // password hash. (The employee-account link of 27 November 2026 is gone:
    // employee accounts exist only for Treasury's Leave app.)
    await client.query('ALTER TABLE public_health_participants DROP COLUMN IF EXISTS employee_id');
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_portal_logins (
        participant_id UUID PRIMARY KEY REFERENCES public_health_participants(id) ON DELETE CASCADE,
        password_hash TEXT NOT NULL,
        must_change BOOLEAN NOT NULL DEFAULT TRUE,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TIMESTAMPTZ,
        issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        issued_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        password_changed_at TIMESTAMPTZ,
        last_login_at TIMESTAMPTZ
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_portal_sessions (
        token_hash TEXT PRIMARY KEY,
        participant_id UUID NOT NULL REFERENCES public_health_participants(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_portal_sessions_participant ON public_health_portal_sessions(participant_id)');
    await client.query('DELETE FROM public_health_portal_sessions WHERE expires_at < NOW()');

    // Programmes (a walking group, a cooking class), the sessions each one
    // holds, and who came. A session is worth the programme's points as they
    // stood on the day, so changing a programme never rewrites the past.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_programmes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        schedule TEXT,
        location TEXT,
        points SMALLINT NOT NULL DEFAULT 1 CHECK (points BETWEEN 1 AND 10),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_ph_programmes_name ON public_health_programmes(lower(name))');
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        programme_id UUID NOT NULL REFERENCES public_health_programmes(id),
        held_on DATE NOT NULL,
        points SMALLINT NOT NULL CHECK (points BETWEEN 1 AND 10),
        created_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (programme_id, held_on)
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_sessions_held_on ON public_health_sessions(held_on)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_attendance (
        session_id UUID NOT NULL REFERENCES public_health_sessions(id) ON DELETE CASCADE,
        participant_id UUID NOT NULL REFERENCES public_health_participants(id) ON DELETE CASCADE,
        method TEXT NOT NULL CHECK (method IN ('scan','name')),
        recorded_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (session_id, participant_id)
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_attendance_participant ON public_health_attendance(participant_id)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_registration_targets (
        period_start DATE NOT NULL,
        period_end DATE NOT NULL CHECK (period_end >= period_start),
        department_code TEXT NOT NULL CHECK (department_code ~ '^[0-9]{2}$'),
        target INTEGER NOT NULL CHECK (target >= 0),
        PRIMARY KEY (period_start, period_end, department_code)
      );
    `);

    // Programme-wide Fit for Duty settings, one row. The department code files
    // every pay run's ABA under the programme, whoever generates it. The phase
    // length and attendance share decide when someone is ready to move up.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_settings (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        department_code TEXT CHECK (department_code IS NULL OR department_code ~ '^[0-9]{2}$'),
        updated_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query(`
      ALTER TABLE public_health_settings
        ADD COLUMN IF NOT EXISTS phase_weeks SMALLINT NOT NULL DEFAULT 12 CHECK (phase_weeks BETWEEN 1 AND 104),
        ADD COLUMN IF NOT EXISTS attendance_percent SMALLINT NOT NULL DEFAULT 100 CHECK (attendance_percent BETWEEN 1 AND 100),
        ADD COLUMN IF NOT EXISTS funding_account_reference TEXT
          CHECK (funding_account_reference ~ '^[ -~]{1,18}$' AND btrim(funding_account_reference) <> '')
    `);
    // How many people the programme expects: the dashboard counts registrations against it.
    await client.query(`
      ALTER TABLE public_health_settings
        ADD COLUMN IF NOT EXISTS participant_target INTEGER NOT NULL DEFAULT 640 CHECK (participant_target BETWEEN 1 AND 100000)
    `);
    await client.query('INSERT INTO public_health_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING');

    // A pay run keeps the attendance it was decided on, and which rows the
    // officer set against the default. Rows unticked before attendance
    // existed were set against a default of "paid".
    await client.query(`
      ALTER TABLE public_health_period_entries
        ADD COLUMN IF NOT EXISTS sessions_held INTEGER,
        ADD COLUMN IF NOT EXISTS sessions_attended INTEGER
    `);
    await client.query(`
      UPDATE public_health_period_entries SET is_manual_override = TRUE
       WHERE sessions_held IS NULL AND NOT active AND level <> 'LV0' AND NOT is_manual_override
    `);

    // Who created a Fit for Duty record is history, not ownership: deleting
    // that person's login keeps the record and clears the link, as elsewhere.
    for (const [table, column] of [
      ['public_health_participants', 'created_by'],
      ['public_health_participant_levels', 'created_by'],
      ['public_health_pay_periods', 'created_by'],
    ]) {
      await client.query(`
        ALTER TABLE ${table}
          DROP CONSTRAINT IF EXISTS ${table}_${column}_fkey,
          ADD CONSTRAINT ${table}_${column}_fkey FOREIGN KEY (${column}) REFERENCES reviewers(id) ON DELETE SET NULL
      `);
    }

    // The health screening checklist. Officers keep the list of items; staff
    // with the verify tick record each participant's item as completed (on a
    // date) or not applicable. No row is pending. Only the status, the date
    // and who verified it are kept: results stay in the clinical system. An
    // item taken off the list is retired, so the checks made against it stay.
    // Possible duplicate participants an officer has checked and found to be
    // different people. The key names the reason and the members, so a new
    // match brings the group back.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_duplicate_dismissals (
        group_key TEXT PRIMARY KEY,
        dismissed_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_screening_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 80),
        retired_at TIMESTAMPTZ,
        created_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ph_screening_items_name
        ON public_health_screening_items (lower(name)) WHERE retired_at IS NULL
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_screening_checks (
        participant_id UUID NOT NULL REFERENCES public_health_participants(id) ON DELETE CASCADE,
        item_id UUID NOT NULL REFERENCES public_health_screening_items(id),
        status TEXT NOT NULL CHECK (status IN ('completed', 'not_applicable')),
        completed_on DATE,
        verified_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (participant_id, item_id),
        CHECK ((status = 'completed') = (completed_on IS NOT NULL))
      );
    `);

    // Approved absences and medical exemptions: sessions a participant
    // misses on these days count neither for nor against them. The officer
    // who records one approves it.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_absences (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        participant_id UUID NOT NULL REFERENCES public_health_participants(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('absence', 'medical')),
        starts_on DATE NOT NULL,
        ends_on DATE NOT NULL CHECK (ends_on >= starts_on),
        reason TEXT NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 200),
        approved_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_absences_participant ON public_health_absences(participant_id, starts_on)');

    // Check-out, where a programme uses it. Each session keeps the setting it
    // was opened with, as it keeps its points.
    await client.query('ALTER TABLE public_health_programmes ADD COLUMN IF NOT EXISTS checkout BOOLEAN NOT NULL DEFAULT FALSE');
    await client.query('ALTER TABLE public_health_sessions ADD COLUMN IF NOT EXISTS checkout BOOLEAN NOT NULL DEFAULT FALSE');
    await client.query(`
      ALTER TABLE public_health_attendance
        ADD COLUMN IF NOT EXISTS checked_out_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS checked_out_by UUID REFERENCES reviewers(id) ON DELETE SET NULL
    `);

    // Each level has its own phase length and attendance share, starting
    // from the single programme-wide rule they replace.
    await client.query(`
      ALTER TABLE public_health_tiers
        ADD COLUMN IF NOT EXISTS phase_weeks SMALLINT CHECK (phase_weeks BETWEEN 1 AND 104),
        ADD COLUMN IF NOT EXISTS attendance_percent SMALLINT CHECK (attendance_percent BETWEEN 1 AND 100)
    `);
    await client.query(`
      UPDATE public_health_tiers
         SET phase_weeks = COALESCE(phase_weeks, (SELECT phase_weeks FROM public_health_settings WHERE id), 12),
             attendance_percent = COALESCE(attendance_percent, (SELECT attendance_percent FROM public_health_settings WHERE id), 100)
       WHERE phase_weeks IS NULL OR attendance_percent IS NULL
    `);
    await client.query(`
      ALTER TABLE public_health_tiers
        ALTER COLUMN phase_weeks SET DEFAULT 12, ALTER COLUMN phase_weeks SET NOT NULL,
        ALTER COLUMN attendance_percent SET DEFAULT 100, ALTER COLUMN attendance_percent SET NOT NULL
    `);

    // A payment hold leaves a participant out of pay runs until released.
    await client.query(`
      ALTER TABLE public_health_participants
        ADD COLUMN IF NOT EXISTS payment_hold TEXT,
        ADD COLUMN IF NOT EXISTS payment_held_on DATE,
        ADD COLUMN IF NOT EXISTS payment_held_by UUID REFERENCES reviewers(id) ON DELETE SET NULL
    `);
    // A pay run row keeps the hold it was decided on, the repayment of
    // earlier returned payments it carries, and whether its own payment came
    // back from the bank and in which later run it was repaid.
    await client.query(`
      ALTER TABLE public_health_period_entries
        ADD COLUMN IF NOT EXISTS hold_reason TEXT,
        ADD COLUMN IF NOT EXISTS repayment NUMERIC(18,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS returned_on DATE,
        ADD COLUMN IF NOT EXISTS returned_reason TEXT,
        ADD COLUMN IF NOT EXISTS returned_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS repaid_in UUID REFERENCES public_health_pay_periods(id) ON DELETE SET NULL
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_ph_entries_participant ON public_health_period_entries(participant_id)');

    // The calendar. A programme has a category; a session can be planned
    // ahead with its time, venue, officer, instructor, capacity and
    // attendance target, and cancelled with a reason. Only attendance makes a
    // session count, so planned and cancelled sessions count against no one.
    await client.query('ALTER TABLE public_health_programmes ADD COLUMN IF NOT EXISTS category TEXT');
    await client.query(`
      ALTER TABLE public_health_sessions
        ADD COLUMN IF NOT EXISTS starts_at TIME,
        ADD COLUMN IF NOT EXISTS ends_at TIME,
        ADD COLUMN IF NOT EXISTS venue TEXT,
        ADD COLUMN IF NOT EXISTS officer TEXT,
        ADD COLUMN IF NOT EXISTS instructor TEXT,
        ADD COLUMN IF NOT EXISTS capacity INTEGER CHECK (capacity > 0),
        ADD COLUMN IF NOT EXISTS target INTEGER CHECK (target > 0),
        ADD COLUMN IF NOT EXISTS planned BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS cancelled_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS cancel_reason TEXT
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id BIGSERIAL PRIMARY KEY,
        actor_id UUID,
        actor_email TEXT,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT,
        before JSONB,
        after JSONB,
        metadata JSONB DEFAULT '{}'::jsonb,
        ip TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity_type, entity_id, created_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_id, created_at DESC)');
    // The trail outlives the accounts in it: actor_email names whoever acted,
    // and a foreign key would make deleting any audited account fail.
    await client.query('ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_id_fkey');
    // Append-only in the database itself, not just by convention: no UPDATE,
    // DELETE or TRUNCATE gets through, whatever the application asks for.
    // ponytail: a superuser can still drop these triggers; connecting the app
    // as its own non-superuser role is the upgrade if that threat matters.
    await client.query(`
      CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'audit_log is append-only';
      END
      $$
    `);
    await client.query(`
      CREATE OR REPLACE TRIGGER audit_log_no_change
        BEFORE UPDATE OR DELETE ON audit_log
        FOR EACH ROW EXECUTE FUNCTION audit_log_append_only()
    `);
    await client.query(`
      CREATE OR REPLACE TRIGGER audit_log_no_truncate
        BEFORE TRUNCATE ON audit_log
        FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only()
    `);
    await purgeHealthAudit(client);

    // Fit for Duty monitoring. A participant who leaves keeps the day and the
    // reason, for retention and withdrawal rates; those deactivated before
    // this take the day from the audit trail. Objectives are measured
    // against what the system counts (fitForDutyMonitoring.js).
    await client.query(`
      ALTER TABLE public_health_participants
        ADD COLUMN IF NOT EXISTS withdrawn_on DATE,
        ADD COLUMN IF NOT EXISTS withdrawal_reason TEXT
    `);
    await client.query(`
      UPDATE public_health_participants p
         SET withdrawn_on = (
           SELECT max((a.created_at AT TIME ZONE 'Pacific/Nauru')::date) FROM audit_log a
            WHERE a.entity_type = 'public_health_participant' AND a.entity_id = p.id::text
              AND (a.action = 'public_health.participant.deactivated'
                OR (a.action = 'public_health.participant.updated' AND a.after->>'status' = 'inactive')))
       WHERE p.status = 'inactive' AND p.withdrawn_on IS NULL
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public_health_objectives (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        objective TEXT NOT NULL,
        indicator TEXT NOT NULL CHECK (indicator IN ('participants', 'participation', 'attendance', 'retention', 'pass_rate', 'sessions')),
        target NUMERIC(10,2) NOT NULL CHECK (target >= 0),
        created_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS login_attempts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL,
        ip TEXT,
        successful BOOLEAN NOT NULL DEFAULT FALSE,
        attempted_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // ===== Leave & HR =====
    // Employment record, kept separate from the `reviewers` identity so the org
    // chart stays out of the auth table and so staff can hold leave records
    // without a portal login (reviewer_id nullable).
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employees (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reviewer_id UUID UNIQUE REFERENCES reviewers(id) ON DELETE SET NULL,
        display_name TEXT NOT NULL,
        email TEXT,
        manager_id UUID REFERENCES hr_employees(id) ON DELETE SET NULL,
        department_code TEXT,
        join_date DATE,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_employees_manager ON hr_employees(manager_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_employees_reviewer ON hr_employees(reviewer_id)');
    // Whether a staff member is entitled to accrue and take leave at all. On by
    // default; HR can switch it off for individuals who are not covered by the
    // leave rules (e.g. casual or contract staff).
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS leave_entitled BOOLEAN NOT NULL DEFAULT TRUE');
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS position_title TEXT');
    // The division within a department (e.g. department "Department of
    // Finance", division "Treasury") — the leave application form has a
    // separate field for it that department_code alone can't fill.
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS division_code TEXT');

    // Why someone is not eligible for annual leave. Study leave is a period away
    // overseas (the person keeps their position), so it carries its own dates.
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS ineligible_reason TEXT');
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS study_leave_start DATE');
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS study_leave_end DATE');
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS eligibility_note TEXT');
    await client.query('ALTER TABLE hr_employees DROP CONSTRAINT IF EXISTS hr_employees_ineligible_reason_check');
    await client.query("ALTER TABLE hr_employees ADD CONSTRAINT hr_employees_ineligible_reason_check CHECK (ineligible_reason IN ('temporary','intern','study_leave'))");

    // A scanned signature per staff member, stamped onto approved leave forms
    // (applicant and Section Head lines). Kept out of hr_employees so the
    // image bytes never ride along with ordinary staff queries.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employee_signatures (
        employee_id UUID PRIMARY KEY REFERENCES hr_employees(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('image/png','image/jpeg')),
        image_data BYTEA NOT NULL,
        sha256 TEXT NOT NULL,
        uploaded_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Departments and divisions a leave administrator manages; staff records
    // store the chosen names as text. Seeded once from what staff already use.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_departments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_departments_name ON hr_departments (lower(name))');
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_divisions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        department_id UUID NOT NULL REFERENCES hr_departments(id) ON DELETE RESTRICT,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_divisions_name ON hr_divisions (department_id, lower(name))');
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_divisions_id_department ON hr_divisions(id, department_id)');
    await initOrganisationHierarchySchema(client);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_access_scopes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reviewer_id UUID NOT NULL REFERENCES reviewers(id) ON DELETE RESTRICT,
        department_id UUID NOT NULL REFERENCES hr_departments(id) ON DELETE RESTRICT,
        division_id UUID,
        capabilities TEXT[] NOT NULL CHECK (cardinality(capabilities) BETWEEN 1 AND 5
          AND capabilities <@ ARRAY['hr_officer','hr_staff_manage','hr_leave_approve','hr_balance_manage','hr_report_read','hr_evidence_read']::text[]),
        effective_from DATE NOT NULL,
        effective_to DATE CHECK (effective_to >= effective_from),
        granted_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reason TEXT NOT NULL,
        revoked_at TIMESTAMPTZ,
        revoked_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        revoke_reason TEXT,
        FOREIGN KEY (division_id,department_id) REFERENCES hr_divisions(id,department_id) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_hr_access_scopes_account ON hr_access_scopes(reviewer_id,department_id,division_id) WHERE revoked_at IS NULL;
    `);
    await client.query("ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS leave_policy_regime TEXT NOT NULL DEFAULT 'legacy' CHECK (leave_policy_regime IN ('legacy','government'))");
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS department_id UUID REFERENCES hr_departments(id) ON DELETE RESTRICT');
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS division_id UUID');
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hr_employees_division_department_fk') THEN
        ALTER TABLE hr_employees ADD CONSTRAINT hr_employees_division_department_fk
          FOREIGN KEY (division_id, department_id) REFERENCES hr_divisions(id, department_id) ON DELETE RESTRICT;
        ALTER TABLE hr_employees ADD CONSTRAINT hr_employees_division_requires_department
          CHECK (division_id IS NULL OR department_id IS NOT NULL);
      END IF;
    END $$`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_employees_directory ON hr_employees(status, lower(display_name), id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_employees_department ON hr_employees(department_id, division_id)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employee_external_ids (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE RESTRICT,
        source TEXT NOT NULL CHECK (source = 'techone_payroll'),
        external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 100 AND external_id = btrim(external_id)),
        verified_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reason TEXT NOT NULL,
        UNIQUE (source, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_employee_external_ids_employee ON hr_employee_external_ids(employee_id);
      CREATE TABLE IF NOT EXISTS hr_onboarding_batches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        login_mode TEXT NOT NULL CHECK (login_mode IN ('email','payroll')),
        status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','applied')),
        prepared_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        applied_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        applied_at TIMESTAMPTZ,
        reason TEXT NOT NULL,
        apply_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS hr_onboarding_rows (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES hr_onboarding_batches(id) ON DELETE CASCADE,
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE RESTRICT,
        snapshot JSONB NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('create','blocked','retain','link','skip')),
        issue TEXT,
        reviewer_id UUID REFERENCES reviewers(id) ON DELETE RESTRICT,
        decision_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        decision_reason TEXT,
        UNIQUE(batch_id,employee_id)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_onboarding_rows_batch ON hr_onboarding_rows(batch_id,employee_id);
      CREATE TABLE IF NOT EXISTS hr_account_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reviewer_id UUID NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE RESTRICT,
        payroll_id TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('activation','recovery')),
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        issued_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        handover TEXT NOT NULL CHECK (handover IN ('verified_email','in_person')),
        reason TEXT NOT NULL,
        consumed_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_hr_account_tokens_account ON hr_account_tokens(reviewer_id);
      CREATE TABLE IF NOT EXISTS hr_work_patterns (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE,
        working_weekdays SMALLINT[] NOT NULL CHECK (cardinality(working_weekdays) BETWEEN 1 AND 7
          AND working_weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
        hours_per_day NUMERIC(5,2) CHECK (hours_per_day > 0 AND hours_per_day <= 24)
      );
      CREATE TABLE IF NOT EXISTS hr_employee_service_periods (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE RESTRICT,
        start_date DATE NOT NULL,
        end_date DATE CHECK (end_date >= start_date),
        employment_category TEXT NOT NULL CHECK (employment_category IN ('permanent','probationary','temporary','contract','casual','unknown')),
        is_teacher BOOLEAN NOT NULL DEFAULT FALSE,
        is_intern BOOLEAN NOT NULL DEFAULT FALSE,
        counts_for_service BOOLEAN,
        work_pattern_id UUID REFERENCES hr_work_patterns(id) ON DELETE RESTRICT,
        appointment_reference TEXT,
        recorded_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hr_service_periods_employee_dates ON hr_employee_service_periods(employee_id, start_date, end_date);
      CREATE TABLE IF NOT EXISTS hr_employee_account_links (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE RESTRICT,
        previous_reviewer_id UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        reviewer_id UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        verified_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        reason TEXT NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_hr_account_links_employee ON hr_employee_account_links(employee_id, recorded_at);
      CREATE TABLE IF NOT EXISTS hr_approval_assignments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        level TEXT NOT NULL CHECK (level IN ('division','department','chief_secretary')),
        department_id UUID REFERENCES hr_departments(id) ON DELETE RESTRICT,
        division_id UUID,
        approver_employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE RESTRICT,
        effective_from DATE NOT NULL,
        effective_to DATE CHECK (effective_to >= effective_from),
        recorded_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reason TEXT NOT NULL,
        FOREIGN KEY (division_id, department_id) REFERENCES hr_divisions(id, department_id) ON DELETE RESTRICT,
        CHECK ((level = 'division' AND department_id IS NOT NULL AND division_id IS NOT NULL)
          OR (level = 'department' AND department_id IS NOT NULL AND division_id IS NULL)
          OR (level = 'chief_secretary' AND department_id IS NULL AND division_id IS NULL))
      );
      CREATE INDEX IF NOT EXISTS idx_hr_approval_assignments_scope ON hr_approval_assignments(level, department_id, division_id, effective_from, effective_to);
      CREATE TABLE IF NOT EXISTS hr_employee_import_batches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source TEXT NOT NULL DEFAULT 'techone_payroll' CHECK (source = 'techone_payroll'),
        contract_version INTEGER NOT NULL DEFAULT 1,
        source_hash TEXT NOT NULL,
        file_name TEXT NOT NULL,
        export_date DATE NOT NULL,
        status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','applied')),
        revision INTEGER NOT NULL DEFAULT 1,
        row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 3000),
        created_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        applied_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        applied_at TIMESTAMPTZ,
        review_note TEXT,
        result JSONB,
        UNIQUE (source, contract_version, source_hash, export_date)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_employee_import_batches_created ON hr_employee_import_batches(created_at, id);
      CREATE TABLE IF NOT EXISTS hr_employee_import_rows (
        batch_id UUID NOT NULL REFERENCES hr_employee_import_batches(id) ON DELETE CASCADE,
        row_number INTEGER NOT NULL,
        input JSONB NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('create','update','review','skip')),
        target_employee_id UUID,
        snapshot_hash TEXT,
        errors JSONB NOT NULL DEFAULT '[]',
        warnings JSONB NOT NULL DEFAULT '[]',
        review_reason TEXT,
        applied_outcome TEXT CHECK (applied_outcome IN ('created','updated','unchanged','skipped')),
        reviewed_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        reviewed_at TIMESTAMPTZ,
        PRIMARY KEY (batch_id, row_number)
      );
    `);
    await client.query('ALTER TABLE hr_employee_import_rows ADD COLUMN IF NOT EXISTS applied_outcome TEXT');
    await client.query(`
      INSERT INTO hr_departments (name)
      SELECT DISTINCT ON (lower(btrim(department_code))) btrim(department_code)
        FROM hr_employees
       WHERE btrim(COALESCE(department_code, '')) <> ''
         AND NOT EXISTS (SELECT 1 FROM hr_departments)
       ORDER BY lower(btrim(department_code)), btrim(department_code)
    `);
    await client.query(`
      INSERT INTO hr_divisions (department_id, name)
      SELECT DISTINCT ON (d.id, lower(btrim(e.division_code))) d.id, btrim(e.division_code)
        FROM hr_employees e
        JOIN hr_departments d ON lower(d.name) = lower(btrim(e.department_code))
       WHERE btrim(COALESCE(e.division_code, '')) <> ''
         AND NOT EXISTS (SELECT 1 FROM hr_divisions)
       ORDER BY d.id, lower(btrim(e.division_code)), btrim(e.division_code)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_types (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        default_days NUMERIC(6,2) NOT NULL DEFAULT 0,
        is_accruable BOOLEAN NOT NULL DEFAULT FALSE,
        requires_note BOOLEAN NOT NULL DEFAULT FALSE,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Accrual and reset rules, configurable per leave type. Accruable types
    // earn `accrual_days_per_fortnight` on each fortnightly pay run instead of
    // being granted `default_days` upfront; `reset_period` decides whether an
    // unused balance is forfeited at the end of the financial year, on the
    // employee's service anniversary, or never.
    await client.query('ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS accrual_days_per_fortnight NUMERIC(6,2) NOT NULL DEFAULT 0');
    await client.query("ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS reset_period TEXT NOT NULL DEFAULT 'none'");
    // Accrual stops once a balance reaches max_balance (blank = no limit). Annual
    // starts at 60, set once when the column is first created.
    const { rows: hadMaxBalance } = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'hr_leave_types' AND column_name = 'max_balance'"
    );
    await client.query('ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS max_balance NUMERIC(6,2)');
    if (!hadMaxBalance.length) {
      await client.query("UPDATE hr_leave_types SET max_balance = 60 WHERE name = 'Annual'");
    }
    await client.query('ALTER TABLE hr_leave_types DROP CONSTRAINT IF EXISTS hr_leave_types_reset_period_check');
    await client.query("ALTER TABLE hr_leave_types ADD CONSTRAINT hr_leave_types_reset_period_check CHECK (reset_period IN ('none','financial_year','anniversary'))");

    // Supporting documents. Some leave is only granted on the strength of a
    // paper the applicant holds — a partner organisation's invitation for
    // official travel, a doctor's certificate for certified sick leave — and
    // the paper leave form already says to attach it. `attachment_label` names
    // what to attach, so the form can ask for the right document by name
    // rather than "a file".
    const { rows: hadRequiresAttachment } = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'hr_leave_types' AND column_name = 'requires_attachment'"
    );
    await client.query('ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS requires_attachment BOOLEAN NOT NULL DEFAULT FALSE');
    await client.query('ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS attachment_label TEXT');

    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_balances (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        leave_type_id UUID NOT NULL REFERENCES hr_leave_types(id) ON DELETE CASCADE,
        balance NUMERIC(6,2) NOT NULL DEFAULT 0,
        pending NUMERIC(6,2) NOT NULL DEFAULT 0,
        year INT NOT NULL,
        UNIQUE (employee_id, leave_type_id, year)
      );
    `);
    await client.query('ALTER TABLE hr_leave_balances ADD COLUMN IF NOT EXISTS last_reset_at TIMESTAMPTZ');

    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_applications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        leave_type_id UUID NOT NULL REFERENCES hr_leave_types(id) ON DELETE RESTRICT,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        days NUMERIC(6,2) NOT NULL,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
        attachment TEXT,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        archived_at TIMESTAMPTZ,
        reviewed_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        reviewed_at TIMESTAMPTZ,
        reviewer_note TEXT
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_leave_apps_employee_status ON hr_leave_applications(employee_id, status)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_leave_apps_status_dates ON hr_leave_applications(status, start_date, end_date)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_leave_apps_employee_applied ON hr_leave_applications(employee_id, applied_at DESC)');
    // Preserve the figures and staff details at approval for payroll reprints.
    await client.query('ALTER TABLE hr_leave_applications ADD COLUMN IF NOT EXISTS payroll_form_snapshot JSONB');

    // The documents an application was granted on the strength of: the
    // invitation that justified official travel, the certificate that made
    // sick leave certified sick leave.
    //
    // Stored as bytes in the database rather than on disk, like the FOREX
    // attachments, so a backup of the database is a complete record and a
    // restored deployment is not left with rows pointing at files that are no
    // longer there. ON DELETE CASCADE because a document has no meaning once
    // the application it supports is gone.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_attachments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES hr_leave_applications(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        content_type TEXT,
        byte_size INT NOT NULL,
        file_data BYTEA NOT NULL,
        checksum TEXT NOT NULL,
        uploaded_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_leave_attachments_application ON hr_leave_attachments(application_id)');

    // Manual balance corrections. reason is required: every adjustment must say why.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_adjustments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        leave_type_id UUID NOT NULL REFERENCES hr_leave_types(id) ON DELETE CASCADE,
        amount NUMERIC(6,2) NOT NULL,
        reason TEXT NOT NULL,
        adjusted_by UUID REFERENCES reviewers(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_leave_adjustments_employee ON hr_leave_adjustments(employee_id)');

    // One row per completed accrual run, keyed by period end so a fortnight is
    // never credited twice. `credited` records how many balances were updated.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_accrual_runs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        period_end DATE NOT NULL UNIQUE,
        credited INT NOT NULL DEFAULT 0,
        run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        run_by UUID REFERENCES reviewers(id) ON DELETE SET NULL
      );
    `);

    // Days the office is closed. Leave taken over one does not consume an
    // entitlement day, so this table is part of the working-day calculation
    // rather than a display concern.
    //
    // Declaring a holiday after leave has been approved does not change what
    // was already deducted from a balance — the stored `days` stands — but it
    // does change what the reporting counts, so holidays should be entered
    // ahead of the year they apply to.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_public_holidays (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        holiday_date DATE NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by UUID REFERENCES reviewers(id) ON DELETE SET NULL
      );
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_hr_public_holidays_date ON hr_public_holidays(holiday_date)');

    // What a staff member is paid per working day, used to value unused leave
    // as a balance-sheet provision. Nullable: a rate that has not been entered
    // is left out of the total rather than counted as zero.
    await client.query('ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS daily_rate NUMERIC(10,2)');

    // Seed the standard Naoero Treasury leave types (no-op once present).
    await client.query(`
      INSERT INTO hr_leave_types (name, description, default_days, is_accruable, requires_note)
      VALUES
        ('Annual',        'Annual recreation leave',            20, TRUE,  FALSE),
        ('Sick',          'Personal illness',                   10, FALSE, TRUE),
        ('Compassionate', 'Bereavement and family emergency',    5, FALSE, TRUE),
        ('Special',       'Approved special leave',              5, FALSE, TRUE),
        ('Official',      'Official duty travel',                0, FALSE, FALSE),
        ('Leave Without Pay', 'Unpaid leave',                    0, FALSE, TRUE)
      ON CONFLICT (name) DO NOTHING
    `);

    // Sick leave actually splits into two policy-distinct entitlements; the
    // combined 'Sick' type above predates that and is retired below rather
    // than deleted, so historical applications against it stay intact.
    await client.query(`
      INSERT INTO hr_leave_types (name, description, default_days, is_accruable, requires_note)
      VALUES
        ('Sick (with MC)',    'Personal illness, medical certificate provided', 7, FALSE, TRUE),
        ('Sick (without MC)', 'Personal illness, no medical certificate',       3, FALSE, TRUE),
        ('Furlough',          'Long-service leave',                            0, FALSE, FALSE)
      ON CONFLICT (name) DO NOTHING
    `);
    await client.query(`UPDATE hr_leave_types SET is_active = FALSE WHERE name = 'Sick'`);

    // Which types need a supporting document, seeded once when the columns are
    // first created — and here rather than beside the ALTER TABLE, because the
    // types these name are only inserted just above. After the first run the
    // setting belongs to the Leave Admin: switching it off in Policies has to
    // survive a restart, which it would not if this ran on every boot.
    if (!hadRequiresAttachment.length) {
      await client.query(
        `UPDATE hr_leave_types SET requires_attachment = TRUE, attachment_label = v.label
           FROM (VALUES
             ('Official',       'Invitation letter from the partner organisation'),
             ('Sick (with MC)', 'Medical certificate')
           ) AS v(name, label)
          WHERE hr_leave_types.name = v.name`
      );
    }

    await client.query('CREATE INDEX IF NOT EXISTS idx_login_attempts_email_attempted ON login_attempts(email, attempted_at)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_login_attempts_attempted_at ON login_attempts(attempted_at)');

    await initParentApproverSchema(client);
    await initGovernmentLeaveSchema(client);
    await initPolicySchema(client);
    await addMissingPolicyHeadingIds(client);
    // Employees added before service starts came from the record still need one; this is a no-op once they have it.
    const { syncServiceStart } = await import('./services/governmentLeave.js');
    const { rows: withoutService } = await client.query(`SELECT e.id FROM hr_employees e WHERE NOT EXISTS (SELECT 1 FROM hr_gov_service_bases b WHERE b.employee_id = e.id)
      AND (e.join_date IS NOT NULL OR EXISTS (SELECT 1 FROM hr_employee_service_periods p WHERE p.employee_id = e.id))`);
    for (const { id } of withoutService) await syncServiceStart(client, { employeeId: id });
    await backfillCapabilities(client);
    await materialiseRoleFloor(client);
    await retireHiddenPermissions(client);
    await retireEvidenceGrant(client);
    await moveLeaveRightsToSettings(client);
    await fenceLeaveOnlyAccounts(client);
    await mergeFitForDutyTicks(client);

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to initialise schema', error);
    throw error;
  } finally {
    client.release();
  }
}
