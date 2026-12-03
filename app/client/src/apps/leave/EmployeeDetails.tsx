import { AustralianDateInput } from '../../components/AustralianDateInput';
import { formatDate } from '../../lib/date';
import {ServiceCorrectionHistory} from './ServiceCorrectionHistory';
import { useCallback, useEffect, useState } from 'react';
import { Button, Modal } from '../../components/Ui';
import { apiClient } from '../../lib/api';
import { todayIsoDate } from '../../lib/date';
import { ActionDialog, DirectoryPicker, Field, PlacementFields, inputClass } from './ManagementFields';
import { value } from './managementForm';
import { APPROVER_LABELS, CATEGORIES } from './managementTypes';
import type { ApprovalChain, EmployeeProfile, ServicePeriod, WorkPattern } from './managementTypes';
import type { OrgDepartment } from './types';
import { ReviewRecordReference } from './ReviewRecordName';
import { reviewRecordLabel } from './reviewRecordNames';
import { SignatureFileField, StoredSignature } from './EmployeeSignature';

const ROOT = '/hr/directory';
type Action = 'details' | 'placement' | 'service' | 'correct_service' | 'close_service' | 'identifier' | 'link' | 'unlink' | 'signature' | 'remove_signature';
export function EmployeeDetails({ profile, departments, patterns, central, onClose, onChanged, onLoginSetup, embedded=false }: { onLoginSetup?: () => void; embedded?:boolean; central: boolean; profile: EmployeeProfile; departments: OrgDepartment[]; patterns: WorkPattern[]; onClose: () => void; onChanged: () => Promise<void> }) {
    const employee = profile.employee;
    const matchingDepartments=departments.filter(d=>d.name.toLowerCase()===(employee.department_code||'').toLowerCase());
    const placementDepartment=employee.department_id|| (matchingDepartments.length===1?matchingDepartments[0].id:'');
    const matchingDivisions=departments.find(d=>d.id===placementDepartment)?.divisions.filter(d=>d.name.toLowerCase()===(employee.division_code||'').toLowerCase())||[];
    const placementDivision=employee.division_id||(matchingDivisions.length===1?matchingDivisions[0].id:'');
    const [action, setAction] = useState<Action | null>(null), [period, setPeriod] = useState<ServicePeriod | null>(null);
    const [onDate, setOnDate] = useState(todayIsoDate), [previewDate, setPreviewDate] = useState('');
    const [chain, setChain] = useState<ApprovalChain | null>(null), [error, setError] = useState(''), [previewBusy, setPreviewBusy] = useState(false);
    const [signature, setSignature] = useState<Blob | null>(null);
    const preview = useCallback(async (date: string) => {
        setPreviewBusy(true); setError('');
        try { setChain(await apiClient.get<ApprovalChain>(`${ROOT}/${employee.id}/approval-chain?on_date=${date}`)); setPreviewDate(date); }
        catch (err) { setError((err as Error).message); } finally { setPreviewBusy(false); }
    }, [employee.id]);
    useEffect(() => { if(!embedded)void preview(todayIsoDate()); }, [embedded,preview, employee.department_id, employee.division_id, employee.status]);
    async function saved() { await onChanged(); setAction(null); }
    if (action) {
        const titles: Record<Action, string> = { signature: employee.signature_uploaded_at ? 'Replace signature' : 'Upload signature', remove_signature: 'Remove signature', details: 'Edit employee details', placement: 'Update organisation placement', service: 'Add appointment', correct_service: 'Correct appointment', close_service: 'End appointment', identifier: 'Record Payroll ID', link: 'Link a verified login', unlink: 'Unlink login' };
        return <ActionDialog saveLabel={action==='remove_signature'?'Remove':undefined} reasonRequired={action==='correct_service'} automaticReason={action==='placement'?'Recorded the employee’s selected department, parent unit and division placement.':undefined} title={titles[action]} description={employee.display_name} onClose={() => setAction(null)} onSave={async (data) => {
            const reason = value(data, 'reason'), base = `${ROOT}/${employee.id}`;
            if (action === 'details') await apiClient.put(`${base}/details`, { display_name: value(data,'display_name'), position_title: value(data,'position_title') || null, email: value(data,'email') || null, status: value(data,'status'), manager_id: value(data,'manager_id') || null, reason });
            if (action === 'placement') await apiClient.put(`${base}/organisation`, { department_id: value(data,'department_id'), division_id: value(data,'division_id') || null, reason });
            if (action === 'identifier') await apiClient.post(`${base}/external-ids`, { external_id: value(data,'external_id'), reason });
            if (action === 'service' || action === 'correct_service') await apiClient.post(action==='correct_service'?`${ROOT}/service-corrections/employees/${employee.id}/periods/${period?.id}`:`${base}/service-periods`, { ...(action==='correct_service'?{expected_hash:period?.correction_hash,source_reference:value(data,'source_reference')||undefined}:{}), start_date: value(data,'start_date'), end_date: value(data,'end_date') || null, employment_category: value(data,'employment_category'), is_teacher: data.has('is_teacher'), is_intern: data.has('is_intern'), counts_for_service: value(data,'counts_for_service') === '' ? null : value(data,'counts_for_service') === 'true', work_pattern_id: value(data,'work_pattern_id') || null, appointment_reference: value(data,'appointment_reference') || null, reason });
            if (action === 'close_service' && period) await apiClient.post(`${base}/service-periods/${period.id}/close`, { end_date: value(data,'end_date'), reason });
            if (action === 'link') {
                if (!value(data,'reviewer_id')) throw new Error('Explicitly choose a verified portal account.');
                await apiClient.put(`${base}/account-link`, { reviewer_id: value(data,'reviewer_id'), reason });
            }
            if (action === 'unlink') await apiClient.put(`${base}/account-link`, { reviewer_id: null, reason });
            if (action === 'signature') {
                if (!signature) throw new Error('Choose the scanned signature.');
                const upload = new FormData(); upload.append('reason', reason); upload.append('signature', signature, 'signature.png');
                await apiClient.upload(`${base}/signature`, upload);
            }
            if (action === 'remove_signature') await apiClient.delete(`${base}/signature`, { body: JSON.stringify({ reason }) });
            await saved();
        }}>
            {action === 'details' && <>
                <Field label="Employee name"><input className={inputClass} name="display_name" defaultValue={employee.display_name} required maxLength={200} /></Field>
                <Field label="Position title"><input className={inputClass} name="position_title" defaultValue={employee.position_title || ''} maxLength={120} /></Field>
                <Field label="Contact email"><input className={inputClass} type="email" name="email" defaultValue={employee.email || ''} readOnly={!!employee.reviewer_id} maxLength={254} /></Field>
                {employee.reviewer_id && <p className="text-xs text-gray-500">This email belongs to the linked account. Verify the account before changing its contact details.</p>}
                <Field label="Employee status"><select className={inputClass} disabled={!central} name={central ? "status" : undefined} defaultValue={employee.status}><option value="active">Active</option><option value="inactive">Inactive</option></select></Field>{!central && <input type="hidden" name="status" value={employee.status} />}
                <p className="text-xs text-gray-500">Changing employee status ends linked sign-in sessions.</p>
                <DirectoryPicker name="manager_id" label="Reporting manager" initialId={employee.manager_id || ''} initialLabel={employee.manager_name || ''} employeeId={employee.id} allowClear />
            </>}
            {action === 'placement' && <><PlacementFields departments={departments} initialDepartment={placementDepartment} initialDivision={placementDivision} /><p className="text-xs text-gray-500">Recorded placement: {employee.department_code || 'not recorded'} / {employee.division_code || 'not recorded'}. Matching existing names are preselected for your review; saving explicitly verifies the managed placement. Reporting managers and leave officeholders are maintained separately.</p></>}
            {action === 'identifier' && <><Field label="Payroll ID"><input className={inputClass} name="external_id" required maxLength={100} /></Field><p className="text-xs text-gray-500">Keep leading zeros and letters. An existing ID cannot move from another employee.</p></>}
            {(action === 'service'||action==='correct_service') && <>
                <div className="grid gap-3 sm:grid-cols-2"><Field label="Appointment start"><AustralianDateInput className={inputClass} name="start_date"  defaultValue={action==='correct_service'?period?.start_date:''} required /></Field><Field label="Appointment end (inclusive)"><AustralianDateInput className={inputClass} name="end_date"  defaultValue={action==='correct_service'?period?.end_date||'':''} /></Field></div>
                <Field label="Employment category"><select className={inputClass} name="employment_category" defaultValue={action==='correct_service'?period?.employment_category:'unknown'}>{CATEGORIES.map((category) => <option key={category} value={category}>{category[0].toUpperCase() + category.slice(1)}</option>)}</select></Field>
                <div className="flex flex-wrap gap-4 text-sm"><label className="flex items-center gap-2"><input type="checkbox" name="is_teacher" defaultChecked={action==='correct_service'&&period?.is_teacher} /> Teacher</label><label className="flex items-center gap-2"><input type="checkbox" name="is_intern" defaultChecked={action==='correct_service'&&period?.is_intern} /> Intern</label></div>
                <Field label="Counts for service"><select className={inputClass} name="counts_for_service" defaultValue={action==='correct_service'&&period?.counts_for_service!==null?String(period?.counts_for_service):''}><option value="">Unknown — HR to decide</option><option value="true">Included</option><option value="false">Excluded</option></select></Field>
                <Field label="Work schedule"><select className={inputClass} name="work_pattern_id" defaultValue={action==='correct_service'?period?.work_pattern_id||'':''}><option value="">Not yet verified</option>{patterns.map((pattern) => <option key={pattern.id} value={pattern.id}>{reviewRecordLabel(pattern.name)}</option>)}</select></Field>
                <Field label="Appointment reference"><input className={inputClass} name="appointment_reference" defaultValue={action==='correct_service'?period?.appointment_reference||'':''} maxLength={200} /></Field>
                {action==='correct_service'&&<><Field label="Reference (optional)"><input name="source_reference" maxLength={500} className={inputClass}/></Field><p className="text-sm text-gray-600">The change applies straight away. The old details stay in the history, and approved leave and balances are kept.</p></>}
                <p className="text-xs text-gray-500">Appointments cannot overlap. Close the previous one before adding a new one.</p>
            </>}
            {action === 'close_service' && period && <><p className="text-sm text-gray-600">Preserve the period beginning {formatDate(period.start_date)}. A close can only shorten its dates.</p><Field label="Final service day"><AustralianDateInput className={inputClass}  name="end_date" required min={period.start_date} max={period.end_date || undefined} defaultValue={period.end_date || ''} /></Field></>}
            {action === 'link' && <><p className="text-sm text-gray-600">Verify the individual's identity and Payroll record before linking. Both affected accounts must sign in again after a link changes.</p><DirectoryPicker kind="accounts" name="reviewer_id" label="Portal account" employeeId={employee.id} initialId={employee.reviewer_id || ''} initialLabel={employee.account_name || ''} /></>}
            {action === 'signature' && <SignatureFileField onChange={setSignature} />}
            {action === 'remove_signature' && <p className="text-sm text-gray-600">Leave forms will print without this signature.</p>}
            {action === 'unlink' && <p className="text-sm text-gray-600">Unlink {employee.account_name || employee.account_email}. This retains employee history and revokes the affected login's sessions.</p>}
        </ActionDialog>;
    }
    const content = <div className="space-y-5"><ReviewRecordReference name={employee.display_name}/>{!central && <p className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900">You may update details within your assigned scope. Central HR manages identities, department placement, appointments and leave types.</p>}
            <section className="app-panel space-y-4 p-5"><div className="flex flex-wrap items-center justify-between gap-3"><h3 className="font-semibold">Employee details</h3><Button variant="secondary" onClick={() => setAction('details')}>Edit details</Button></div>
                <dl className="grid gap-x-6 gap-y-5 text-sm sm:grid-cols-2 [&_dd]:mt-1 [&_dd]:break-words [&_dd]:font-medium [&_dd]:text-gray-900"><div><dt className="text-gray-500">Position</dt><dd>{employee.position_title || 'Not recorded'}</dd></div><div><dt className="text-gray-500">Contact</dt><dd className="break-words">{employee.email || 'Not recorded'}</dd></div><div><dt className="text-gray-500">Reporting manager</dt><dd>{employee.manager_name || 'Not recorded'}</dd></div><div><dt className="text-gray-500">Employment start date</dt><dd>{employee.join_date ? formatDate(employee.join_date) : 'Not recorded'}</dd></div>
                    <div className="sm:col-span-2"><dt className="text-gray-500">Signature</dt><dd className="flex flex-wrap items-end gap-2">{employee.signature_uploaded_at ? <StoredSignature employeeId={employee.id} version={employee.signature_uploaded_at} /> : <span>Not uploaded</span>}<Button variant="ghost" onClick={() => { setSignature(null); setAction('signature'); }}>{employee.signature_uploaded_at ? 'Replace' : 'Upload'}</Button>{employee.signature_uploaded_at && <Button variant="ghost" onClick={() => setAction('remove_signature')}>Remove</Button>}</dd></div></dl>
                {central && <Button variant="secondary" onClick={() => setAction('placement')}>Update department</Button>}
            </section>
            <section className="app-panel space-y-4 p-5"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">Appointment & work schedule</h3>{central && <Button variant="secondary" onClick={() => setAction('service')}>Add appointment</Button>}</div>
                {!profile.service_periods.length && <p className="text-sm text-amber-800">Add the employee’s appointment dates, employment category and work schedule to calculate their leave correctly.</p>}
                {profile.service_periods.map((item) => <article key={item.id} className="space-y-2 rounded-lg border border-gray-200 p-3"><p className="text-sm font-medium">{formatDate(item.start_date)} → {item.end_date ? formatDate(item.end_date) : 'Open'} · {item.employment_category}{item.is_teacher ? ' · Teacher' : ''}{item.is_intern ? ' · Intern' : ''}</p><p className="text-xs text-gray-600">Service credit: {item.counts_for_service === null ? 'Unknown' : item.counts_for_service ? 'Included' : 'Excluded'} · {reviewRecordLabel(patterns.find((pattern) => pattern.id === item.work_pattern_id)?.name || 'Work schedule unverified')}</p><p className="break-words text-xs text-gray-500">{item.appointment_reference || 'No appointment reference'} · {item.reason}</p><div className="flex flex-wrap gap-2">{central && <Button variant="secondary" onClick={()=>{setPeriod(item);setAction('correct_service');}}>Correct</Button>}{central && <Button variant="secondary" onClick={() => { setPeriod(item); setAction('close_service'); }}>Close period from {formatDate(item.start_date)}</Button>}</div></article>)}
            </section>
            {central&&<ServiceCorrectionHistory employeeId={employee.id} onChanged={onChanged}/>}
            <section className="app-panel space-y-4 p-5"><h3 className="font-semibold">Payroll ID and login</h3>
                <div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0 text-sm"><p className="text-gray-500">Payroll ID</p>{profile.external_ids.length?profile.external_ids.map((entry) => <p key={entry.id} className="break-words font-medium">{entry.external_id}</p>):<p className="text-amber-800">No Payroll ID verified. Verify identity before linking a login.</p>}</div>{central && <Button variant="secondary" onClick={() => setAction('identifier')}>Record Payroll ID</Button>}</div>
                <div className="flex flex-wrap items-start justify-between gap-3 border-t border-gray-100 pt-4"><div className="min-w-0 text-sm"><p className="text-gray-500">Login</p><p className="break-words font-medium">{employee.reviewer_id ? `${reviewRecordLabel(employee.account_name || 'Account name unverified')} · ${employee.account_email || 'Payroll ID sign-in'} · ${employee.account_status}` : 'No login linked'}</p></div>{central && <div className="flex flex-wrap gap-2"><Button variant="secondary" disabled={!profile.external_ids.length || employee.status !== 'active'} onClick={() => setAction('link')}>{employee.reviewer_id ? 'Change login' : 'Link login'}</Button>{employee.reviewer_id && <Button variant="secondary" onClick={() => setAction('unlink')}>Unlink login</Button>}{onLoginSetup && <Button variant="secondary" onClick={onLoginSetup}>{employee.reviewer_id ? 'Activation & recovery' : 'Set up login'}</Button>}</div>}</div>
            </section>
            {!embedded&&<section className="app-panel space-y-4 p-5"><h3 className="font-semibold">Approval route preview</h3><p className="text-xs text-gray-500">This checks division, department and Chief Secretary appointments. Some leave types also need HR, a Secretary or the Minister.</p><div className="flex flex-wrap items-end gap-2"><Field label="Route date"><AustralianDateInput className={inputClass} value={onDate} onChange={(e) => setOnDate(e.target.value)} /></Field><Button variant="secondary" disabled={!onDate} loading={previewBusy} onClick={() => void preview(onDate)}>Preview route</Button></div>
                {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
                {chain && <><p className={`text-sm ${chain.ready ? 'text-green-800' : 'text-amber-800'}`}>{formatDate(previewDate)}: {chain.ready ? 'Division, department and Chief Secretary appointments are ready' : 'Some approvers are missing'}</p><ol className="space-y-2">{chain.stages.map((stage) => <li key={stage.level} className="rounded-lg bg-gray-50 p-3 text-sm"><p className="font-medium">{APPROVER_LABELS[stage.level]} · {reviewRecordLabel(stage.approver_name || 'Unassigned')}</p>{stage.issue && <p className="mt-1 text-xs text-amber-800">{stage.issue}</p>}</li>)}</ol></>}
            </section>}
        </div>;
    if(embedded)return content;
    return <Modal title={reviewRecordLabel(employee.display_name)} description={`${reviewRecordLabel(employee.department_code || 'Department unverified')}${employee.division_code ? ` / ${reviewRecordLabel(employee.division_code)}` : ''} · ${employee.status}`} onClose={onClose} placement="right" size="3xl">
        {content}
    </Modal>;
}
