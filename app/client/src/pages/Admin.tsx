import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import {
    Check,
    Copy,
    KeyRound,
    Mail,
    MoreVertical,
    Pencil,
    Plus,
    Power,
    Trash2,
} from 'lucide-react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { useToast } from '../contexts/useToast';
import { useConfirm } from '../contexts/useConfirm';
import { Button, EmptyState, Icon, LoadingState, Modal, ModalActions, Pager } from '../components/Ui';
import { usePagination } from '../lib/usePagination';
import { useAppSections } from '../components/appChrome';
import { apiClient } from '../lib/api';
import {
    formatIsoDateTime,
    formatBatchCode,
    formatPdNumber,
    getBatchStageBadgeClasses,
    formatBSB,
    normalizeBSBStrict,
    normalizeAccountStrict,
    parseBlacklistCsv,
} from '../lib/utils';
import { STAGE_META, BLACKLIST_IMPORT_LIMIT, HEADER_PRESETS } from '../lib/constants';
import { ACCESS_PRESETS, presetById, presetCapabilities } from './Admin/accessPresets';
import { ChangeEmailDialog } from './Admin/ChangeEmailDialog';
import { ResetPasswordDialog } from './Admin/ResetPasswordDialog';

const HEADER_PRESET_KEYS = Object.keys(HEADER_PRESETS);

type AdminSection = 'signups' | 'accounts' | 'profiles' | 'blacklist' | 'archives' | 'testing' | 'smtp';

interface SignupRequest {
    id: number;
    email: string;
    name: string;
    department_code: string | null;
    requested_role: 'user' | 'banking' | 'payroll' | 'public_health' | 'reviewer';
    requested_apps?: string[] | null;
    status: 'pending' | 'approved' | 'rejected';
    created_at: string;
    reviewed_at: string | null;
    reviewer_name: string | null;
    reviewer_email: string | null;
    review_comment: string | null;
}

const SIGNUP_ROLE_OPTIONS: { value: SignupRequest['requested_role']; label: string }[] = [
    { value: 'user', label: 'ABA / Forex TT' },
    { value: 'banking', label: 'Banking' },
    { value: 'payroll', label: 'Payroll' },
    { value: 'public_health', label: 'Health Program' },
    { value: 'reviewer', label: 'Reviewer (Treasury)' },
];

// What each role means to the person reading the user list.
const ACCOUNT_ROLE_LABELS: Record<string, string> = {
    user: 'Staff', banking: 'Banking', payroll: 'Payroll', public_health: 'Fit for Duty', reviewer: 'Reviewer', admin: 'Administrator',
};

function roleLabel(role: string): string {
    return SIGNUP_ROLE_OPTIONS.find((o) => o.value === role)?.label || role;
}

interface AdminAccount {
    id: string;
    email: string;
    display_name: string | null;
    role: 'user' | 'banking' | 'reviewer' | 'admin' | 'payroll' | 'public_health';
    account_type?: 'staff' | 'employee';
    status: 'active' | 'inactive';
    must_change_password: boolean;
    department_code: string | null;
    division_code: string | null;
    notify_on_submission: boolean | null;
    allowed_bank_presets: string[] | null;
    last_login_at: string | null;
    created_at: string;
    updated_at: string;
    permissions?: Record<string, boolean>;
    capabilities?: string[];
    /** Granted to this account itself, apart from anything its role or scoped access implies. */
    explicit_capabilities?: string[];
}

interface AdminArchiveEntry {
    code: string;
    stage: string;
    pd_number?: string | null;
    department_code?: string | null;
    submitted_email?: string | null;
    created_at: string;
    transactions?: {
        prepared_by?: string;
    } | null;
}

interface AdminArchivePage {
    items: AdminArchiveEntry[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
}

interface BlacklistEntry {
    id: number;
    bsb: string;
    account: string;
    all_accounts: boolean;
    label: string | null;
    notes: string | null;
    active: boolean;
    created_at?: string | null;
    updated_at?: string | null;
}

interface BlacklistFormState {
    id: number | null;
    bsb: string;
    account: string;
    allAccounts: boolean;
    label: string;
    notes: string;
    active: 'yes' | 'no';
}

interface TestingModeState {
    enabled: boolean;
    updated_at: string | null;
    set_by_name: string | null;
    set_by_email: string | null;
}

interface AccountFormState {
    id: string | null;
    email: string;
    display_name: string;
    role: AdminAccount['role'];
    account_type?: AdminAccount['account_type'];
    department_code: string;
    division_code: string;
    notify_on_submission: boolean;
    /** Only keys this form manages (the FOREX TT notice); the server merges them. */
    permissions: Record<string, boolean>;
    original_notify_forex: boolean;
    capabilities: string[];
    /** A preset id, or 'current' to keep what the account has. */
    access: string;
    hr_employee_id: string;
    original_hr_employee_id: string;
    link_reason: string;
}

interface CapabilityGroup {
    app: string;
    label: string;
    capabilities: { key: string; label: string }[];
}

interface HrEmployeeOption {
    id: string;
    display_name: string;
    department_code: string | null;
    reviewer_id: string | null;
}

const EMPTY_FORM: AccountFormState = {
    id: null,
    email: '',
    display_name: '',
    role: 'user',
    department_code: '',
    division_code: '00',
    notify_on_submission: false,
    permissions: {},
    original_notify_forex: false,
    capabilities: [],
    access: 'leave-staff',
    hr_employee_id: '',
    original_hr_employee_id: '',
    link_reason: '',
};

const ADMIN_ARCHIVE_LIMIT = 200;

const EMPTY_BLACKLIST_FORM: BlacklistFormState = {
    id: null,
    bsb: '',
    account: '',
    allAccounts: false,
    label: '',
    notes: '',
    active: 'yes',
};

const ADMIN_SECTIONS: { id: AdminSection; label: string }[] = [
    { id: 'signups', label: 'Signup Requests' },
    { id: 'accounts', label: 'User Management' },
    { id: 'profiles', label: 'Department Profiles' },
    { id: 'blacklist', label: 'Blacklist' },
    { id: 'archives', label: 'Archives' },
    { id: 'testing', label: 'Testing Mode' },
    { id: 'smtp', label: 'Email Settings' },
];

export function Admin() {
    const { user } = useAuth();
    const isAdmin = user?.role === 'admin';

    // Admin's panels had no URLs at all — they were component state, so a
    // reload always dropped you back on Signup Requests and no panel could be
    // linked to. They are routes now, like every other app's sections.
    useAppSections(isAdmin ? ADMIN_SECTIONS.map((s) => ({ to: `/admin/${s.id}`, label: s.label })) : []);

    if (!isAdmin) {
        return (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-6 text-amber-900">
                <h2 className="text-xl font-semibold">Admin access required</h2>
                <p className="mt-2 text-sm text-amber-800">
                    You need an administrator account to open the control panels. Please sign in with an admin user or contact Treasury support.
                </p>
            </div>
        );
    }

    return (
        <Routes>
            {/* Absolute: a relative target under the catch-all resolves beneath the bad address and loops. */}
            <Route index element={<Navigate to="/admin/signups" replace />} />
            <Route path="signups" element={<SignupRequestsPanel />} />
            <Route path="accounts" element={<UserManagementPanel />} />
            <Route path="profiles" element={<DepartmentProfilesPanel />} />
            <Route path="blacklist" element={<BlacklistPanel />} />
            <Route path="archives" element={<AdminArchivesPanel />} />
            <Route path="testing" element={<TestingModePanel />} />
            <Route path="smtp" element={<SmtpSettingsPanel />} />
            <Route path="*" element={<Navigate to="/admin/signups" replace />} />
        </Routes>
    );
}

function SignupRequestsPanel() {
    const [requests, setRequests] = useState<SignupRequest[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [actionId, setActionId] = useState<number | null>(null);
    const [roleOverrides, setRoleOverrides] = useState<Record<number, SignupRequest['requested_role']>>({});
    const { addToast } = useToast();
    const { prompt } = useConfirm();

    const refresh = async () => {
        setLoading(true);
        setError('');
        try {
            const data = await apiClient.get<SignupRequest[]>('/admin/signup-requests');
            setRequests(Array.isArray(data) ? data : []);
        } catch (err) {
            setError((err as Error)?.message || 'Unable to load signup requests.');
            setRequests([]);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        refresh();
    }, []);

    const pending = useMemo(() => requests.filter((r) => r.status === 'pending'), [requests]);
    const completed = useMemo(() => requests.filter((r) => r.status !== 'pending'), [requests]);
    const completedPages = usePagination(completed);

    const handleDecision = async (id: number, action: 'approve' | 'reject', role?: SignupRequest['requested_role']) => {
        let review_comment = '';
        if (action === 'reject') {
            const response = await prompt({
                title: 'Reject signup request',
                message: 'Provide a short reason for rejecting this request:',
                confirmLabel: 'Reject',
            });
            if (response === null) return;
            review_comment = response.trim();
            if (!review_comment) {
                addToast('Please include a short rejection reason before rejecting.', 'error');
                return;
            }
        } else {
            const response = await prompt({
                title: 'Approve signup request',
                message: 'Optional welcome note — leave it blank to approve without one.',
                required: false,
                confirmLabel: 'Approve',
            });
            if (response === null) return;
            review_comment = response.trim();
        }

        const payload: Record<string, unknown> = {};
        if (review_comment) payload.review_comment = review_comment;
        if (action === 'approve' && role) payload.role = role;

        setActionId(id);
        try {
            await apiClient.post(`/admin/signup-requests/${id}/${action}`, Object.keys(payload).length ? payload : undefined);
            addToast(`Request ${action === 'approve' ? 'approved' : 'rejected'}.`, 'success');
            await refresh();
        } catch (err) {
            addToast((err as Error)?.message || `Unable to ${action} request.`, 'error');
        } finally {
            setActionId(null);
        }
    };

    return (
        <section className="space-y-6">
            <div className="rounded-2xl bg-white p-6 shadow">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                        <h2 className="text-xl font-semibold text-gray-900">Pending signup requests</h2>
                        <p className="text-sm text-gray-500">{pending.length} awaiting approval</p>
                    </div>
                    <button
                        type="button"
                        onClick={refresh}
                        className="inline-flex items-center gap-2 rounded-full border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                    >
                        Refresh
                    </button>
                </div>
                {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
                <div className="mt-4 overflow-x-auto">
                    <table className="min-w-full divide-y divide-gray-200 text-sm">
                        <thead className="bg-gray-50 text-left text-xs font-semibold uppercase text-gray-600">
                            <tr>
                                <th className="px-3 py-2">Name</th>
                                <th className="px-3 py-2">Email</th>
                                <th className="px-3 py-2">Department</th>
                                <th className="px-3 py-2">App</th>
                                <th className="px-3 py-2 text-right">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                            {loading ? (
                                <tr>
                                    <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                                        Loading…
                                    </td>
                                </tr>
                            ) : pending.length === 0 ? (
                                <tr>
                                    <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                                        No pending signup requests.
                                    </td>
                                </tr>
                            ) : (
                                pending.map((req) => (
                                    <tr key={req.id}>
                                        <td className="px-3 py-2 font-medium text-gray-900">
                                            {req.name}
                                            {req.requested_apps?.length ? (
                                                <span className="mt-1 flex flex-wrap gap-1">
                                                    {req.requested_apps.map((app) => (
                                                        <span key={app} className="rounded bg-brand/10 px-1.5 py-0.5 text-xs font-medium text-brand">
                                                            {app}
                                                        </span>
                                                    ))}
                                                </span>
                                            ) : null}
                                        </td>
                                        <td className="px-3 py-2 text-gray-600">{req.email}</td>
                                        <td className="px-3 py-2 text-gray-600">{req.department_code || '—'}</td>
                                        <td className="px-3 py-2">
                                            <select
                                                value={roleOverrides[req.id] ?? req.requested_role}
                                                onChange={(e) => setRoleOverrides((prev) => ({ ...prev, [req.id]: e.target.value as SignupRequest['requested_role'] }))}
                                                className="rounded-md border border-gray-300 px-2 py-1 text-sm"
                                            >
                                                {SIGNUP_ROLE_OPTIONS.map((o) => (
                                                    <option key={o.value} value={o.value}>{o.label}</option>
                                                ))}
                                            </select>
                                        </td>
                                        <td className="px-3 py-2 text-right space-x-2">
                                            <button
                                                type="button"
                                                onClick={() => handleDecision(req.id, 'approve', roleOverrides[req.id] ?? req.requested_role)}
                                                disabled={actionId === req.id}
                                                className="rounded-full bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
                                            >
                                                Approve
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => handleDecision(req.id, 'reject')}
                                                disabled={actionId === req.id}
                                                className="rounded-full bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-60"
                                            >
                                                Reject
                                            </button>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            <div className="rounded-2xl bg-white p-6 shadow">
                <div className="flex flex-col gap-1">
                    <h2 className="text-lg font-semibold text-gray-900">Recently processed</h2>
                    <p className="text-sm text-gray-500">Latest approvals and rejections · scroll to review more than 10</p>
                </div>
                <div className="mt-4 overflow-x-auto">
                    <div className="max-h-[420px] overflow-y-auto">
                        <table className="min-w-full divide-y divide-gray-200 text-sm">
                            <thead className="bg-gray-50 text-left text-xs font-semibold uppercase text-gray-600">
                                <tr>
                                    <th className="px-3 py-2">Name</th>
                                    <th className="px-3 py-2">Status</th>
                                    <th className="px-3 py-2">App</th>
                                    <th className="px-3 py-2">Reviewer</th>
                                    <th className="px-3 py-2">Reviewed</th>
                                    <th className="px-3 py-2">Notes</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100">
                                {loading ? (
                                    <tr>
                                        <td colSpan={6} className="px-3 py-6 text-center text-gray-500">
                                            Loading…
                                        </td>
                                    </tr>
                                ) : completed.length === 0 ? (
                                    <tr>
                                        <td colSpan={6} className="px-3 py-6 text-center text-gray-500">
                                            No recent decisions yet.
                                        </td>
                                    </tr>
                                ) : (
                                    completedPages.pageRows.map((req) => (
                                        <tr key={req.id}>
                                            <td className="px-3 py-2 font-medium text-gray-900">
                                                <div>{req.name}</div>
                                                <div className="text-xs text-gray-500">{req.email}</div>
                                            </td>
                                            <td className="px-3 py-2">
                                                <span
                                                    className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                                                        req.status === 'approved'
                                                            ? 'bg-emerald-100 text-emerald-700'
                                                            : 'bg-rose-100 text-rose-700'
                                                    }`}
                                                >
                                                    {req.status}
                                                </span>
                                            </td>
                                            <td className="px-3 py-2 text-gray-600">{roleLabel(req.requested_role)}</td>
                                            <td className="px-3 py-2 text-gray-700">{req.reviewer_name || req.reviewer_email || '—'}</td>
                                            <td className="px-3 py-2 text-gray-600">
                                                {req.reviewed_at ? formatIsoDateTime(req.reviewed_at) : '—'}
                                            </td>
                                            <td className="px-3 py-2 text-gray-600">
                                                {req.review_comment ? req.review_comment : <span className="text-gray-400">—</span>}
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
                <Pager {...completedPages} />
            </div>
        </section>
    );
}



// Which app groups (from the capability catalogue) this account actually has
// a foothold in, with the specific capabilities granted in each — so the user
// list grows a badge per app instead of a bespoke column per app.
function accountAccessGroups(account: AdminAccount, capabilityGroups: CapabilityGroup[]) {
    const effective = new Set(account.capabilities || []);
    return capabilityGroups
        .map((group) => ({ ...group, granted: group.capabilities.filter((c) => effective.has(c.key)) }))
        .filter((group) => group.granted.length > 0);
}

function RowMenu({ children }: { children: ReactNode }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onClick = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener('mousedown', onClick);
        return () => document.removeEventListener('mousedown', onClick);
    }, [open]);

    return (
        <div className="relative inline-block text-left" ref={ref}>
            <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                className="rounded-md p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-700"
                aria-label="More actions"
            >
                <MoreVertical className="h-4 w-4" />
            </button>
            {open && (
                <div
                    className="absolute right-0 z-20 mt-1 w-48 overflow-hidden rounded-md border border-gray-200 bg-white py-1 shadow-lg"
                    onClick={() => setOpen(false)}
                >
                    {children}
                </div>
            )}
        </div>
    );
}

function RowMenuItem({ onClick, danger, icon, children }: { onClick: () => void; danger?: boolean; icon: ReactNode; children: ReactNode }) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm ${
                danger ? 'text-red-600 hover:bg-red-50' : 'text-gray-700 hover:bg-gray-50'
            }`}
        >
            {icon}
            {children}
        </button>
    );
}

function UserManagementPanel() {
    const { user: authUser, updateUser } = useAuth();
    const [accounts, setAccounts] = useState<AdminAccount[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [search, setSearch] = useState('');
    const [emailTarget, setEmailTarget] = useState<AdminAccount | null>(null);
    const [resetTarget, setResetTarget] = useState<AdminAccount | null>(null);
    const [appFilter, setAppFilter] = useState('all');
    const [form, setForm] = useState<AccountFormState>({ ...EMPTY_FORM });
    const [isEditing, setIsEditing] = useState(false);
    const [isFormOpen, setIsFormOpen] = useState(false);
    const [formError, setFormError] = useState('');
    const [saving, setSaving] = useState(false);
    const [tempPassword, setTempPassword] = useState<{ email: string; value: string } | null>(null);
    const formRef = useRef<HTMLFormElement | null>(null);
    const [capabilityGroups, setCapabilityGroups] = useState<CapabilityGroup[]>([]);
    // The server's list of what a leave-only account may hold; it refuses anything else.
    const [leaveOnlyKeys, setLeaveOnlyKeys] = useState<string[]>([]);
    const [hrEmployees, setHrEmployees] = useState<HrEmployeeOption[]>([]);
    const canLinkStaff = authUser?.permissions?.hr_admin === true;
    const { addToast } = useToast();
    const { confirm } = useConfirm();

    const refresh = async () => {
        setLoading(true);
        setError('');
        try {
            const data = await apiClient.get<AdminAccount[]>('/reviewers');
            setAccounts(Array.isArray(data) ? data : []);
        } catch (err) {
            setError((err as Error)?.message || 'Unable to load user accounts.');
            setAccounts([]);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        refresh();
    }, []);

    // Capability catalogue drives the checkboxes, so adding an app to the
    // catalogue surfaces it here without touching this component.
    useEffect(() => {
        apiClient
            .get<{ groups: CapabilityGroup[]; leave_only_capabilities?: string[] }>('/capability-catalogue')
            .then((data) => {
                setCapabilityGroups(data?.groups || []);
                setLeaveOnlyKeys(data?.leave_only_capabilities || []);
            })
            .catch(() => setCapabilityGroups([]));
    }, []);

    // Staff records HR created ahead of a login existing, so this account can
    // be linked to one instead of always waiting on its own first Leave visit.
    const loadHrEmployees = useCallback(async () => {
        const data = await apiClient.get<HrEmployeeOption[]>('/hr/employees');
        const employees = Array.isArray(data) ? data : [];
        setHrEmployees(employees);
        return employees;
    }, []);

    useEffect(() => {
        if (canLinkStaff) void loadHrEmployees().catch(() => setError('Unable to load staff login assignments.'));
    }, [loadHrEmployees, canLinkStaff]);

    const toggleCapability = (key: string, checked: boolean) => {
        setForm((prev) => ({
            ...prev,
            access: 'custom',
            capabilities: checked
                ? [...new Set([...prev.capabilities, key])]
                : prev.capabilities.filter((c) => c !== key),
        }));
    };

    const filteredAccounts = useMemo(() => {
        const term = search.trim().toLowerCase();
        return accounts.filter((account) => {
            if (appFilter !== 'all') {
                const effective = new Set(account.capabilities || []);
                const group = capabilityGroups.find((g) => g.app === appFilter);
                if (!group || !group.capabilities.some((c) => effective.has(c.key))) return false;
            }
            if (!term) return true;
            const haystack = [account.display_name, account.email, account.role]
                .map((part) => String(part || '').toLowerCase())
                .join(' ');
            return haystack.includes(term);
        });
    }, [accounts, search, appFilter, capabilityGroups]);
    const accountPages = usePagination(filteredAccounts, `${search}|${appFilter}`);

    const resetForm = () => {
        setForm({ ...EMPTY_FORM });
        setIsEditing(false);
        setFormError('');
    };

    const offeredKeys = useMemo(() => capabilityGroups.flatMap((g) => g.capabilities.map((c) => c.key)), [capabilityGroups]);

    // Access the account holds through Leave HR scopes rather than its own
    // ticks, named so the form does not look like the whole story.
    const scopedOnly = useMemo(() => {
        const account = form.id ? accounts.find((a) => a.id === form.id) : undefined;
        if (!account) return [];
        const explicit = new Set(account.explicit_capabilities ?? []);
        const labels = new Map<string, string>([
            ...capabilityGroups.flatMap((g) => g.capabilities.map((c) => [c.key, c.label] as const)),
            // Worked out from Leave settings, never ticked.
            ['hr_officer', 'HR officer (Leave settings → HR officers)'],
            ['hr_leave_approve', 'Leave approver (Leave settings → Organisation & approvers)'],
        ]);
        return (account.capabilities ?? []).filter((key) => !explicit.has(key) && labels.has(key)).map((key) => labels.get(key) as string);
    }, [form.id, accounts, capabilityGroups]);

    const applyPreset = (presetId: string) => {
        const preset = presetById(presetId);
        if (!preset) {
            const current = presetId === 'current' ? accounts.find((a) => a.id === form.id) : undefined;
            setForm((prev) => current ? {
                ...prev,
                access: 'current',
                role: current.role,
                capabilities: current.explicit_capabilities ?? [],
                notify_on_submission: current.notify_on_submission ?? prev.notify_on_submission,
            } : { ...prev, access: presetId });
            return;
        }
        setForm((prev) => ({
            ...prev,
            access: preset.id,
            role: preset.role,
            capabilities: presetCapabilities(preset, offeredKeys),
            notify_on_submission: ['reviewer', 'admin'].includes(preset.role) ? prev.notify_on_submission : false,
        }));
    };

    const openCreate = () => {
        resetForm();
        const preset = presetById(EMPTY_FORM.access);
        if (preset) {
            setForm({ ...EMPTY_FORM, role: preset.role, capabilities: presetCapabilities(preset, offeredKeys) });
        }
        setIsFormOpen(true);
    };

    const closeForm = () => {
        setIsFormOpen(false);
        resetForm();
    };

    const startEdit = async (account: AdminAccount) => {
        let employees = hrEmployees;
        if (canLinkStaff) {
            try { employees = await loadHrEmployees(); }
            catch (err) { addToast((err as Error).message || 'Unable to load staff assignments.', 'error'); return; }
        }
        const linkedId = employees.find((e) => e.reviewer_id === account.id)?.id || '';
        setForm({
            id: account.id,
            email: account.email,
            display_name: account.display_name || '',
            role: account.role,
            account_type: account.account_type,
            department_code: account.department_code || '',
            division_code: account.division_code || '00',
            notify_on_submission: account.notify_on_submission ?? (account.role === 'reviewer'),
            permissions: { notify_forex_tt_submissions: account.permissions?.notify_forex_tt_submissions === true },
            original_notify_forex: account.permissions?.notify_forex_tt_submissions === true,
            // Only what was granted to the account itself; sending back derived access would save it as chosen.
            capabilities: account.explicit_capabilities ?? [],
            access: 'current',
            hr_employee_id: linkedId,
            original_hr_employee_id: linkedId,
            link_reason: '',
        });
        setIsEditing(true);
        setFormError('');
        setIsFormOpen(true);
    };

    const handleStatusToggle = async (account: AdminAccount) => {
        const nextStatus = account.status === 'active' ? 'inactive' : 'active';
        try {
            await apiClient.put(`/reviewers/${account.id}`, { status: nextStatus });
            await refresh();
            addToast(`Account ${account.email} is now ${nextStatus}.`, 'success');
        } catch (err) {
            addToast((err as Error)?.message || 'Unable to update status.', 'error');
        }
    };

    const handleDelete = async (account: AdminAccount) => {
        const confirmed = await confirm({ message: `Delete ${account.email}? This cannot be undone.`, confirmLabel: 'Delete', tone: 'danger' });
        if (!confirmed) return;
        try {
            await apiClient.delete(`/reviewers/${account.id}`);
            if (isEditing && form.id === account.id) {
                closeForm();
            }
            await refresh();
            addToast(`Deleted account ${account.email}.`, 'success');
        } catch (err) {
            addToast((err as Error)?.message || 'Unable to delete account.', 'error');
        }
    };

    const handleFormSubmit = async (event: FormEvent) => {
        event.preventDefault();
        setFormError('');
        if (!form.email.trim() && !isEditing) {
            setFormError('Email is required.');
            return;
        }
        const trimmedDept = (form.department_code || '').trim();
        const trimmedDiv = (form.division_code || '').trim() || '00';
        if (form.role === 'user' && form.account_type !== 'employee') {
            if (!/^\d{2}$/.test(trimmedDept)) {
                setFormError('Users must have a two-digit Department Head code.');
                return;
            }
        } else if (trimmedDept && !/^\d{2}$/.test(trimmedDept)) {
            setFormError('Department codes must be two digits.');
            return;
        }
        if (trimmedDiv && !/^\d{2}$/.test(trimmedDiv)) {
            setFormError('Division code must be two digits or blank for 00.');
            return;
        }

        const body: Record<string, unknown> = {
            display_name: form.display_name?.trim() || null,
            role: form.role,
        };

        body.department_code = trimmedDept || null;
        body.division_code = trimmedDiv;

        if (form.role === 'reviewer' || form.role === 'admin') {
            body.notify_on_submission = form.notify_on_submission === true;
        } else {
            body.notify_on_submission = false;
        }

        // Only the FOREX TT notice is managed here, and only when it changed; the server merges it.
        const wantsForexNotice = ['reviewer', 'admin'].includes(form.role) && form.permissions.notify_forex_tt_submissions === true;
        if (wantsForexNotice !== form.original_notify_forex) body.permissions = { notify_forex_tt_submissions: wantsForexNotice };
        body.capabilities = form.capabilities;

        setSaving(true);
        try {
            let accountId = form.id;
            if (isEditing && form.id) {
                await apiClient.put(`/reviewers/${form.id}`, body);

                if (authUser && String(authUser.id) === form.id) {
                    updateUser({
                        display_name: (body.display_name as string | null) || undefined,
                        role: body.role as AdminAccount['role'],
                        department_code: (body.department_code as string | null) || undefined,
                        division_code: (body.division_code as string) || undefined,
                    });
                }
            } else {
                const created = await apiClient.post<{ reviewer: { id: string } }>('/reviewers', {
                    ...body,
                    email: form.email.trim().toLowerCase(),
                    send_email: false,
                });
                accountId = created.reviewer.id;
                // Keep a newly created account editable if its separate staff
                // assignment fails, so retrying cannot create another account.
                setForm(prev => ({ ...prev, id: accountId }));
                setIsEditing(true);
            }

            if (canLinkStaff && accountId && form.hr_employee_id !== form.original_hr_employee_id) {
                try {
                    await apiClient.put(`/hr/directory/accounts/${accountId}/employee-link`, {
                        employee_id: form.hr_employee_id || null,
                        expected_employee_id: form.original_hr_employee_id || null,
                        expected_reviewer_id: hrEmployees.find(e => e.id === form.hr_employee_id)?.reviewer_id || null,
                        reason: form.link_reason.trim(),
                    });
                } catch (err) {
                    throw new Error(`Account details saved, but staff assignment was not changed. ${(err as Error).message}`);
                }
                setForm(prev => ({ ...prev, original_hr_employee_id: form.hr_employee_id }));
                // The mapping is already committed; a refresh failure must not
                // tell the administrator that the assignment failed.
                await loadHrEmployees().catch(() => setError('Staff assignment saved. Refresh to reload staff records.'));
            }
            addToast('Account and staff assignment saved.', 'success');

            await refresh();
            closeForm();
        } catch (err) {
            setFormError((err as Error)?.message || 'Unable to save account.');
        } finally {
            setSaving(false);
        }
    };

    const canReceiveNotifications = form.role === 'reviewer' || form.role === 'admin';
    const requiresDepartment = form.role === 'user' && form.account_type !== 'employee';
    const selectedEmployee = hrEmployees.find(e => e.id === form.hr_employee_id);
    const displacedAccount = accounts.find(a => a.id === selectedEmployee?.reviewer_id);
    const linkChanged = form.hr_employee_id !== form.original_hr_employee_id;
    const [passwordCopied, setPasswordCopied] = useState(false);

    const copyTempPassword = async () => {
        if (!tempPassword) return;
        try {
            await navigator.clipboard.writeText(tempPassword.value);
            setPasswordCopied(true);
            setTimeout(() => setPasswordCopied(false), 1500);
        } catch {
            addToast('Could not copy automatically — select and copy manually.', 'error');
        }
    };

    return (
        <section className="space-y-6">
            <div className="app-panel space-y-4 p-6">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                        <h2 className="text-xl font-semibold text-gray-900">User list</h2>
                        <p className="text-sm text-gray-500">
                            {loading ? 'Loading…' : `${filteredAccounts.length} of ${accounts.length} accounts`}
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <input
                            type="search"
                            placeholder="Search name or email"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="rounded-full border border-gray-300 px-4 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                        <select
                            value={appFilter}
                            onChange={(e) => setAppFilter(e.target.value)}
                            className="rounded-full border border-gray-300 px-4 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        >
                            <option value="all">All app access</option>
                            {capabilityGroups.map((group) => (
                                <option key={group.app} value={group.app}>
                                    {group.label}
                                </option>
                            ))}
                        </select>
                        <button
                            type="button"
                            onClick={refresh}
                            className="rounded-full border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                        >
                            Refresh
                        </button>
                        <button
                            type="button"
                            onClick={openCreate}
                            className="flex items-center gap-1.5 rounded-full bg-amber-500 px-4 py-2 text-sm font-semibold text-white shadow hover:bg-amber-600"
                        >
                            <Plus className="h-4 w-4" />
                            Add user
                        </button>
                    </div>
                </div>
                {error && <p className="text-sm text-red-600">{error}</p>}
                <div className="rounded-xl border border-gray-100">
                    <div className="max-h-[560px] overflow-y-auto">
                        <table className="min-w-full divide-y divide-gray-200 text-sm">
                            <thead className="bg-gray-50 text-left text-xs font-semibold uppercase text-gray-600">
                                <tr>
                                    <th className="px-3 py-2">User</th>
                                    <th className="px-3 py-2">Access</th>
                                    <th className="px-3 py-2">Status</th>
                                    <th className="px-3 py-2">Last sign-in</th>
                                    <th className="px-3 py-2 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100 bg-white">
                                {loading ? (
                                    <tr>
                                        <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                                            Loading…
                                        </td>
                                    </tr>
                                ) : filteredAccounts.length === 0 ? (
                                    <tr>
                                        <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                                            No accounts match the current filters.
                                        </td>
                                    </tr>
                                ) : (
                                    accountPages.pageRows.map((account) => {
                                        const accessGroups = accountAccessGroups(account, capabilityGroups);
                                        return (
                                            <tr key={account.id}>
                                                <td className="px-3 py-2">
                                                    <div className="font-semibold text-gray-900">{account.display_name || '—'}</div>
                                                    <div className="text-xs text-gray-500">{account.email}</div>
                                                    <div className="text-xs text-gray-400">{ACCOUNT_ROLE_LABELS[account.role] || account.role}{account.department_code ? ` · Dept ${account.department_code}` : ''}</div>
                                                </td>
                                                <td className="px-3 py-2">
                                                    <div className="flex max-w-xs flex-wrap gap-1">
                                                        {account.role === 'admin' && (
                                                            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">Administrator</span>
                                                        )}
                                                        {accessGroups.length === 0 ? (
                                                            account.role !== 'admin' && <span className="text-xs text-gray-400">No app access</span>
                                                        ) : (
                                                            accessGroups.map((group) => {
                                                                const detail = group.granted.map((c) => c.label);
                                                                if (group.app === 'aba' && account.allowed_bank_presets?.length) {
                                                                    detail.push(`Banks: ${account.allowed_bank_presets.join(', ')}`);
                                                                }
                                                                return (
                                                                    <span
                                                                        key={group.app}
                                                                        title={detail.join(' · ')}
                                                                        className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700"
                                                                    >
                                                                        {group.label}
                                                                    </span>
                                                                );
                                                            })
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-3 py-2">
                                                    <span
                                                        className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                                                            account.status === 'active'
                                                                ? 'bg-emerald-100 text-emerald-700'
                                                                : 'bg-gray-200 text-gray-700'
                                                        }`}
                                                    >
                                                        {account.status}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-2 text-gray-600">
                                                    {account.last_login_at ? formatIsoDateTime(account.last_login_at) : 'Never'}
                                                </td>
                                                <td className="px-3 py-2 text-right">
                                                    <div className="inline-flex items-center justify-end gap-1">
                                                        <button
                                                            type="button"
                                                            onClick={() => startEdit(account)}
                                                            title="Edit user"
                                                            className="rounded-md p-1.5 text-gray-500 hover:bg-gray-100 hover:text-amber-600"
                                                        >
                                                            <Pencil className="h-4 w-4" />
                                                        </button>
                                                        <RowMenu>
                                                            <RowMenuItem icon={<Mail className="h-4 w-4" />} onClick={() => setEmailTarget(account)}>
                                                                Change email…
                                                            </RowMenuItem>
                                                            <RowMenuItem icon={<KeyRound className="h-4 w-4" />} onClick={() => setResetTarget(account)}>
                                                                Reset password…
                                                            </RowMenuItem>
                                                            <RowMenuItem icon={<Power className="h-4 w-4" />} onClick={() => handleStatusToggle(account)}>
                                                                {account.status === 'active' ? 'Deactivate' : 'Activate'}
                                                            </RowMenuItem>
                                                            <div className="my-1 border-t border-gray-100" />
                                                            <RowMenuItem icon={<Trash2 className="h-4 w-4" />} danger onClick={() => handleDelete(account)}>
                                                                Delete
                                                            </RowMenuItem>
                                                        </RowMenu>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
                <Pager {...accountPages} />
            </div>

            {isFormOpen && (
                <Modal
                    title={isEditing ? 'Edit user' : 'Add user'}
                    description={isEditing
                        ? 'Change who they are and what they can open.'
                        : 'Pick the job this person does. You can fine-tune their access afterwards.'}
                    onClose={closeForm}
                    closeDisabled={saving}
                    size="2xl"
                >
                        <form ref={formRef} onSubmit={handleFormSubmit} className="space-y-5">
                    <div className="grid gap-4 md:grid-cols-2">
                        <label className="text-sm font-medium text-gray-700">
                            Display name
                            <input
                                type="text"
                                value={form.display_name || ''}
                                onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                            />
                        </label>
                        <div className="text-sm font-medium text-gray-700">
                            Email
                            {isEditing ? (
                                <div className="mt-1 flex items-center gap-2">
                                    <span className="min-w-0 flex-1 truncate rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm font-normal text-gray-700">{form.email}</span>
                                    <button
                                        type="button"
                                        onClick={() => { const current = accounts.find((a) => a.id === form.id); if (current) setEmailTarget(current); }}
                                        className="shrink-0 rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                                    >
                                        Change…
                                    </button>
                                </div>
                            ) : (
                                <input
                                    type="email"
                                    required
                                    value={form.email}
                                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                                    className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                />
                            )}
                        </div>
                    </div>

                    <div className="space-y-1.5">
                        <label className="block text-sm font-medium text-gray-700">
                            Access
                            <select
                                value={form.access}
                                onChange={(e) => applyPreset(e.target.value)}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                            >
                                {isEditing && <option value="current">Keep current access</option>}
                                {form.access === 'custom' && <option value="custom">Custom (set under Advanced access)</option>}
                                {ACCESS_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
                            </select>
                        </label>
                        <p className="text-xs text-gray-500">
                            {presetById(form.access)?.description
                                || (form.access === 'custom' ? 'A custom combination chosen under Advanced access.' : 'Their access stays as it is. Pick a job to replace it, or adjust it under Advanced access.')}
                        </p>
                        {isEditing && presetById(form.access) && (
                            <p className="text-xs text-amber-700">This replaces their current access when you save.</p>
                        )}
                    </div>

                    {requiresDepartment && (
                        <label className="block text-sm font-medium text-gray-700">
                            Department head code (required)
                            <input
                                type="text"
                                value={form.department_code || ''}
                                onChange={(e) => setForm({ ...form, department_code: e.target.value })}
                                maxLength={2}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                placeholder="e.g. 12"
                            />
                            <p className="mt-1 text-xs font-normal text-gray-500">Two digits. Used to pre-fill batch submissions and FOREX TT requests.</p>
                        </label>
                    )}

                    {canLinkStaff && <><label className="block text-sm font-medium text-gray-700">
                        Leave staff record (optional)
                        <select
                            value={form.hr_employee_id}
                            onChange={(e) => setForm({ ...form, hr_employee_id: e.target.value })}
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        >
                            <option value="">— No staff record linked —</option>
                            {hrEmployees.map((employee) => (
                                <option key={employee.id} value={employee.id}>
                                    {employee.display_name}{employee.department_code ? ` (Dept ${employee.department_code})` : ''}{employee.reviewer_id && employee.reviewer_id !== form.id ? ' · Linked to another login' : ''}
                                </option>
                            ))}
                        </select>
                        <p className="mt-1 text-xs text-gray-500">
                            Link this login to a verified employee. Choosing no staff record removes its current link.
                            Leave history and balances stay with the employee. Affected users must sign in again.
                        </p>
                    </label>
                    {linkChanged && <>
                        <p className="text-sm text-amber-900">{selectedEmployee?.reviewer_id && selectedEmployee.reviewer_id !== form.id ? `This will replace ${displacedAccount?.email || 'the current login'} on ${selectedEmployee.display_name}. ` : ''}{form.original_hr_employee_id ? 'The login will be removed from its previous employee record. ' : ''}Verify the person and login before saving.</p>
                        <label className="block text-sm font-medium text-gray-700">Reason for staff login change (optional)
                            <textarea maxLength={1000} value={form.link_reason} onChange={e => setForm({ ...form, link_reason: e.target.value })} className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"/>
                        </label>
                    </>}</>}
                    {!canLinkStaff && <p className="text-sm text-gray-500">Central HR permission is required to change staff login assignments.</p>}

                    <details className="rounded-lg border border-gray-200 p-3">
                        <summary className="cursor-pointer text-sm font-semibold text-gray-800">Advanced access</summary>
                        <div className="mt-3 space-y-4">
                            <div className="grid gap-4 md:grid-cols-2">
                                <label className="text-sm font-medium text-gray-700">
                                    Role
                                    <select
                                        value={form.role}
                                        onChange={(e) => {
                                            const nextRole = e.target.value as AdminAccount['role'];
                                            setForm({
                                                ...form,
                                                role: nextRole,
                                                access: 'custom',
                                                notify_on_submission: nextRole === 'reviewer' || nextRole === 'admin' ? form.notify_on_submission : false,
                                            });
                                        }}
                                        className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                    >
                                        <option value="user">User</option>
                                        <option value="banking">Banking</option>
                                        <option value="payroll">Payroll</option>
                                        <option value="public_health">Fit for Duty</option>
                                        <option value="reviewer">Reviewer</option>
                                        <option value="admin">Admin</option>
                                    </select>
                                    <p className="mt-1 text-xs font-normal text-gray-500">Decides which screens open. Choosing a job above sets this for you.</p>
                                </label>
                                <label className="text-sm font-medium text-gray-700">
                                    Division code (optional)
                                    <input
                                        type="text"
                                        value={form.division_code || ''}
                                        onChange={(e) => setForm({ ...form, division_code: e.target.value })}
                                        maxLength={2}
                                        className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                        placeholder="e.g. 01, blank = 00"
                                    />
                                    <p className="mt-1 text-xs font-normal text-gray-500">Defaults to 00. Picks bank account presets via Department Profiles.</p>
                                </label>
                                {!requiresDepartment && (
                                    <label className="text-sm font-medium text-gray-700">
                                        Department head code (optional)
                                        <input
                                            type="text"
                                            value={form.department_code || ''}
                                            onChange={(e) => setForm({ ...form, department_code: e.target.value })}
                                            maxLength={2}
                                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                            placeholder="e.g. 12"
                                        />
                                    </label>
                                )}
                            </div>

                            <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3">
                                <p className="text-sm font-medium text-gray-800">Email notifications</p>
                                {!canReceiveNotifications && (
                                    <p className="text-xs text-gray-500">Only reviewers and administrators receive review emails.</p>
                                )}
                                <label className={`flex items-center gap-2 text-sm text-gray-700 ${!canReceiveNotifications ? 'opacity-60' : ''}`}>
                                    <input
                                        type="checkbox"
                                        checked={Boolean(form.notify_on_submission)}
                                        onChange={(e) => setForm({ ...form, notify_on_submission: e.target.checked })}
                                        disabled={!canReceiveNotifications}
                                    />
                                    Email me when Fit for Duty batches need review
                                </label>
                                <label className={`flex items-center gap-2 text-sm text-gray-700 ${!canReceiveNotifications ? 'opacity-60' : ''}`}>
                                    <input
                                        type="checkbox"
                                        checked={Boolean(form.permissions.notify_forex_tt_submissions)}
                                        onChange={(e) => setForm({
                                            ...form,
                                            permissions: { ...form.permissions, notify_forex_tt_submissions: e.target.checked },
                                        })}
                                        disabled={!canReceiveNotifications}
                                    />
                                    Email me about new FOREX TT requests
                                </label>
                            </div>

                            <div className="space-y-3">
                                <p className="text-xs text-gray-500">
                                    Tick everything this person does, in any combination. Choosing a job above fills these in.
                                    These ticks are all of their access: a role adds nothing on top. Leave approvers and
                                    departmental HR officers are not ticks: they are set in the Leave app's settings.
                                </p>
                                {form.role === 'admin' && (
                                    <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
                                        The Administrator role manages accounts and settings. Leave administration and every
                                        app still need their own ticks below, and can be removed.
                                    </p>
                                )}
                                {form.account_type === 'employee' && (
                                    <p className="text-xs text-gray-600">
                                        This is a leave-only account, so it can hold Leave access only. Central HR
                                        administration and other apps need a staff account.
                                    </p>
                                )}
                                <div className="grid gap-3 sm:grid-cols-2">
                                    {(form.account_type === 'employee'
                                        ? capabilityGroups
                                            .map((group) => ({ ...group, capabilities: group.capabilities.filter((c) => leaveOnlyKeys.includes(c.key)) }))
                                            .filter((group) => group.capabilities.length)
                                        : capabilityGroups).map((group) => (
                                        <div key={group.app} className="rounded-md border border-gray-200 bg-white p-3">
                                            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{group.label}</p>
                                            <div className="space-y-1.5">
                                                {group.capabilities.map((capability) => (
                                                    <label key={capability.key} className="flex items-start gap-2 text-sm text-gray-700">
                                                        <input
                                                            type="checkbox"
                                                            className="mt-0.5"
                                                            checked={form.capabilities.includes(capability.key)}
                                                            onChange={(e) => toggleCapability(capability.key, e.target.checked)}
                                                        />
                                                        <span>{capability.label}</span>
                                                    </label>
                                                ))}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                                {scopedOnly.length > 0 && (
                                    <p className="text-xs text-gray-600">
                                        Also held through Leave settings: {scopedOnly.join(', ')}. Change those in
                                        the Leave app's settings, not here.
                                    </p>
                                )}
                                {!capabilityGroups.length && (
                                    <p className="text-sm text-gray-500">Capability catalogue unavailable.</p>
                                )}
                            </div>
                        </div>
                    </details>

                    {formError && <p role="alert" className="text-sm text-red-600">{formError}</p>}

                    <ModalActions>
                        <Button variant="secondary" onClick={closeForm} disabled={saving}>Cancel</Button>
                        <Button type="submit" loading={saving}>
                            {saving ? 'Saving…' : isEditing ? 'Save changes' : 'Create user'}
                        </Button>
                    </ModalActions>
                        </form>
                </Modal>
            )}

            {emailTarget && (
                <ChangeEmailDialog
                    account={emailTarget}
                    isSelf={String(authUser?.id) === emailTarget.id}
                    onClose={() => setEmailTarget(null)}
                    onChanged={(email) => {
                        setEmailTarget(null);
                        if (isEditing && form.id === emailTarget.id) closeForm();
                        addToast(`Sign-in email changed to ${email}.`, 'success');
                        void refresh();
                    }}
                />
            )}

            {resetTarget && (
                <ResetPasswordDialog
                    account={resetTarget}
                    onClose={() => setResetTarget(null)}
                    onTemporaryPassword={(value) => {
                        // A one-shot credential needs a dialog the admin controls closing
                        // themselves, not a toast that vanishes before they can copy it.
                        setTempPassword({ email: resetTarget.email, value });
                        setResetTarget(null);
                    }}
                    onEmailed={(email) => {
                        setResetTarget(null);
                        addToast(`Reset link sent to ${email}.`, 'success');
                    }}
                />
            )}

            {tempPassword && (
                <Modal
                    title="Temporary password"
                    description={`For ${tempPassword.email}. They must change it on next login. This won't be shown again, so copy it now.`}
                    onClose={() => setTempPassword(null)}
                    size="sm"
                >
                        <div className="flex items-center gap-2 rounded-md border border-gray-300 bg-gray-50 px-3 py-2">
                            <code className="flex-1 select-all font-mono text-sm text-gray-900">{tempPassword.value}</code>
                            <button
                                type="button"
                                onClick={copyTempPassword}
                                className="rounded-md p-1.5 text-gray-500 hover:bg-gray-200 hover:text-gray-700"
                                aria-label="Copy temporary password"
                            >
                                {passwordCopied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
                            </button>
                        </div>
                        <ModalActions>
                            <Button onClick={() => setTempPassword(null)}>Done</Button>
                        </ModalActions>
                </Modal>
            )}
        </section>
    );
}

interface DepartmentProfile {
    id: string;
    department_code: string;
    division_code: string;
    name: string;
    allowed_bank_presets: string[];
    created_at: string;
    updated_at: string;
}

const EMPTY_PROFILE: Omit<DepartmentProfile, 'id' | 'created_at' | 'updated_at'> = {
    department_code: '',
    division_code: '00',
    name: '',
    allowed_bank_presets: ['CBA-RON'],
};

function DepartmentProfilesPanel() {
    const [profiles, setProfiles] = useState<DepartmentProfile[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [form, setForm] = useState({ ...EMPTY_PROFILE });
    const [editingId, setEditingId] = useState<string | null>(null);
    const [formError, setFormError] = useState('');
    const [formSuccess, setFormSuccess] = useState('');
    const [saving, setSaving] = useState(false);
    const { addToast } = useToast();
    const { confirm } = useConfirm();

    const refresh = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const data = await apiClient.get<DepartmentProfile[]>('/department-profiles');
            setProfiles(Array.isArray(data) ? data : []);
        } catch (err) {
            setError((err as Error)?.message || 'Unable to load department profiles.');
            setProfiles([]);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        refresh();
    }, [refresh]);

    const resetForm = () => {
        setForm({ ...EMPTY_PROFILE });
        setEditingId(null);
        setFormError('');
        setFormSuccess('');
    };

    const startEdit = (profile: DepartmentProfile) => {
        setForm({
            department_code: profile.department_code,
            division_code: profile.division_code || '00',
            name: profile.name,
            allowed_bank_presets: [...(profile.allowed_bank_presets || [])],
        });
        setEditingId(profile.id);
        setFormError('');
        setFormSuccess('');
    };

    const togglePreset = (key: string) => {
        setForm((prev) => {
            const current = new Set(prev.allowed_bank_presets);
            if (current.has(key)) {
                if (current.size > 1) current.delete(key);
            } else {
                current.add(key);
            }
            return { ...prev, allowed_bank_presets: Array.from(current) };
        });
    };

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault();
        setFormError('');
        setFormSuccess('');
        const dept = (form.department_code || '').trim();
        const div = (form.division_code || '').trim() || '00';
        const name = (form.name || '').trim();
        if (!/^\d{2}$/.test(dept)) {
            setFormError('Department code must be two digits.');
            return;
        }
        if (!/^\d{2}$/.test(div)) {
            setFormError('Division code must be two digits.');
            return;
        }
        if (!name) {
            setFormError('Profile name is required.');
            return;
        }
        if (!form.allowed_bank_presets.length) {
            setFormError('Select at least one allowed bank account preset.');
            return;
        }
        const payload = {
            department_code: dept,
            division_code: div,
            name,
            allowed_bank_presets: form.allowed_bank_presets,
        };
        setSaving(true);
        try {
            if (editingId) {
                await apiClient.put(`/department-profiles/${editingId}`, payload);
                setFormSuccess('Department profile updated.');
            } else {
                await apiClient.post('/department-profiles', payload);
                setFormSuccess('Department profile created.');
            }
            resetForm();
            await refresh();
        } catch (err) {
            setFormError((err as Error)?.message || 'Unable to save profile.');
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (profile: DepartmentProfile) => {
        const confirmed = await confirm({
            message: `Delete profile for department ${profile.department_code} / division ${profile.division_code || '00'}?`,
            confirmLabel: 'Delete',
            tone: 'danger',
        });
        if (!confirmed) return;
        try {
            await apiClient.delete(`/department-profiles/${profile.id}`);
            if (editingId === profile.id) resetForm();
            await refresh();
            addToast('Department profile deleted.', 'success');
        } catch (err) {
            addToast((err as Error)?.message || 'Unable to delete profile.', 'error');
        }
    };

    return (
        <section className="space-y-6">
            <div className="rounded-2xl bg-white p-6 shadow space-y-4">
                <div>
                    <h2 className="text-xl font-semibold text-gray-900">Department Profiles</h2>
                    <p className="text-sm text-gray-500">
                        Map each department (and optional division) to the bank account presets its users may select.
                        Unconfigured dept/div pairs fall back to CBA-RON.
                    </p>
                </div>
                <form onSubmit={handleSubmit} className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-3">
                        <label className="text-sm font-medium text-gray-700">
                            Department code
                            <input
                                type="text"
                                value={form.department_code}
                                onChange={(e) => setForm({ ...form, department_code: e.target.value })}
                                maxLength={2}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                                placeholder="e.g. 12"
                            />
                        </label>
                        <label className="text-sm font-medium text-gray-700">
                            Division code
                            <input
                                type="text"
                                value={form.division_code}
                                onChange={(e) => setForm({ ...form, division_code: e.target.value })}
                                maxLength={2}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                                placeholder="blank = 00"
                            />
                        </label>
                        <label className="text-sm font-medium text-gray-700">
                            Profile name
                            <input
                                type="text"
                                value={form.name}
                                onChange={(e) => setForm({ ...form, name: e.target.value })}
                                maxLength={200}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                                placeholder="e.g. Treasury - Revenue"
                            />
                        </label>
                    </div>
                    <div>
                        <span className="text-sm font-medium text-gray-700">Allowed bank account presets</span>
                        <div className="mt-2 grid gap-2 sm:grid-cols-2 md:grid-cols-3">
                            {HEADER_PRESET_KEYS.map((key) => (
                                <label key={key} className="inline-flex items-center gap-2 text-sm text-gray-700">
                                    <input
                                        type="checkbox"
                                        checked={form.allowed_bank_presets.includes(key)}
                                        onChange={() => togglePreset(key)}
                                    />
                                    {key}
                                </label>
                            ))}
                        </div>
                    </div>
                    {formError && <p className="text-sm text-red-600">{formError}</p>}
                    {formSuccess && <p className="text-sm text-green-600">{formSuccess}</p>}
                    <div className="flex flex-wrap gap-3">
                        <button
                            type="submit"
                            disabled={saving}
                            className="rounded-full bg-amber-500 px-6 py-2 text-sm font-semibold text-white shadow hover:bg-amber-600 disabled:opacity-60"
                        >
                            {saving ? 'Saving…' : editingId ? 'Update profile' : 'Create profile'}
                        </button>
                        {editingId && (
                            <button
                                type="button"
                                onClick={resetForm}
                                className="rounded-full border border-gray-300 px-6 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                            >
                                Cancel
                            </button>
                        )}
                    </div>
                </form>
            </div>

            <div className="rounded-2xl bg-white p-6 shadow space-y-4">
                <h3 className="text-xl font-semibold text-gray-900">Configured profiles</h3>
                {error && <p className="text-sm text-red-600">{error}</p>}
                <div className="overflow-hidden rounded-xl border border-gray-100">
                    <div className="max-h-[520px] overflow-y-auto">
                        <table className="min-w-full divide-y divide-gray-200 text-sm">
                            <thead className="bg-gray-50 text-left text-xs font-semibold uppercase text-gray-600">
                                <tr>
                                    <th className="px-3 py-2">Dept / Div</th>
                                    <th className="px-3 py-2">Name</th>
                                    <th className="px-3 py-2">Allowed presets</th>
                                    <th className="px-3 py-2 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100 bg-white">
                                {loading ? (
                                    <tr>
                                        <td colSpan={4} className="px-3 py-6 text-center text-gray-500">Loading profiles…</td>
                                    </tr>
                                ) : profiles.length === 0 ? (
                                    <tr>
                                        <td colSpan={4} className="px-3 py-6 text-center text-gray-500">
                                            No department profiles configured. All users will fall back to CBA-RON.
                                        </td>
                                    </tr>
                                ) : (
                                    profiles.map((profile) => (
                                        <tr key={profile.id}>
                                            <td className="px-3 py-2 font-mono text-gray-700">
                                                {profile.department_code} / {profile.division_code || '00'}
                                            </td>
                                            <td className="px-3 py-2">{profile.name}</td>
                                            <td className="px-3 py-2 text-gray-700">{(profile.allowed_bank_presets || []).join(', ')}</td>
                                            <td className="px-3 py-2 text-right space-x-2">
                                                <button
                                                    type="button"
                                                    onClick={() => startEdit(profile)}
                                                    className="text-xs text-amber-600 hover:text-amber-800"
                                                >
                                                    Edit
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleDelete(profile)}
                                                    className="text-xs text-red-600 hover:text-red-800"
                                                >
                                                    Delete
                                                </button>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </section>
    );
}

function AdminArchivesPanel() {
    const [archives, setArchives] = useState<AdminArchiveEntry[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [searchTerm, setSearchTerm] = useState('');
    const [showFullArchive, setShowFullArchive] = useState(false);
    const [archiveOffset, setArchiveOffset] = useState(0);
    const [archiveTotal, setArchiveTotal] = useState(0);
    const [archiveHasMore, setArchiveHasMore] = useState(false);
    const { addToast } = useToast();
    const [deleteTarget, setDeleteTarget] = useState<AdminArchiveEntry | null>(null);
    const [deleteLoading, setDeleteLoading] = useState(false);
    const [deleteError, setDeleteError] = useState('');

    const fetchArchives = useCallback(async (full: boolean, offset = 0, search = '') => {
        setLoading(true);
        setError('');
        try {
            const params = new URLSearchParams({
                meta: '1',
                limit: String(ADMIN_ARCHIVE_LIMIT),
                offset: String(offset),
            });
            if (full) params.set('scope', 'all');
            if (search.trim()) params.set('search', search.trim());
            const data = await apiClient.get<AdminArchivePage>(`/archives?${params.toString()}`);
            setArchives(Array.isArray(data.items) ? data.items : []);
            setArchiveTotal(data.total || 0);
            setArchiveHasMore(Boolean(data.hasMore));
        } catch (err) {
            setError((err as Error)?.message || 'Unable to load archives.');
            setArchives([]);
            setArchiveTotal(0);
            setArchiveHasMore(false);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const timeout = window.setTimeout(() => {
            fetchArchives(showFullArchive, archiveOffset, searchTerm);
        }, 250);
        return () => window.clearTimeout(timeout);
    }, [archiveOffset, fetchArchives, searchTerm, showFullArchive]);

    useEffect(() => {
        setArchiveOffset(0);
    }, [searchTerm, showFullArchive]);

    const filteredArchives = archives;

    const archiveStats = useMemo(() => {
        const stats = {
            total: filteredArchives.length,
            submitted: 0,
            approved: 0,
            rejected: 0,
        };
        filteredArchives.forEach((archive) => {
            const stage = (archive.stage || '').toLowerCase();
            if (stage in stats) {
                stats[stage as keyof typeof stats] += 1;
            }
        });
        return stats;
    }, [filteredArchives]);

    const scopeHint = useMemo(() => {
        const scope = showFullArchive ? 'Scope: full archive' : 'Scope: recent';
        const filterSuffix = searchTerm.trim() ? ' • filters applied' : '';
        return `${scope}${filterSuffix} • ${archiveTotal.toLocaleString()} total`;
    }, [archiveTotal, showFullArchive, searchTerm]);

    const startDelete = (entry: AdminArchiveEntry) => {
        setDeleteTarget(entry);
        setDeleteError('');
    };

    const closeDeleteModal = () => {
        if (deleteLoading) return;
        setDeleteTarget(null);
        setDeleteError('');
    };

    const confirmDelete = async () => {
        if (!deleteTarget) return;
        setDeleteLoading(true);
        setDeleteError('');
        try {
            await apiClient.delete(`/batches/${encodeURIComponent(deleteTarget.code)}`);
            addToast(`Batch ${formatBatchCode(deleteTarget.code)} deleted.`, 'success');
            setDeleteTarget(null);
            await fetchArchives(showFullArchive, archiveOffset, searchTerm);
        } catch (err) {
            setDeleteError((err as Error)?.message || 'Unable to delete batch.');
        } finally {
            setDeleteLoading(false);
        }
    };

    return (
        <section className="space-y-6">
            <div className="rounded-2xl bg-white p-6 shadow space-y-4">
                <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                    <div>
                        <p className="text-sm text-gray-500">Archive oversight</p>
                        <h2 className="text-2xl font-semibold text-gray-900">Batch archives</h2>
                        <p className="text-sm text-gray-600">View and hand off any batch in the system.</p>
                    </div>
                </div>
                <div className="flex flex-wrap gap-2">
                    <label className="relative">
                        <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                        <input
                            type="search"
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            placeholder="Search code or PD#"
                            className="rounded-lg border border-gray-300 py-2 pl-9 pr-3 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </label>
                    <button
                        type="button"
                        onClick={() => setShowFullArchive((prev) => !prev)}
                        className="toolbar-button"
                    >
                        {showFullArchive ? 'Show recent only' : 'Load full archive'}
                    </button>
                    <button
                        type="button"
                        onClick={() => fetchArchives(showFullArchive, archiveOffset, searchTerm)}
                        className="toolbar-button"
                    >
                        <Icon name="refresh" />
                        Refresh
                    </button>
                </div>
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                    <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4 shadow-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Total batches</p>
                        <p className="mt-1 text-3xl font-semibold text-gray-900">{archiveStats.total.toLocaleString()}</p>
                        <p className="text-xs text-gray-500">{scopeHint}</p>
                    </div>
                    <div className="rounded-2xl border border-blue-100 bg-blue-50 p-4 shadow-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-blue-700">Submitted</p>
                        <p className="mt-1 text-3xl font-semibold text-blue-900">{archiveStats.submitted.toLocaleString()}</p>
                        <p className="text-xs text-blue-700">Current view</p>
                    </div>
                    <div className="rounded-2xl border border-emerald-100 bg-emerald-50 p-4 shadow-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">Approved</p>
                        <p className="mt-1 text-3xl font-semibold text-emerald-900">{archiveStats.approved.toLocaleString()}</p>
                        <p className="text-xs text-emerald-700">Current view</p>
                    </div>
                    <div className="rounded-2xl border border-rose-100 bg-rose-50 p-4 shadow-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-rose-700">Rejected</p>
                        <p className="mt-1 text-3xl font-semibold text-rose-900">{archiveStats.rejected.toLocaleString()}</p>
                        <p className="text-xs text-rose-700">Current view</p>
                    </div>
                </div>
                {error && <p className="text-sm text-red-600">{error}</p>}
                <div className="data-table-wrap">
                    <div className="data-table-scroll max-h-[520px]">
                        <table className="data-table">
                            <thead>
                                <tr>
                                    <th className="px-3 py-2">Code</th>
                                    <th className="px-3 py-2">Stage</th>
                                    <th className="px-3 py-2">PD#</th>
                                    <th className="px-3 py-2">Department</th>
                                    <th className="px-3 py-2">Submitted</th>
                                    <th className="px-3 py-2">Prepared by</th>
                                    <th className="px-3 py-2 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {loading ? (
                                    <tr>
                                        <td colSpan={7}>
                                            <LoadingState label="Loading archives…" />
                                        </td>
                                    </tr>
                                ) : filteredArchives.length === 0 ? (
                                    <tr>
                                        <td colSpan={7}>
                                            <EmptyState
                                                title="No archives match your search."
                                                detail="Try a different code, PD number, department, or submitter."
                                            />
                                        </td>
                                    </tr>
                                ) : (
                                    filteredArchives.map((archive) => {
                                        const badge = getBatchStageBadgeClasses(archive.stage);
                                        return (
                                            <tr key={archive.code}>
                                                <td className="px-3 py-2 font-mono text-amber-600">{formatBatchCode(archive.code)}</td>
                                                <td className="px-3 py-2">
                                                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${badge}`}>
                                                        {STAGE_META[archive.stage as keyof typeof STAGE_META]?.label || archive.stage}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-2">{archive.pd_number ? formatPdNumber(archive.pd_number) : '—'}</td>
                                                <td className="px-3 py-2">{archive.department_code || '—'}</td>
                                                <td className="px-3 py-2 text-sm text-gray-500">{formatIsoDateTime(archive.created_at)}</td>
                                                <td className="px-3 py-2 text-sm text-gray-600">{archive.transactions?.prepared_by || '—'}</td>
                                                <td className="px-3 py-2 text-right">
                                                    <button
                                                        type="button"
                                                        onClick={() => startDelete(archive)}
                                                        className="icon-button ml-auto text-rose-600 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                                                        title="Delete archive"
                                                        aria-label={`Delete ${formatBatchCode(archive.code)}`}
                                                    >
                                                        <Icon name="trash" />
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
                <div className="flex flex-col gap-2 text-sm text-gray-600 sm:flex-row sm:items-center sm:justify-between">
                    <span>
                        Showing {archiveTotal === 0 ? 0 : archiveOffset + 1}-{archiveOffset + archives.length} of {archiveTotal}
                    </span>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => setArchiveOffset((prev) => Math.max(0, prev - ADMIN_ARCHIVE_LIMIT))}
                            disabled={archiveOffset === 0 || loading}
                            className="toolbar-button"
                        >
                            <Icon name="chevronLeft" />
                            Previous
                        </button>
                        <button
                            type="button"
                            onClick={() => setArchiveOffset((prev) => prev + ADMIN_ARCHIVE_LIMIT)}
                            disabled={!archiveHasMore || loading}
                            className="toolbar-button"
                        >
                            Next
                            <Icon name="chevronRight" />
                        </button>
                    </div>
                </div>
            </div>
            {deleteTarget && (
                <Modal
                    title={<><span className="block text-sm font-normal text-gray-500">Permanent action</span>Delete {formatBatchCode(deleteTarget.code)}?</>}
                    description="This removes the batch from the archive and cannot be undone."
                    onClose={closeDeleteModal}
                    closeDisabled={deleteLoading}
                >
                        {deleteError && <p role="alert" className="text-sm text-rose-600">{deleteError}</p>}
                        <ModalActions>
                            <Button variant="secondary" onClick={closeDeleteModal} disabled={deleteLoading}>Cancel</Button>
                            <Button variant="danger" onClick={confirmDelete} loading={deleteLoading}>{deleteLoading ? 'Deleting…' : 'Delete batch'}</Button>
                        </ModalActions>
                </Modal>
            )}
        </section>
    );
}




function BlacklistPanel() {
    const [entries, setEntries] = useState<BlacklistEntry[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [search, setSearch] = useState('');
    const [form, setForm] = useState<BlacklistFormState>({ ...EMPTY_BLACKLIST_FORM });
    const [formError, setFormError] = useState('');
    const [formSuccess, setFormSuccess] = useState('');
    const [saving, setSaving] = useState(false);
    const [actionId, setActionId] = useState<number | null>(null);
    const [importSummary, setImportSummary] = useState('');
    const { addToast } = useToast();
    const { confirm } = useConfirm();
    const [importError, setImportError] = useState('');
    const [importing, setImporting] = useState(false);
    const importInputRef = useRef<HTMLInputElement>(null);

    const parseActiveValue = (raw: string | boolean | null | undefined): boolean | null => {
        if (typeof raw === 'boolean') return raw;
        const normalized = String(raw ?? '')
            .trim()
            .toLowerCase();
        if (!normalized) return true;
        if (['true', 't', '1', 'yes', 'y', 'active', 'enabled'].includes(normalized)) return true;
        if (['false', 'f', '0', 'no', 'n', 'inactive', 'disabled'].includes(normalized)) return false;
        return null;
    };

    const refresh = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const data = await apiClient.get<BlacklistEntry[]>('/blacklist');
            setEntries(Array.isArray(data) ? data : []);
        } catch (err) {
            setError((err as Error)?.message || 'Unable to load blacklist entries.');
            setEntries([]);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        refresh();
    }, [refresh]);

    const filteredEntries = useMemo(() => {
        const term = search.trim().toLowerCase();
        if (!term) return entries;
        return entries.filter((entry) => {
            const haystack = [entry.bsb, entry.account, entry.label, entry.notes]
                .map((value) => String(value || '').toLowerCase())
                .join(' ');
            return haystack.includes(term);
        });
    }, [entries, search]);
    const entryPages = usePagination(filteredEntries, search);

    const handleFormChange = (field: keyof BlacklistFormState) => (value: string) => {
        setForm((prev) => ({ ...prev, [field]: value }));
        setFormError('');
        setFormSuccess('');
    };

    const handleEdit = (entry: BlacklistEntry) => {
        setForm({
            id: entry.id,
            bsb: formatBSB(entry.bsb),
            account: entry.account || '',
            allAccounts: entry.all_accounts === true,
            label: entry.label || '',
            notes: entry.notes || '',
            active: entry.active === false ? 'no' : 'yes',
        });
        setFormError('');
        setFormSuccess('');
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const resetForm = () => {
        setForm({ ...EMPTY_BLACKLIST_FORM });
        setFormError('');
        setFormSuccess('');
    };

    const handleFormSubmit = async (event: FormEvent) => {
        event.preventDefault();
        setFormError('');
        setFormSuccess('');
        const normalizedBsb = normalizeBSBStrict(form.bsb);
        const normalizedAccount = normalizeAccountStrict(form.account);
        if (!normalizedBsb) {
            setFormError('Enter a valid BSB in NNN-NNN format.');
            return;
        }
        if (!form.allAccounts && (!normalizedAccount || normalizedAccount.length < 5 || normalizedAccount.length > 16)) {
            setFormError('Account number must be 5-16 digits.');
            return;
        }
        const payload = {
            bsb: normalizedBsb,
            account: form.allAccounts ? null : normalizedAccount,
            all_accounts: form.allAccounts,
            label: form.label.trim() || null,
            notes: form.notes.trim() || null,
            active: form.active === 'yes',
        };
        setSaving(true);
        try {
            if (form.id) {
                await apiClient.put(`/blacklist/${form.id}`, payload);
                setFormSuccess('Entry updated.');
            } else {
                await apiClient.post('/blacklist', payload);
                setFormSuccess('Entry added.');
            }
            resetForm();
            await refresh();
        } catch (err) {
            setFormError((err as Error)?.message || 'Unable to save entry.');
        } finally {
            setSaving(false);
        }
    };

    const handleToggle = async (entry: BlacklistEntry) => {
        setActionId(entry.id);
        try {
            await apiClient.put(`/blacklist/${entry.id}`, { active: !entry.active });
            await refresh();
            addToast(`Entry ${entry.bsb} · ${entry.account} ${entry.active ? 'disabled' : 'enabled'}.`, 'success');
        } catch (err) {
            addToast((err as Error)?.message || 'Unable to update entry.', 'error');
        } finally {
            setActionId(null);
        }
    };

    const handleDelete = async (entry: BlacklistEntry) => {
        const confirmed = await confirm({ message: `Delete blacklist entry for ${entry.bsb} · ${entry.account}?`, confirmLabel: 'Delete', tone: 'danger' });
        if (!confirmed) return;
        setActionId(entry.id);
        try {
            await apiClient.delete(`/blacklist/${entry.id}`);
            if (form.id === entry.id) {
                resetForm();
            }
            await refresh();
            addToast(`Removed blacklist entry ${entry.bsb} · ${entry.account}.`, 'success');
        } catch (err) {
            addToast((err as Error)?.message || 'Unable to delete entry.', 'error');
        } finally {
            setActionId(null);
        }
    };

    const handleImportClick = () => {
        importInputRef.current?.click();
    };

    const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;
        setImportError('');
        setImportSummary('');
        setImporting(true);
        try {
            const text = await file.text();
            const { entries: rows, issues } = parseBlacklistCsv(text);
            if (!rows.length) {
                setImportError(issues[0] || 'File did not contain any blacklist entries.');
                return;
            }
            if (rows.length > BLACKLIST_IMPORT_LIMIT) {
                setImportError(`Import is limited to ${BLACKLIST_IMPORT_LIMIT} rows per file.`);
                return;
            }
            const localIssues = [...issues];
            const payload = rows
                .map((row) => {
                    const normalizedBsb = normalizeBSBStrict(row.bsb);
                    const normalizedAccount = normalizeAccountStrict(row.account);
                    const activeValue = parseActiveValue(row.active);
                    if (!normalizedBsb || !normalizedAccount) {
                        localIssues.push(`Row ${row.rowNumber}: invalid BSB or account number.`);
                        return null;
                    }
                    if (activeValue === null) {
                        localIssues.push(`Row ${row.rowNumber}: active flag must be yes/no.`);
                        return null;
                    }
                    return {
                        rowNumber: row.rowNumber,
                        bsb: normalizedBsb,
                        account: normalizedAccount,
                        label: row.label || null,
                        notes: row.notes || null,
                        active: activeValue,
                    };
                })
                .filter(Boolean) as Array<{
                    rowNumber: number;
                    bsb: string;
                    account: string;
                    label: string | null;
                    notes: string | null;
                    active: boolean;
                }>;
            if (!payload.length) {
                setImportError(localIssues[0] || 'No valid rows to import.');
                return;
            }
            const response = await apiClient.post<{
                inserted?: number;
                updated?: number;
                skipped?: number;
                errors?: { index?: number; message?: string }[];
            }>('/blacklist/import', { entries: payload });
            await refresh();
            const summaryParts = [
                `${response?.inserted ?? 0} inserted`,
                `${response?.updated ?? 0} updated`,
            ];
            if (response?.skipped) summaryParts.push(`${response.skipped} skipped on server`);
            if (localIssues.length) summaryParts.push(`${localIssues.length} skipped locally`);
            setImportSummary(summaryParts.join(' · '));

            const serverErrors = Array.isArray(response?.errors) ? response.errors : [];
            if (serverErrors.length) {
                const details = serverErrors.slice(0, 5).map((err) => {
                    const prefix = err?.index ? `Row ${err.index}` : 'Row ?';
                    return `${prefix}: ${err?.message || 'Import failed.'}`;
                });
                setImportError(details.join(' '));
            } else if (localIssues.length) {
                setImportError(localIssues.slice(0, 5).join(' '));
            } else {
                setImportError('');
            }
        } catch (err) {
            setImportError((err as Error)?.message || 'Unable to import file.');
        } finally {
            setImporting(false);
            if (event.target) event.target.value = '';
        }
    };

    const activeCount = entries.filter((entry) => entry.active !== false).length;

    return (
        <section className="space-y-6">
            <div className="rounded-2xl bg-white p-6 shadow space-y-4">
                <div>
                    <h2 className="text-xl font-semibold text-gray-900">Manage blacklist</h2>
                    <p className="text-sm text-gray-500">Block closed or compromised bank accounts. Active entries are enforced during submission.</p>
                </div>
                <form onSubmit={handleFormSubmit} className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-2">
                        <label className="text-sm font-medium text-gray-700">
                            BSB
                            <input
                                type="text"
                                value={form.bsb}
                                onChange={(e) => handleFormChange('bsb')(e.target.value)}
                                placeholder="123-456"
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm uppercase"
                            />
                        </label>
                        <label className="text-sm font-medium text-gray-700">
                            Account number
                            <input
                                type="text"
                                value={form.account}
                                onChange={(e) => handleFormChange('account')(e.target.value)}
                                placeholder="8-16 digits"
                                disabled={form.allAccounts}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                            />
                        </label>
                    </div>
                    <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
                        <input
                            type="checkbox"
                            checked={form.allAccounts}
                            onChange={(e) => setForm((prev) => ({ ...prev, allAccounts: e.target.checked }))}
                        />
                        Block all accounts at this BSB
                    </label>
                    <div className="grid gap-4 md:grid-cols-2">
                        <label className="text-sm font-medium text-gray-700">
                            Label (optional)
                            <input
                                type="text"
                                value={form.label}
                                onChange={(e) => handleFormChange('label')(e.target.value)}
                                placeholder="e.g. Payroll closed"
                                maxLength={200}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                            />
                        </label>
                        <label className="text-sm font-medium text-gray-700">
                            Status
                            <select
                                value={form.active}
                                onChange={(e) => handleFormChange('active')(e.target.value)}
                                className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                            >
                                <option value="yes">Active (block transfers)</option>
                                <option value="no">Disabled</option>
                            </select>
                        </label>
                    </div>
                    <label className="text-sm font-medium text-gray-700">
                        Notes (internal, optional)
                        <textarea
                            value={form.notes}
                            onChange={(e) => handleFormChange('notes')(e.target.value)}
                            rows={3}
                            maxLength={2000}
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                            placeholder="Add quick context for other admins"
                        />
                    </label>
                    {formError && <p className="text-sm text-red-600">{formError}</p>}
                    {formSuccess && <p className="text-sm text-green-600">{formSuccess}</p>}
                    <div className="flex flex-wrap gap-3">
                        <button
                            type="submit"
                            disabled={saving}
                            className="rounded-full bg-amber-500 px-6 py-2 text-sm font-semibold text-white shadow hover:bg-amber-600 disabled:opacity-60"
                        >
                            {saving ? 'Saving…' : form.id ? 'Save changes' : 'Add entry'}
                        </button>
                        {form.id && (
                            <button
                                type="button"
                                onClick={resetForm}
                                className="rounded-full border border-gray-300 px-6 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                            >
                                Cancel edit
                            </button>
                        )}
                    </div>
                </form>
            </div>

            <div className="rounded-2xl bg-white p-6 shadow space-y-4">
                <input
                    ref={importInputRef}
                    type="file"
                    accept=".csv,.txt"
                    className="hidden"
                    onChange={handleImportFile}
                />
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                        <h3 className="text-xl font-semibold text-gray-900">Blocked accounts</h3>
                        <p className="text-sm text-gray-500">{activeCount} active · {entries.length} total</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <input
                            type="search"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            placeholder="Search BSB, account, or label"
                            className="rounded-full border border-gray-300 px-4 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                        <button
                            type="button"
                            onClick={refresh}
                            className="rounded-full border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                        >
                            Refresh
                        </button>
                        <button
                            type="button"
                            onClick={handleImportClick}
                            disabled={importing}
                            className="rounded-full border border-dashed border-amber-300 px-4 py-2 text-sm font-medium text-amber-600 hover:bg-amber-50 disabled:opacity-60"
                        >
                            {importing ? 'Importing…' : 'Import CSV'}
                        </button>
                    </div>
                </div>
                {(importSummary || importError) && (
                    <div className="text-sm space-y-1">
                        {importSummary && <p className="text-green-600">{importSummary}</p>}
                        {importError && <p className="text-red-600">{importError}</p>}
                    </div>
                )}
                {error && <p className="text-sm text-red-600">{error}</p>}
                <div className="overflow-hidden rounded-xl border border-gray-100">
                    <div className="max-h-[520px] overflow-y-auto">
                        <table className="min-w-full divide-y divide-gray-200 text-sm">
                            <thead className="bg-gray-50 text-left text-xs font-semibold uppercase text-gray-600">
                                <tr>
                                    <th className="px-3 py-2">BSB</th>
                                    <th className="px-3 py-2">Account</th>
                                    <th className="px-3 py-2">Label</th>
                                    <th className="px-3 py-2">Notes</th>
                                    <th className="px-3 py-2">Status</th>
                                    <th className="px-3 py-2 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100">
                                {loading ? (
                                    <tr>
                                        <td colSpan={6} className="px-3 py-6 text-center text-gray-500">Loading entries…</td>
                                    </tr>
                                ) : filteredEntries.length === 0 ? (
                                    <tr>
                                        <td colSpan={6} className="px-3 py-6 text-center text-gray-500">
                                            {search ? 'No entries match the current search.' : 'No blacklist entries recorded yet.'}
                                        </td>
                                    </tr>
                                ) : (
                                    entryPages.pageRows.map((entry) => {
                                        const active = entry.active !== false;
                                        return (
                                            <tr key={entry.id}>
                                                <td className="px-3 py-2 font-mono text-amber-600">{formatBSB(entry.bsb)}</td>
                                                <td className="px-3 py-2 font-mono text-gray-700">{entry.all_accounts ? 'All accounts' : entry.account}</td>
                                                <td className="px-3 py-2">{entry.label || '—'}</td>
                                                <td className="px-3 py-2 text-sm text-gray-600">{entry.notes || '—'}</td>
                                                <td className="px-3 py-2">
                                                    <span
                                                        className={`rounded-full px-3 py-1 text-xs font-semibold ${
                                                            active ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-600'
                                                        }`}
                                                    >
                                                        {active ? 'Active' : 'Disabled'}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-2 text-right space-x-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleEdit(entry)}
                                                        className="text-xs text-amber-600 hover:text-amber-800"
                                                    >
                                                        Edit
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleToggle(entry)}
                                                        disabled={actionId === entry.id}
                                                        className="text-xs text-amber-600 hover:text-amber-800 disabled:opacity-60"
                                                    >
                                                        {active ? 'Disable' : 'Enable'}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleDelete(entry)}
                                                        disabled={actionId === entry.id}
                                                        className="text-xs text-red-600 hover:text-red-800 disabled:opacity-60"
                                                    >
                                                        Delete
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
                <Pager {...entryPages} />
            </div>
        </section>
    );
}

function TestingModePanel() {
    const [state, setState] = useState<TestingModeState | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const [feedback, setFeedback] = useState('');
    const [feedbackTone, setFeedbackTone] = useState<'neutral' | 'success' | 'error'>('neutral');

    const refresh = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const data = await apiClient.get<TestingModeState>('/admin/testing-mode');
            setState(data || { enabled: false, updated_at: null, set_by_email: null, set_by_name: null });
        } catch (err) {
            setError((err as Error)?.message || 'Unable to load testing status.');
            setState(null);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        refresh();
    }, [refresh]);

    const handleToggle = async () => {
        if (!state) return;
        setSaving(true);
        setFeedback('');
        setFeedbackTone('neutral');
        try {
            const updated = await apiClient.post<TestingModeState>('/admin/testing-mode', { enabled: !state.enabled });
            setState(updated);
            setFeedback(updated.enabled ? 'Testing mode enabled. Emails are now muted.' : 'Testing mode disabled. Emails will send normally.');
            setFeedbackTone('success');
        } catch (err) {
            setFeedback((err as Error)?.message || 'Unable to update testing mode.');
            setFeedbackTone('error');
        } finally {
            setSaving(false);
        }
    };

    const statusLabel = state?.enabled ? 'Testing mode is active' : 'Testing mode is off';
    const statusDescription = state?.enabled
        ? 'All outbound emails and SMS are currently suppressed.'
        : 'Emails will be delivered to real recipients.';
    const changedBy = state?.set_by_name || state?.set_by_email || 'another admin';
    const lastChangedSummary = state?.updated_at
        ? `Last changed ${formatIsoDateTime(state.updated_at)} by ${changedBy}.`
        : 'No prior changes recorded.';

    return (
        <section className="space-y-6">
            <div className="rounded-2xl bg-white p-6 shadow space-y-4">
                <div className="flex flex-col gap-1">
                    <h2 className="text-2xl font-semibold text-gray-900">Testing mode</h2>
                    <p className="text-sm text-gray-600">Use this switch to mute outbound notifications while troubleshooting or preparing new data.</p>
                </div>
                {error && <p className="text-sm text-red-600">{error}</p>}
                <div className="rounded-xl border border-gray-100 bg-gray-50 p-4 text-sm text-gray-700">
                    {loading ? (
                        <p>Loading status…</p>
                    ) : (
                        <div className="space-y-2">
                            <p className="text-base font-semibold">{statusLabel}</p>
                            <p>{statusDescription}</p>
                            <p className="text-xs text-gray-500">{lastChangedSummary}</p>
                        </div>
                    )}
                </div>
                {state?.enabled && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                        Warning: while testing mode is on, reviewers and submitters will not receive email notifications. Remember to disable it when finished.
                    </div>
                )}
                <div className="flex flex-wrap gap-2">
                    <button
                        type="button"
                        onClick={handleToggle}
                        disabled={loading || saving}
                        className={`rounded-full px-6 py-2 text-sm font-semibold text-white shadow ${
                            state?.enabled
                                ? 'bg-red-600 hover:bg-red-500'
                                : 'bg-amber-500 hover:bg-amber-600'
                        } disabled:opacity-60`}
                    >
                        {saving ? 'Saving…' : state?.enabled ? 'Disable testing mode' : 'Enable testing mode'}
                    </button>
                    <button
                        type="button"
                        onClick={refresh}
                        disabled={loading}
                        className="rounded-full border border-gray-300 px-5 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                    >
                        Refresh status
                    </button>
                </div>
                {feedback && (
                    <p
                        className={`text-sm ${
                            feedbackTone === 'success'
                                ? 'text-green-600'
                                : feedbackTone === 'error'
                                    ? 'text-red-600'
                                    : 'text-gray-600'
                        }`}
                    >
                        {feedback}
                    </p>
                )}
            </div>
        </section>
    );
}

interface SmtpSettingsResponse {
    smtp_host?: string;
    smtp_port?: number;
    smtp_secure?: boolean;
    smtp_user?: string;
    from_email?: string;
    reply_to_email?: string;
    support_email?: string;
    configured?: boolean;
    source?: 'database' | 'environment';
}

function SmtpSettingsPanel() {
    const { addToast } = useToast();
    const { user } = useAuth();
    const [loading, setLoading] = useState(false);
    const [testLoading, setTestLoading] = useState(false);
    const [testModalOpen, setTestModalOpen] = useState(false);
    const [testEmail, setTestEmail] = useState('');
    const [testError, setTestError] = useState('');
    const [configuredFromEmail, setConfiguredFromEmail] = useState('');
    const [settings, setSettings] = useState({
        smtp_host: '',
        smtp_port: 587,
        smtp_secure: false,
        smtp_user: '',
        smtp_pass: '',
        from_email: '',
        reply_to_email: '',
        support_email: ''
    });
    const [configured, setConfigured] = useState(false);
    const [source, setSource] = useState<'database' | 'environment'>('environment');

    const loadSettings = useCallback(async () => {
        try {
            const data = await apiClient.get<SmtpSettingsResponse>('/admin/smtp-settings');
            setSettings({
                smtp_host: data.smtp_host || '',
                smtp_port: data.smtp_port || 587,
                smtp_secure: data.smtp_secure || false,
                smtp_user: data.smtp_user || '',
                smtp_pass: '',
                from_email: data.from_email || '',
                reply_to_email: data.reply_to_email || '',
                support_email: data.support_email || ''
            });
            setConfiguredFromEmail(data.from_email || '');
            setConfigured(data.configured || false);
            setSource(data.source || 'environment');
        } catch (err) {
            addToast((err as Error).message || 'Failed to load SMTP settings', 'error');
        }
    }, [addToast]);

    useEffect(() => {
        loadSettings();
    }, [loadSettings]);

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        setLoading(true);
        try {
            await apiClient.post('/admin/smtp-settings', settings);
            addToast('SMTP settings saved successfully', 'success');
            await loadSettings();
        } catch (err) {
            addToast((err as Error).message || 'Failed to save SMTP settings', 'error');
        } finally {
            setLoading(false);
        }
    };

    const openTestModal = () => {
        setTestEmail(user?.email || '');
        setTestError('');
        setTestModalOpen(true);
    };

    const handleTest = async (e: FormEvent) => {
        e.preventDefault();
        const recipient = testEmail.trim();
        if (!recipient) {
            setTestError('Enter an email address for the test message.');
            return;
        }
        setTestLoading(true);
        setTestError('');
        try {
            const result = await apiClient.post<{ success: boolean; message: string }>('/admin/smtp-settings/test', {
                test_email: recipient
            });
            addToast(result.message, result.success ? 'success' : 'error');
            if (result.success) setTestModalOpen(false);
        } catch (err) {
            setTestError((err as Error).message || 'SMTP test failed');
        } finally {
            setTestLoading(false);
        }
    };

    return (
        <section className="rounded-2xl bg-white p-6 shadow">
            <div className="border-b border-gray-200 pb-4">
                <h2 className="text-xl font-semibold text-gray-900">Email (SMTP) Settings</h2>
                <p className="mt-1 text-sm text-gray-600">
                    Configure email server settings for notifications and alerts.
                    {source === 'environment' && configured && (
                        <span className="ml-2 text-amber-600">(Currently using environment variables)</span>
                    )}
                </p>
            </div>

            <form onSubmit={handleSubmit} className="mt-6 space-y-6">
                <div className="grid gap-6 md:grid-cols-2">
                    <div>
                        <label htmlFor="smtp_host" className="block text-sm font-medium text-gray-700">
                            SMTP Host *
                        </label>
                        <input
                            type="text"
                            id="smtp_host"
                            required
                            value={settings.smtp_host}
                            onChange={(e) => setSettings({ ...settings, smtp_host: e.target.value })}
                            placeholder="smtp.example.com"
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </div>

                    <div>
                        <label htmlFor="smtp_port" className="block text-sm font-medium text-gray-700">
                            SMTP Port *
                        </label>
                        <input
                            type="number"
                            id="smtp_port"
                            required
                            min="1"
                            max="65535"
                            value={settings.smtp_port}
                            onChange={(e) => setSettings({ ...settings, smtp_port: parseInt(e.target.value) })}
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </div>

                    <div className="flex items-center">
                        <input
                            type="checkbox"
                            id="smtp_secure"
                            checked={settings.smtp_secure}
                            onChange={(e) => setSettings({ ...settings, smtp_secure: e.target.checked })}
                            className="h-4 w-4 rounded border-gray-300 text-amber-600 focus:ring-amber-500"
                        />
                        <label htmlFor="smtp_secure" className="ml-2 block text-sm text-gray-700">
                            Use SSL/TLS (port 465)
                        </label>
                    </div>
                </div>

                <div className="grid gap-6 md:grid-cols-2">
                    <div>
                        <label htmlFor="smtp_user" className="block text-sm font-medium text-gray-700">
                            SMTP Username
                        </label>
                        <input
                            type="text"
                            id="smtp_user"
                            value={settings.smtp_user}
                            onChange={(e) => setSettings({ ...settings, smtp_user: e.target.value })}
                            placeholder="username@example.com"
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </div>

                    <div>
                        <label htmlFor="smtp_pass" className="block text-sm font-medium text-gray-700">
                            SMTP Password
                        </label>
                        <input
                            type="password"
                            id="smtp_pass"
                            value={settings.smtp_pass}
                            onChange={(e) => setSettings({ ...settings, smtp_pass: e.target.value })}
                            placeholder="Leave blank to keep existing"
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </div>
                </div>

                <div className="grid gap-6 md:grid-cols-2">
                    <div>
                        <label htmlFor="from_email" className="block text-sm font-medium text-gray-700">
                            From Email *
                        </label>
                        <input
                            type="email"
                            id="from_email"
                            required
                            value={settings.from_email}
                            onChange={(e) => setSettings({ ...settings, from_email: e.target.value })}
                            placeholder="noreply@example.com"
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </div>

                    <div>
                        <label htmlFor="reply_to_email" className="block text-sm font-medium text-gray-700">
                            Reply-To Email
                        </label>
                        <input
                            type="email"
                            id="reply_to_email"
                            value={settings.reply_to_email}
                            onChange={(e) => setSettings({ ...settings, reply_to_email: e.target.value })}
                            placeholder="support@example.com"
                            className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                    </div>
                </div>

                <div>
                    <label htmlFor="support_email" className="block text-sm font-medium text-gray-700">
                        Support Email (Signup Notifications)
                    </label>
                    <input
                        type="email"
                        id="support_email"
                        value={settings.support_email}
                        onChange={(e) => setSettings({ ...settings, support_email: e.target.value })}
                        placeholder="support@example.com"
                        className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                    />
                    <p className="mt-1 text-xs text-gray-500">
                        If specified, all signup request notifications will be sent to this email instead of all admins.
                    </p>
                </div>

                <div className="flex gap-3 border-t border-gray-200 pt-6">
                    <button
                        type="submit"
                        disabled={loading}
                        className="rounded-md bg-amber-500 px-5 py-2 text-sm font-medium text-white hover:bg-amber-600 disabled:opacity-60"
                    >
                        {loading ? 'Saving...' : 'Save Settings'}
                    </button>
                    <button
                        type="button"
                        onClick={openTestModal}
                        disabled={testLoading || !configured}
                        className="rounded-md border border-gray-300 px-5 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                    >
                        {testLoading ? 'Testing...' : 'Send Test Email'}
                    </button>
                    <button
                        type="button"
                        onClick={loadSettings}
                        className="rounded-md border border-gray-300 px-5 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                    >
                        Reload
                    </button>
                </div>
            </form>

            {testModalOpen && (
                <Modal
                    title="Send test email"
                    description="Verify delivery using the active SMTP settings."
                    onClose={() => setTestModalOpen(false)}
                    closeDisabled={testLoading}
                >
                        <form onSubmit={handleTest} className="space-y-4">
                            <div className="rounded-md bg-gray-50 px-3 py-2">
                                <p className="text-xs font-medium text-gray-500">From Email</p>
                                <p className="mt-1 break-all text-sm text-gray-900">{configuredFromEmail || 'Not configured'}</p>
                            </div>
                            <label htmlFor="smtp_test_email" className="block text-sm font-medium text-gray-700">
                                Send test to
                                <input
                                    type="email"
                                    id="smtp_test_email"
                                    required
                                    autoFocus
                                    autoComplete="email"
                                    value={testEmail}
                                    onChange={(e) => setTestEmail(e.target.value)}
                                    placeholder="recipient@example.com"
                                    className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                />
                            </label>
                            {testError && <p role="alert" className="text-sm text-red-600">{testError}</p>}
                            <ModalActions>
                                <Button variant="secondary" onClick={() => setTestModalOpen(false)} disabled={testLoading}>Cancel</Button>
                                <Button type="submit" loading={testLoading}>{testLoading ? 'Sending…' : 'Send test'}</Button>
                            </ModalActions>
                        </form>
                </Modal>
            )}
        </section>
    );
}
