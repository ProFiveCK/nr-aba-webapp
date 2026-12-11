import {fingerprint} from '../lib/governmentLeaveRules.js';
import { employeeScopeSql } from './hrAccess.js';
import { withTransaction } from '../lib/transaction.js';
import { badRequest, forbidden, notFound, ServiceError } from '../lib/serviceError.js';
import { recordAudit } from './auditService.js';
import { generateTempPassword, hashPassphrase } from './authService.js';

export const EMPLOYMENT_CATEGORIES = ['permanent', 'probationary', 'temporary', 'contract', 'casual', 'unknown'];
export const APPROVAL_LEVELS = ['division', 'department', 'chief_secretary'];
export const NOMINATION_LEVELS = ['division','parent_division','department','chief_secretary'];

function requireReason(reason) {
  if (typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 1000) {
    throw badRequest('Provide a verification reason of 10–1,000 characters.');
  }
  return reason.trim();
}

async function lockEmployee(client, employeeId) {
  const { rows: [employee] } = await client.query('SELECT * FROM hr_employees WHERE id = $1 FOR UPDATE', [employeeId]);
  if (!employee) throw notFound('Employee not found.');
  return employee;
}

// No name/email matching and no provisioning as a side effect of reading Leave.
export async function linkedEmployee(pool, accountId) {
  const { rows: [employee] } = await pool.query('SELECT * FROM hr_employees WHERE reviewer_id = $1', [accountId]);
  if (!employee) throw forbidden('Your login has not been linked to a verified employee record. Contact HR.');
  if (employee.status !== 'active') throw forbidden('Your employee record is inactive. Contact HR.');
  return employee;
}

export async function listEmployeeDirectory(pool, { page = 1, pageSize = 50, search = '', departmentId = null, status = null, readiness = '', regime = null, contractWithoutLeave = null, user = null } = {}) {
  const values = [status, departmentId, search.trim(), readiness];
  const scopeCondition = user ? employeeScopeSql(user,'hr_officer','$5') : '($5::uuid IS NULL)';
  values.push(user?.id || null, regime, contractWithoutLeave);
  // Retained names support central discovery only; scope authority still uses
  // verified department_id through scopeCondition, and reads never assign it.
  const excludedContract="(e.leave_entitled=FALSE AND EXISTS(SELECT 1 FROM hr_employee_service_periods c WHERE c.employee_id=e.id AND c.employment_category='contract' AND c.start_date<=(NOW() AT TIME ZONE 'Pacific/Nauru')::date AND (c.end_date IS NULL OR c.end_date>=(NOW() AT TIME ZONE 'Pacific/Nauru')::date)))";
  const where = `($7::text IS NULL OR ($7='only' AND ${excludedContract}) OR ($7='exclude' AND NOT ${excludedContract})) AND ${scopeCondition} AND ($6::text IS NULL OR e.leave_policy_regime = $6) AND ($1::text IS NULL OR e.status = $1) AND ($2::uuid IS NULL OR e.department_id = $2
    OR (e.department_id IS NULL AND EXISTS (SELECT 1 FROM hr_departments selected WHERE selected.id=$2
      AND lower(selected.name)=lower(e.department_code))))
    AND ($3 = '' OR position(lower($3) in lower(e.display_name)) > 0
      OR EXISTS (SELECT 1 FROM hr_employee_external_ids x WHERE x.employee_id = e.id AND x.external_id = $3))
    AND ($4 = '' OR ($4 = 'unlinked' AND e.reviewer_id IS NULL)
      OR ($4 = 'missing_id' AND NOT EXISTS (SELECT 1 FROM hr_employee_external_ids x WHERE x.employee_id=e.id))
      OR ($4 = 'missing_placement' AND (e.department_id IS NULL OR e.division_id IS NULL))
      OR ($4 = 'missing_pattern' AND NOT EXISTS (SELECT 1 FROM hr_employee_service_periods p WHERE p.employee_id=e.id
        AND p.start_date <= (NOW() AT TIME ZONE 'Pacific/Nauru')::date
        AND (p.end_date IS NULL OR p.end_date >= (NOW() AT TIME ZONE 'Pacific/Nauru')::date) AND p.work_pattern_id IS NOT NULL))
      OR ($4 = 'missing_service' AND NOT EXISTS (SELECT 1 FROM hr_employee_service_periods p WHERE p.employee_id=e.id
        AND p.start_date <= (NOW() AT TIME ZONE 'Pacific/Nauru')::date
        AND (p.end_date IS NULL OR p.end_date >= (NOW() AT TIME ZONE 'Pacific/Nauru')::date)
        AND p.employment_category <> 'unknown' AND p.counts_for_service IS NOT NULL)))`;
  const { rows } = await pool.query(
    `SELECT e.id, e.display_name, to_char(e.join_date,'YYYY-MM-DD') AS join_date, e.status, e.reviewer_id, e.department_id, e.division_id, e.leave_policy_regime,
       e.department_code, e.division_code, d.name AS department_name, v.name AS division_name, pv.name AS parent_division_name,
       p.employment_category, p.is_teacher, p.is_intern, p.counts_for_service,
       COALESCE((SELECT json_agg(json_build_object('source', x.source, 'external_id', x.external_id) ORDER BY x.external_id)
         FROM hr_employee_external_ids x WHERE x.employee_id = e.id), '[]'::json) AS external_ids
     FROM hr_employees e LEFT JOIN hr_departments d ON d.id = e.department_id LEFT JOIN hr_divisions v ON v.id = e.division_id LEFT JOIN hr_divisions pv ON pv.id=v.parent_division_id
     LEFT JOIN LATERAL (SELECT employment_category,is_teacher,is_intern,counts_for_service FROM hr_employee_service_periods p
       WHERE p.employee_id=e.id AND p.start_date <= (NOW() AT TIME ZONE 'Pacific/Nauru')::date
         AND (p.end_date IS NULL OR p.end_date >= (NOW() AT TIME ZONE 'Pacific/Nauru')::date)
       ORDER BY p.start_date DESC,p.id LIMIT 1) p ON TRUE
     WHERE ${where} ORDER BY lower(e.display_name), e.id LIMIT $8 OFFSET $9`,
    [...values, pageSize, (page - 1) * pageSize]
  );
  const { rows: [count] } = await pool.query(`SELECT count(*)::int AS total FROM hr_employees e WHERE ${where}`, values);
  return { employees: rows, page, page_size: pageSize, total: count.total };
}

export async function employeeProfile(pool, employeeId) {
  const { rows: [employee] } = await pool.query(
    `SELECT e.id,e.display_name,e.position_title,e.email,e.status,e.reviewer_id,e.department_id,e.division_id,e.department_code,e.division_code,e.leave_policy_regime,
       e.manager_id,m.display_name AS manager_name,e.join_date,r.display_name AS account_name,r.email AS account_email,r.account_type,r.status AS account_status,
       s.uploaded_at AS signature_uploaded_at
       FROM hr_employees e LEFT JOIN hr_employees m ON m.id=e.manager_id LEFT JOIN reviewers r ON r.id=e.reviewer_id
       LEFT JOIN hr_employee_signatures s ON s.employee_id=e.id WHERE e.id = $1`, [employeeId]
  );
  if (!employee) throw notFound('Employee not found.');
  const [{ rows: externalIds }, { rows: servicePeriods }, { rows: accountLinks }] = await Promise.all([
    pool.query('SELECT * FROM hr_employee_external_ids WHERE employee_id = $1 ORDER BY verified_at, id', [employeeId]),
    pool.query('SELECT * FROM hr_employee_service_periods WHERE employee_id = $1 ORDER BY start_date, id', [employeeId]),
    pool.query('SELECT * FROM hr_employee_account_links WHERE employee_id = $1 ORDER BY recorded_at DESC, id', [employeeId]),
  ]);
  return { employee, external_ids: externalIds, service_periods: servicePeriods.map(p=>({...p,correction_hash:fingerprint(p)})), account_links: accountLinks };
}

export async function addEmployeeExternalId(pool, { employeeId, externalId, actor, reason }) {
  const verifiedReason = requireReason(reason);
  if (typeof externalId !== 'string' || !externalId.trim() || externalId.trim().length > 100) {
    throw badRequest('Payroll ID must be text of 1–100 characters.');
  }
  return withTransaction(pool, async (client) => {
    await lockEmployee(client, employeeId);
    const { rows: [identifier] } = await client.query(
      `INSERT INTO hr_employee_external_ids (employee_id, source, external_id, verified_by, reason)
       VALUES ($1, 'techone_payroll', $2, $3, $4) ON CONFLICT (source, external_id) DO NOTHING RETURNING *`,
      [employeeId, externalId.trim(), actor.id, verifiedReason]
    );
    if (!identifier) {
      const { rows: [existing] } = await client.query(
        "SELECT * FROM hr_employee_external_ids WHERE source = 'techone_payroll' AND external_id = $1", [externalId.trim()]
      );
      if (existing?.employee_id !== employeeId) throw new ServiceError(409, 'That Payroll ID belongs to another employee. HR must resolve the conflict.');
      return existing; // Retry does not duplicate identity history or change balances.
    }
    await recordAudit({ client, actor, action: 'hr.employee.external_id.verified', entityType: 'hr_employee', entityId: employeeId,
      after: { source: identifier.source, external_id: identifier.external_id, reason: verifiedReason } });
    return identifier;
  });
}

export async function setEmployeeOrganisation(pool, { employeeId, departmentId, divisionId = null, actor, reason }) {
  const verifiedReason = requireReason(reason);
  return withTransaction(pool, async (client) => {
    const before = await lockEmployee(client, employeeId);
    const { rows: [department] } = await client.query('SELECT id, name FROM hr_departments WHERE id = $1', [departmentId]);
    if (!department) throw badRequest('Choose a managed department.');
    let division = null;
    if (divisionId) {
      ({ rows: [division] } = await client.query('SELECT id, name FROM hr_divisions WHERE id = $1 AND department_id = $2', [divisionId, departmentId]));
      if (!division) throw badRequest('The division must belong to the chosen department.');
    }
    const { rows: [employee] } = await client.query(
      `UPDATE hr_employees SET department_id = $2, division_id = $3, department_code = $4, division_code = $5, updated_at = NOW()
       WHERE id = $1 RETURNING id, department_id, division_id, department_code, division_code`,
      [employeeId, departmentId, divisionId, department.name, division?.name || null]
    );
    await recordAudit({ client, actor, action: 'hr.employee.organisation.verified', entityType: 'hr_employee', entityId: employeeId,
      before: { department_id: before.department_id, division_id: before.division_id }, after: { ...employee, reason: verifiedReason } });
    return employee;
  });
}

export async function addServicePeriod(pool, { employeeId, period, actor, reason, client:existingClient=null }) {
  const verifiedReason = requireReason(reason);
  if (period.end_date && period.end_date < period.start_date) throw badRequest('A service period cannot end before it starts.');
  const work=async (client) => {
    await lockEmployee(client, employeeId);
    const { rows: overlap } = await client.query(
      `SELECT id FROM hr_employee_service_periods WHERE employee_id = $1
        AND daterange(start_date, end_date, '[]') && daterange($2::date, $3::date, '[]')`,
      [employeeId, period.start_date, period.end_date || null]
    );
    if (overlap.length) throw new ServiceError(409, 'This service period overlaps an existing period. HR must resolve the dates.');
    const { rows: [created] } = await client.query(
      `INSERT INTO hr_employee_service_periods (employee_id, start_date, end_date, employment_category, is_teacher, is_intern,
         counts_for_service, work_pattern_id, appointment_reference, recorded_by, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [employeeId, period.start_date, period.end_date || null, period.employment_category, period.is_teacher ?? false,
        period.is_intern ?? false, period.counts_for_service ?? null, period.work_pattern_id || null,
        period.appointment_reference || null, actor.id, verifiedReason]
    );
    await recordAudit({ client, actor, action: 'hr.employee.service_period.recorded', entityType: 'hr_employee', entityId: employeeId, after: created });
    return created;
  };
  return existingClient?work(existingClient):withTransaction(pool,work);
}

export async function closeServicePeriod(pool, { employeeId, periodId, endDate, actor, reason }) {
  const verifiedReason = requireReason(reason);
  return withTransaction(pool, async (client) => {
    await lockEmployee(client, employeeId);
    const { rows: [before] } = await client.query('SELECT * FROM hr_employee_service_periods WHERE id = $1 AND employee_id = $2 FOR UPDATE', [periodId, employeeId]);
    if (!before) throw notFound('Service period not found.');
    if (endDate < before.start_date || (before.end_date && endDate > before.end_date)) throw badRequest('Closing a service period can only shorten its dates.');
    const { rows: [updated] } = await client.query('UPDATE hr_employee_service_periods SET end_date = $2 WHERE id = $1 RETURNING *', [periodId, endDate]);
    await recordAudit({ client, actor, action: 'hr.employee.service_period.closed', entityType: 'hr_employee', entityId: employeeId,
      before, after: { ...updated, closing_reason: verifiedReason } });
    return updated;
  });
}

// Caller holds a transaction. Locking accounts in ID order serializes competing
// links; the unique employee.reviewer_id constraint is the final guard.
export async function setEmployeeAccount(client, { employeeId, reviewerId, actor, reason }) {
  const verifiedReason = requireReason(reason);
  const employee = await lockEmployee(client, employeeId);
  const ids = [...new Set([employee.reviewer_id, reviewerId].filter(Boolean))].sort();
  const { rows: accounts } = await client.query('SELECT id, email, status FROM reviewers WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
  const account = accounts.find((row) => row.id === reviewerId);
  if (reviewerId && (!account || account.status !== 'active')) throw badRequest('Choose an active portal account.');
  if (reviewerId && employee.status !== 'active') throw badRequest('Activate the employee record before linking an account.');
  if (employee.reviewer_id === reviewerId) return employee;
  if (reviewerId) {
    const { rows: linked } = await client.query('SELECT id FROM hr_employees WHERE reviewer_id = $1 AND id <> $2', [reviewerId, employeeId]);
    if (linked.length) throw new ServiceError(409, 'That login is already linked to a different employee.');
  }
  const { rows: [updated] } = await client.query(
    'UPDATE hr_employees SET reviewer_id = $2, email = $3, updated_at = NOW() WHERE id = $1 RETURNING *',
    [employeeId, reviewerId, account?.email || null]
  );
  await client.query(`INSERT INTO hr_employee_account_links (employee_id, previous_reviewer_id, reviewer_id, verified_by, reason)
    VALUES ($1,$2,$3,$4,$5)`, [employeeId, employee.reviewer_id, reviewerId, actor.id, verifiedReason]);
  // Both owners must sign in again after a mapping changes. Existing capability
  // grants remain; access to this employee is determined by the new link.
  await client.query('DELETE FROM reviewer_sessions WHERE reviewer_id = ANY($1::uuid[])', [ids]);
  await client.query('UPDATE hr_account_tokens SET revoked_at=NOW() WHERE reviewer_id=ANY($1::uuid[]) AND consumed_at IS NULL AND revoked_at IS NULL',[ids]);
  await client.query('DELETE FROM password_reset_tokens WHERE reviewer_id=ANY($1::uuid[])',[ids]);
  await recordAudit({ client, actor, action: 'hr.employee.account.verified', entityType: 'hr_employee', entityId: employeeId,
    before: { reviewer_id: employee.reviewer_id }, after: { reviewer_id: reviewerId, reason: verifiedReason } });
  return updated;
}

// Account administration changes both sides together, including an explicit
// replacement of another login. Expected links prevent a stale form from
// overwriting a newer identity verification.
export async function assignAccountEmployee(pool, { reviewerId, employeeId, expectedEmployeeId, expectedReviewerId, actor, reason }) {
  requireReason(reason);
  return withTransaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hr-account-assignment'))");
    const { rows } = await client.query(
      'SELECT * FROM hr_employees WHERE reviewer_id=$1 OR id=$2 ORDER BY id FOR UPDATE', [reviewerId, employeeId]);
    const current = rows.find(row => row.reviewer_id === reviewerId);
    const target = rows.find(row => row.id === employeeId);
    if ((current?.id || null) !== expectedEmployeeId || (target?.reviewer_id || null) !== expectedReviewerId) {
      throw new ServiceError(409, 'The staff login assignment changed. Reopen the account and review the current links.');
    }
    if (employeeId && !target) throw notFound('Employee not found.');
    const { rows: [account] } = await client.query('SELECT id FROM reviewers WHERE id=$1 FOR UPDATE', [reviewerId]);
    if (!account) throw notFound('Account not found.');
    if (current && current.id !== employeeId) {
      await setEmployeeAccount(client, { employeeId: current.id, reviewerId: null, actor, reason });
    }
    if (target) await setEmployeeAccount(client, { employeeId, reviewerId, actor, reason });
    return { employee_id: employeeId, reviewer_id: reviewerId };
  });
}

export async function provisionEmployeeAccount(pool, { employeeId, email, actor, reason }) {
  const temporaryPassword = generateTempPassword();
  const passwordHash = await hashPassphrase(temporaryPassword);
  const result = await withTransaction(pool, async (client) => {
    const employee = await lockEmployee(client, employeeId);
    if (employee.reviewer_id) throw new ServiceError(409, 'This employee already has a linked account.');
    if (employee.status !== 'active') throw badRequest('Only active employees can receive an account.');
    const { rows: [identifier] } = await client.query('SELECT id FROM hr_employee_external_ids WHERE employee_id = $1 LIMIT 1', [employeeId]);
    if (!identifier) throw badRequest('Verify the employee Payroll ID before provisioning a login.');
    const { rows: [account] } = await client.query(
      `INSERT INTO reviewers (email, display_name, role, account_type, password_hash, must_change_password, notify_on_submission)
       VALUES ($1,$2,'user','employee',$3,TRUE,FALSE) RETURNING id, email, display_name, account_type`,
      [email.trim().toLowerCase(), employee.display_name, passwordHash]
    );
    await client.query(`INSERT INTO reviewer_capabilities (reviewer_id, capability, granted_by)
      VALUES ($1,'hr_access',$2), ($1,'hr_leave_apply',$2)`, [account.id, actor.id]);
    await setEmployeeAccount(client, { employeeId, reviewerId: account.id, actor, reason });
    await client.query("UPDATE hr_employees SET leave_policy_regime='government' WHERE id=$1",[employeeId]);
    return account;
  });
  return { account: result, temporary_password: temporaryPassword };
}

export async function assignLeaveApprover(pool, { assignment, actor, reason }) {
  const verifiedReason = requireReason(reason);
  if ((['division','parent_division'].includes(assignment.level) && (!assignment.department_id || !assignment.division_id))
    || (assignment.level === 'department' && (!assignment.department_id || assignment.division_id))
    || (assignment.level === 'chief_secretary' && (assignment.department_id || assignment.division_id))) {
    throw badRequest('Division offices need department and division; HOD offices need only department; Chief Secretary is government-wide.');
  }
  if (assignment.effective_to && assignment.effective_to < assignment.effective_from) throw badRequest('An approval assignment cannot end before it starts.');
  return withTransaction(pool, async (client) => {
    // Serializes assignment changes even for the government-wide final stage.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hr-approval-assignments'))");
    const approver = await lockEmployee(client, assignment.approver_employee_id);
    if (approver.status !== 'active' || !approver.reviewer_id) throw badRequest('Choose an active employee with a verified login link.');
    if(['division','parent_division'].includes(assignment.level)){
      const {rows:[unit]}=await client.query('SELECT parent_division_id,EXISTS(SELECT 1 FROM hr_divisions c WHERE c.parent_division_id=v.id) AS has_children FROM hr_divisions v WHERE id=$1 AND department_id=$2 FOR SHARE OF v',[assignment.division_id,assignment.department_id]);
      if(!unit)throw badRequest('Choose an organisation unit in this department.');
      if(assignment.level==='parent_division'&&unit.parent_division_id)throw badRequest('Choose Treasury or another parent unit for the parent-level approver.');
      if(assignment.level==='division'&&unit.has_children)throw badRequest('Choose a division under this parent unit for the division-level approver.');
    }
    const { rows: overlap } = await client.query(
      `SELECT id FROM hr_approval_assignments WHERE level = $1 AND department_id IS NOT DISTINCT FROM $2::uuid
         AND division_id IS NOT DISTINCT FROM $3::uuid
         AND daterange(effective_from, effective_to, '[]') && daterange($4::date, $5::date, '[]')`,
      [assignment.level, assignment.department_id || null, assignment.division_id || null, assignment.effective_from, assignment.effective_to || null]
    );
    if (overlap.length) throw new ServiceError(409, 'An approver is already assigned to this scope for those dates.');
    const { rows: [created] } = await client.query(
      `INSERT INTO hr_approval_assignments (level, department_id, division_id, approver_employee_id, effective_from, effective_to, recorded_by, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [assignment.level, assignment.department_id || null, assignment.division_id || null, approver.id,
        assignment.effective_from, assignment.effective_to || null, actor.id, verifiedReason]
    );
    await recordAudit({ client, actor, action: 'hr.approver.assigned', entityType: 'hr_approval_assignment', entityId: created.id, after: created });
    return created;
  });
}

export async function closeApprovalAssignment(pool, { assignmentId, endDate, actor, reason }) {
  const verifiedReason = requireReason(reason);
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hr-approval-assignments'))");
    const { rows: [before] } = await client.query('SELECT * FROM hr_approval_assignments WHERE id = $1 FOR UPDATE', [assignmentId]);
    if (!before) throw notFound('Approval assignment not found.');
    if (endDate < before.effective_from || (before.effective_to && endDate > before.effective_to)) throw badRequest('Closing an assignment can only shorten its dates.');
    const { rows: [updated] } = await client.query('UPDATE hr_approval_assignments SET effective_to = $2 WHERE id = $1 RETURNING *', [assignmentId, endDate]);
    await recordAudit({ client, actor, action: 'hr.approver.assignment.closed', entityType: 'hr_approval_assignment', entityId: assignmentId,
      before, after: { ...updated, closing_reason: verifiedReason } });
    return updated;
  });
}

const nauruToday = () => new Date(Date.now() + 12 * 3600000).toISOString().slice(0, 10);
// Applications move to the delegate when a delegation starts and back when it ends.
async function syncDelegations(client, actor) {
  const { syncDelegatedStages } = await import('./governmentLeaveWorkflow.js');
  return syncDelegatedStages(client, actor);
}

export async function delegateApprovalAssignment(pool, { assignmentId, delegation, actor, reason }) {
  const verifiedReason = requireReason(reason);
  const { delegate_employee_id: delegateId, start_date: start, end_date: end } = delegation;
  if (end < start) throw badRequest('The end date must be on or after the start date.');
  if (end < nauruToday()) throw badRequest('The end date has already passed.');
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hr-approval-assignments'))");
    const { rows: [assignment] } = await client.query('SELECT * FROM hr_approval_assignments WHERE id = $1 FOR UPDATE', [assignmentId]);
    if (!assignment) throw notFound('Approval assignment not found.');
    if (start < assignment.effective_from || (assignment.effective_to && end > assignment.effective_to)) {
      throw badRequest(`Choose dates within the appointment: ${assignment.effective_from.split('-').reverse().join('/')} to ${assignment.effective_to ? assignment.effective_to.split('-').reverse().join('/') : 'open'}.`);
    }
    if (delegateId === assignment.approver_employee_id) throw badRequest('Choose someone other than the officeholder.');
    const delegate = await lockEmployee(client, delegateId);
    if (delegate.status !== 'active' || !delegate.reviewer_id) throw badRequest('Choose an active employee with a verified login link.');
    const { rowCount } = await client.query(`SELECT 1 FROM hr_approval_delegations WHERE assignment_id = $1 AND cancelled_at IS NULL
      AND daterange(start_date, end_date, '[]') && daterange($2::date, $3::date, '[]')`, [assignmentId, start, end]);
    if (rowCount) throw new ServiceError(409, 'This appointment is already delegated for some of those dates.');
    const { rows: [created] } = await client.query(`INSERT INTO hr_approval_delegations (assignment_id, delegate_employee_id, start_date, end_date, reason, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [assignmentId, delegate.id, start, end, verifiedReason, actor.id]);
    await recordAudit({ client, actor, action: 'hr.approver.delegated', entityType: 'hr_approval_delegation', entityId: created.id, after: created });
    await syncDelegations(client, actor);
    return created;
  });
}

export async function cancelApprovalDelegation(pool, { delegationId, actor }) {
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hr-approval-assignments'))");
    const { rows: [before] } = await client.query('SELECT * FROM hr_approval_delegations WHERE id = $1 FOR UPDATE', [delegationId]);
    if (!before || before.cancelled_at) throw notFound('Delegation not found.');
    if (before.end_date < nauruToday()) throw badRequest('This delegation has already ended.');
    const { rows: [after] } = await client.query('UPDATE hr_approval_delegations SET cancelled_at = NOW(), cancelled_by = $2 WHERE id = $1 RETURNING *', [delegationId, actor.id]);
    await recordAudit({ client, actor, action: 'hr.approver.delegation.cancelled', entityType: 'hr_approval_delegation', entityId: delegationId, before, after });
    await syncDelegations(client, actor);
    return after;
  });
}

// Delegations start and end at midnight; the hourly pass moves applications across.
export function startDelegationSync(pool) {
  const run = () => withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hr-approval-assignments'))");
    await syncDelegations(client, null);
  }).catch((error) => console.error('[approver-delegations] Sync failed', error));
  void run();
  return setInterval(run, 60 * 60 * 1000).unref();
}

// A preview for configuration review. It cannot approve a leave application.
// Missing nominations, inactive accounts and self-approval all block
// readiness; delegation and the staged request state machine are the next build.
export async function previewApprovalChain(pool, employeeId, onDate) {
  const { rows: [employee] } = await pool.query('SELECT id, department_id, division_id FROM hr_employees WHERE id = $1', [employeeId]);
  if (!employee) throw notFound('Employee not found.');
  const { rows } = await pool.query(
    `SELECT a.*, e.reviewer_id, e.display_name AS approver_name, e.status AS employee_status, r.status AS account_status
     FROM hr_approval_assignments a JOIN hr_employees e ON e.id = a.approver_employee_id
     LEFT JOIN reviewers r ON r.id = e.reviewer_id
     WHERE a.effective_from <= $1 AND (a.effective_to IS NULL OR a.effective_to >= $1)
       AND ((a.level = 'division' AND a.division_id = $2 AND a.department_id = $3)
         OR (a.level = 'department' AND a.department_id = $3) OR a.level = 'chief_secretary')`,
    [onDate, employee.division_id, employee.department_id]
  );
  const stages = APPROVAL_LEVELS.map((level) => {
    const matches = rows.filter((row) => row.level === level);
    const assignment = matches.length === 1 ? matches[0] : null;
    let issue = null;
    if (level === 'division' && !employee.division_id) issue = 'Employee division is unverified.';
    else if (level === 'department' && !employee.department_id) issue = 'Employee department is unverified.';
    else if (!assignment) issue = 'Exactly one effective approver must be assigned.';
    else if (assignment.approver_employee_id === employeeId) issue = 'Self-approval requires an authorised substitute.';
    else if (assignment.employee_status !== 'active' || assignment.account_status !== 'active') issue = 'Approver or account is inactive.';
    return { level, assignment_id: assignment?.id || null, approver_employee_id: assignment?.approver_employee_id || null,
      approver_name: assignment?.approver_name || null, issue };
  });
  return { employee_id: employeeId, on_date: onDate, ready: stages.every((stage) => !stage.issue), stages };
}
