import { useEffect, useState } from 'react';
import { formatDate, todayIsoDate } from '../../lib/date';
import { AustralianDateInput } from '../../components/AustralianDateInput';
import { apiClient } from '../../lib/api';
import { Button, LoadingState, Pager } from '../../components/Ui';
import { GovernmentApprovalRoutes } from './GovernmentApprovalRoutes';
import { StatutoryOffices } from './StatutoryOffices';
import { OrgUnits } from './OrgUnits';
import { ActionDialog, DirectoryPicker, Field, inputClass } from './ManagementFields';
import { value } from './managementForm';
import { APPROVER_LABELS } from './managementTypes';
import { appointmentTiming, organisationQuery, divisionPath, orderedDivisions } from './organisationBrowse';
import type { ApprovalAssignment, ApprovalDelegation, WorkPattern } from './managementTypes';
import type { OrgDepartment } from './types';

type Section = 'departments' | 'routes' | 'approvers' | 'statutory';
const sections: { id: Section; label: string }[] = [
    { id: 'departments', label: 'Departments & divisions' },
    { id: 'routes', label: 'Approval route' },
    { id: 'approvers', label: 'Leave approvers' },
    { id: 'statutory', label: 'Statutory & HR offices' },
];
// Patterns remain accepted for the caller during consolidation; Policies owns their editing.
export function OrganisationManagement({ departments, onChanged }: { departments: OrgDepartment[]; patterns?: WorkPattern[]; onChanged: () => Promise<void> }) {
    const [section, setSection] = useState<Section>('departments'), [department, setDepartment] = useState(''), [error, setError] = useState('');
    return <div className="space-y-4">
        <p className="text-sm text-gray-600">Manage departments and divisions, nominate approvers, and set the approval steps for leave applications.</p>
        <nav aria-label="Organisation sections" className="flex flex-wrap gap-2">{sections.map((item) => <button key={item.id} type="button" aria-current={section === item.id ? 'page' : undefined} onClick={() => setSection(item.id)} className={`rounded-lg px-3 py-2 text-sm font-medium ${section === item.id ? 'bg-brand text-white' : 'border border-gray-300 bg-white text-gray-700 hover:bg-gray-50'}`}>{item.label}</button>)}</nav>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        {section === 'departments' && <OrgUnits onChanged={() => { void onChanged().catch((err: Error) => setError(err.message)); }} onManageOffices={(id) => { setDepartment(id); setSection('approvers'); }} />}
        {section === 'routes' && <GovernmentApprovalRoutes departments={departments} onNominate={(id)=>{setDepartment(id);setSection('approvers');}} />}
        {section === 'approvers' && <LeaveApprovers departments={departments} initialDepartment={department} />}
        {section === 'statutory' && <StatutoryOffices departments={departments} />}
    </div>;
}

function LeaveApprovers({ departments, initialDepartment }: { departments: OrgDepartment[]; initialDepartment: string }) {
    const [list, setList] = useState<{ assignments: ApprovalAssignment[]; total: number; page_size: number }>({ assignments: [], total: 0, page_size: 10 });
    const [page, setPage] = useState(0), [version, setVersion] = useState(0), [error, setError] = useState(''), [loading, setLoading] = useState(true);
    const [search, setSearch] = useState(''), [appliedSearch, setAppliedSearch] = useState('');
    const [department, setDepartment] = useState(initialDepartment), [level, setLevel] = useState(''), [timing, setTiming] = useState('');
    const [adding, setAdding] = useState(false), [closing, setClosing] = useState<ApprovalAssignment | null>(null);
    const [delegating, setDelegating] = useState<ApprovalAssignment | null>(null), [removing, setRemoving] = useState<ApprovalDelegation | null>(null);
    useEffect(() => {
        let live = true;
        const query = organisationQuery(page, { search: appliedSearch, department_id: department, level, timing });
        void apiClient.get<typeof list>(`/hr/directory/approval-assignments?${query}`).then((data) => { if (live) { setList(data); setError(''); } }).catch((err: Error) => { if (live) setError(err.message); }).finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [page, version, appliedSearch, department, level, timing]);
    function filter(set: (value: string) => void, selected: string) { set(selected); setPage(0); setLoading(true); setVersion((current) => current + 1); }
    function reload() { setLoading(true); setVersion((current) => current + 1); }
    const today = todayIsoDate();
    return <section className="app-panel space-y-4 p-4 sm:p-5" aria-label="Leave approvers">
        <div className="flex flex-wrap items-center justify-between gap-3"><p className="max-w-2xl text-sm text-gray-600">Nominate the officeholders used by your configured route. Review appointments by department, office or date.</p><Button onClick={() => setAdding(true)}>Assign officeholder</Button></div>
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => { event.preventDefault(); filter(setAppliedSearch, search.trim()); }}><div className="min-w-0 flex-1 basis-56"><Field label="Search appointments"><input className={inputClass} type="search" maxLength={100} placeholder="Officeholder or department" value={search} onChange={(event) => setSearch(event.target.value)} /></Field></div><Button type="submit" variant="secondary">Search</Button></form>
        <div className="grid gap-3 sm:grid-cols-3"><Field label="Department"><select className={inputClass} value={department} onChange={(event) => filter(setDepartment, event.target.value)}><option value="">All departments and government-wide</option>{departments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="Approval office"><select className={inputClass} value={level} onChange={(event) => filter(setLevel, event.target.value)}><option value="">All offices</option>{Object.entries(APPROVER_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field><Field label="Appointment dates"><select className={inputClass} value={timing} onChange={(event) => filter(setTiming, event.target.value)}><option value="">All dates</option><option value="current">Effective now</option><option value="upcoming">Upcoming</option><option value="ended">Ended</option></select></Field></div>
        <p className="text-xs text-gray-500">Nominating someone here is what makes them an approver: they need only be active staff with a verified login. Their work queue appears automatically.</p>
        {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        <div aria-busy={loading}>{loading ? <LoadingState label="Loading appointments…" /> : error ? null : <>
            <p className="mb-2 text-sm text-gray-500" role="status">{list.total} matching appointments</p>
            {!list.assignments.length && <p className="py-6 text-sm text-gray-500">No appointments match these filters.</p>}
            <ul className="divide-y divide-gray-200">{list.assignments.map((assignment) => {
                const ready = assignment.employee_status === 'active' && assignment.account_status === 'active' && Boolean(assignment.reviewer_id);
                const appointmentState = appointmentTiming(assignment.effective_from, assignment.effective_to, today);
                return <li key={assignment.id} className="py-3"><div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0 flex-1 basis-64"><p className="break-words text-sm font-semibold">{APPROVER_LABELS[assignment.level]} · {assignment.approver_name}</p><p className="mt-1 text-sm text-gray-600">{assignment.department_name || 'Government-wide'}{assignment.division_name ? ` / ${assignment.division_name}` : ''}</p><p className="mt-1 text-xs text-gray-500">{formatDate(assignment.effective_from)} → {assignment.effective_to ? formatDate(assignment.effective_to) : 'Open'} · {appointmentState === 'current' ? 'Effective now' : appointmentState === 'upcoming' ? 'Upcoming' : 'Ended'}</p><p className={`mt-1 text-xs ${ready ? 'text-green-800' : 'text-amber-800'}`}>{ready ? 'Ready: active employee with a verified login' : !assignment.reviewer_id ? 'Needs verified login' : 'Employee or account inactive'}</p>{assignment.delegations?.map((delegation) => <p key={delegation.id} className="mt-1 flex flex-wrap items-center gap-2 text-sm text-gray-700">Delegated to {delegation.delegate_name} · {formatDate(delegation.start_date)} → {formatDate(delegation.end_date)}<button type="button" className="text-xs font-medium text-brand underline" onClick={() => setRemoving(delegation)}>Remove</button></p>)}<details className="mt-2 text-xs text-gray-500"><summary className="cursor-pointer">Appointment authority</summary><p className="mt-1 break-words">{assignment.reason}</p></details></div>{appointmentState !== 'ended' && <div className="flex flex-wrap gap-2"><Button variant="secondary" onClick={() => setDelegating(assignment)}>Delegate</Button><Button variant="secondary" onClick={() => setClosing(assignment)}>Close appointment</Button></div>}</div></li>;
            })}</ul>
            <Pager page={page} pageCount={Math.ceil(list.total / list.page_size)} total={list.total} pageSize={list.page_size} setPage={(next) => { setLoading(true); setPage(next); }} />
        </>}</div>
        {adding && <OfficeholderDialog departments={departments} initialDepartment={department} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); setPage(0); reload(); }} />}
        {delegating && <DelegationDialog assignment={delegating} today={today} onClose={() => setDelegating(null)} onSaved={() => { setDelegating(null); reload(); }} />}
        {removing && <ActionDialog title="Remove delegation" description={`${removing.delegate_name} · ${formatDate(removing.start_date)} → ${formatDate(removing.end_date)}`} saveLabel="Remove" automaticReason="Removed the delegation." onClose={() => setRemoving(null)} onSave={async () => { await apiClient.post(`/hr/directory/approval-delegations/${removing.id}/cancel`, {}); setRemoving(null); reload(); }}><p className="text-sm text-gray-600">Waiting applications go back to the officeholder.</p></ActionDialog>}
        {closing && <ActionDialog title="Close officeholder appointment" description={`${APPROVER_LABELS[closing.level]} · ${closing.approver_name}`} onClose={() => setClosing(null)} onSave={async (data) => { await apiClient.post(`/hr/directory/approval-assignments/${closing.id}/close`, { end_date: value(data, 'end_date'), reason: value(data, 'reason') }); setClosing(null); reload(); }}><p className="text-sm text-gray-600">Preserve the appointment record. A replacement can start on the following day; overlapping primary officeholders are blocked.</p><Field label="Final officeholder day"><AustralianDateInput name="end_date" className={inputClass} min={closing.effective_from} max={closing.effective_to || undefined} defaultValue={closing.effective_to || ''} required /></Field></ActionDialog>}
    </section>;
}

function DelegationDialog({ assignment, today, onClose, onSaved }: { assignment: ApprovalAssignment; today: string; onClose: () => void; onSaved: () => void }) {
    const earliest = assignment.effective_from > today ? assignment.effective_from : today, latest = assignment.effective_to || undefined;
    return <ActionDialog title="Delegate approvals" description={`${APPROVER_LABELS[assignment.level]} · ${assignment.approver_name}`} automaticReason="Delegated the appointment for the chosen dates." onClose={onClose} onSave={async (data) => {
        const delegate = value(data, 'delegate_employee_id'); if (!delegate) throw new Error('Choose who approves while they are away.');
        await apiClient.post(`/hr/directory/approval-assignments/${assignment.id}/delegations`, { delegate_employee_id: delegate, start_date: value(data, 'start_date'), end_date: value(data, 'end_date'), reason: value(data, 'reason') }); onSaved();
    }}><DirectoryPicker name="delegate_employee_id" label="Delegate to" requireLinked />
        <div className="grid gap-3 sm:grid-cols-2"><Field label="Start date"><AustralianDateInput className={inputClass} name="start_date" defaultValue={earliest} min={earliest} max={latest} required /></Field><Field label="End date"><AustralianDateInput className={inputClass} name="end_date" min={earliest} max={latest} required /></Field></div>
        <p className="text-sm text-gray-600">Waiting applications move to the delegate on the start date and back after the end date.</p>
    </ActionDialog>;
}

function OfficeholderDialog({ departments, initialDepartment, onClose, onSaved }: { departments: OrgDepartment[]; initialDepartment: string; onClose: () => void; onSaved: () => void }) {
    const [level,setLevel] = useState('division'), [department,setDepartment] = useState(initialDepartment);
    return <ActionDialog title="Assign leave officeholder" automaticReason="Nominated the selected leave officeholder for the recorded scope and dates." onClose={onClose} onSave={async (data) => {
        const approver = value(data,'approver_employee_id'); if (!approver) throw new Error('Choose an active officeholder with a verified login.');
        await apiClient.post('/hr/directory/approval-assignments',{ level,department_id: level === 'chief_secretary' ? null : department,division_id: ['division','parent_division'].includes(level) ? value(data,'division_id') : null,approver_employee_id: approver,effective_from: value(data,'effective_from'),effective_to: value(data,'effective_to') || null,reason: value(data,'reason') }); onSaved();
    }}><Field label="Approval office"><select className={inputClass} value={level} onChange={(e) => setLevel(e.target.value)}>{Object.entries(APPROVER_LABELS).map(([id,label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
        {level !== 'chief_secretary' && <Field label="Department scope"><select className={inputClass} value={department} onChange={(e) => setDepartment(e.target.value)} required><option value="">Choose department</option>{departments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
        {['division','parent_division'].includes(level) && <Field label={level==='parent_division'?'Treasury / parent unit scope':'Division scope'}><select key={department} className={inputClass} name="division_id" required><option value="">Choose division</option>{orderedDivisions(departments.find((item) => item.id === department)?.divisions||[]).filter(item=>level!=='parent_division'||!item.parent_division_id).filter(item=>level!=='division'||!departments.find(d=>d.id===department)?.divisions.some(child=>child.parent_division_id===item.id)).map((item) => <option key={item.id} value={item.id}>{divisionPath(item)}</option>)}</select></Field>}
        <DirectoryPicker name="approver_employee_id" label="Officeholder employee" requireLinked />
        <div className="grid gap-3 sm:grid-cols-2"><Field label="Effective from"><AustralianDateInput className={inputClass} name="effective_from"  defaultValue={todayIsoDate()} required /></Field><Field label="Effective to (optional)"><AustralianDateInput className={inputClass} name="effective_to"  /></Field></div>
        <p className="text-xs text-gray-500">Your nominee, division, dates, account and time are recorded automatically. Nomination is all they need to approve: no separate permission.</p>
    </ActionDialog>;
}
