import { useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { useToast } from '../contexts/useToast';
import { Icon, Pager } from '../components/Ui';
import { useAppSections } from '../components/appChrome';
import { formatDateTime } from '../lib/date';
import { apiClient } from '../lib/api';

interface PayrollResponse {
    file_name: string;
    mime_type: string;
    file_data: string;
}

function fileToBase64(file: File) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = typeof reader.result === 'string' ? reader.result : '';
            resolve(result.includes(',') ? result.split(',')[1] : result);
        };
        reader.onerror = () => reject(new Error('Unable to read the selected file.'));
        reader.readAsDataURL(file);
    });
}

function base64ToBlob(base64: string, mimeType: string) {
    const binary = window.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: mimeType });
}

interface PayEftsFile {
    name: string;
    result: 'copied' | 'present' | 'duplicate' | 'conflict' | 'failed';
    /** For a duplicate: the delivered file with the same contents, when known. */
    sameAs?: string;
}

// Older workers report duplicates only, without the breakdown or every filename.
interface PayEftsCompleted {
    status: 'completed'; requestId: string; completedAt: string;
    downloaded: number; duplicates: number; conflicts: number;
    alreadyPresent?: number; seenBefore?: number; files?: PayEftsFile[];
}

type PayEftsStatus =
    | { status: 'idle' }
    | { status: 'processing' | 'unconfirmed'; requestId: string }
    | { status: 'failed'; requestId: string; reason: string; downloaded: number }
    | PayEftsCompleted;

const payEftsPath = '/payroll/payefts/sync';

const failureReason: Record<string, string> = {
    timeout: 'SaaS took too long.',
    connect: 'Could not connect to SaaS.',
    transfer: 'The transfer from SaaS stopped.',
    access: 'The server could not open the Banking folder.',
    busy: 'Another download was running.',
    setup: 'The Windows server is not set up for Payroll downloads.',
    copy: 'Some files could not be copied.',
};

function failureMessage(reason: string | null, downloaded: number | null) {
    return (failureReason[reason ?? ''] ?? 'The Windows server reported an error.')
        + (downloaded ? ` ${downloaded} copied before it stopped.` : ' Nothing was copied.');
}

// One line per outcome, most important first. The files that were already in
// the folder stay folded away: nothing happened to them.
const fileGroups = [
    { result: 'copied', label: 'copied to the Banking folder', tone: 'text-emerald-700', open: true },
    { result: 'duplicate', label: 'not copied: same contents as a file already delivered', tone: 'text-amber-800', open: true },
    { result: 'conflict', label: 'not copied: a different file with this name is already in the folder', tone: 'text-amber-800', open: true },
    { result: 'present', label: 'already in the folder', tone: 'text-gray-700', open: false },
] as const;

/** Splits `20261230\Wages.ABA` into its folder and file name. */
function splitPath(path: string) {
    const at = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
    return { folder: path.slice(0, Math.max(at, 0)), file: path.slice(at + 1) };
}

function PayEftsResult({ result }: { result: PayEftsCompleted }) {
    const counts = {
        copied: result.downloaded,
        duplicate: result.seenBefore ?? 0,
        conflict: result.conflicts,
        present: result.alreadyPresent ?? result.duplicates,
    };
    const found = result.downloaded + result.duplicates + result.conflicts;
    return (
        <div className="mt-4 border-t border-gray-200 pt-4">
            <p className="text-gray-600">Last download · {formatDateTime(result.completedAt)}</p>
            {found === 0 && <p className="mt-2 text-gray-800">No PayEFTs files changed in SaaS in the last 3 days.</p>}
            {fileGroups.filter(group => counts[group.result] > 0).map(group => {
                const files = (result.files ?? []).filter(file => file.result === group.result);
                const heading = `${counts[group.result]} ${group.label}`;
                if (!files.length) return <p key={group.result} className={`mt-2 font-medium ${group.tone}`}>{heading}</p>;
                return (
                    <details key={group.result} open={group.open} className="mt-2">
                        <summary className={`cursor-pointer font-medium ${group.tone}`}>{heading}</summary>
                        <ul className="mt-1 space-y-1 break-words pl-4 text-gray-800 sm:space-y-0.5">
                            {files.map(file => {
                                const { folder, file: name } = splitPath(file.name);
                                const match = file.sameAs ? splitPath(file.sameAs) : null;
                                return (
                                    <li key={file.name}>
                                        {folder && <span className="text-gray-500">{folder} / </span>}
                                        {name}
                                        {match && (
                                            <span className="block text-gray-500 sm:inline">
                                                <span className="hidden sm:inline"> · </span>
                                                same as {match.folder && match.folder !== folder ? `${match.folder} / ` : ''}{match.file}
                                            </span>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    </details>
                );
            })}
        </div>
    );
}

function PayEftsDownload() {
    const [confirmed, setConfirmed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [current, setCurrent] = useState<PayEftsStatus | null>(null);
    const [error, setError] = useState('');
    const running = submitting || current?.status === 'processing';
    const result = current?.status === 'completed' ? current : null;

    useEffect(() => {
        if (current && current.status !== 'processing') return;
        const controller = new AbortController();
        const timer = window.setTimeout(async () => {
            try {
                const path = current ? payEftsPath + '?requestId=' + encodeURIComponent(current.requestId) : payEftsPath;
                const status = await apiClient.get<PayEftsStatus>(path, { signal: controller.signal });
                if (controller.signal.aborted) return;
                setCurrent(status);
                setError(status.status === 'unconfirmed'
                    ? 'Could not confirm the download. Check the shared folder before retrying.'
                    : status.status === 'failed' ? 'Download failed. ' + failureMessage(status.reason, status.downloaded) : '');
            } catch {
                if (!controller.signal.aborted) {
                    setError('Could not check the download. Refresh the page to see the latest status.');
                }
            }
        }, current ? 3000 : 0);
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [current]);

    async function download() {
        setSubmitting(true);
        setConfirmed(false);
        setError('');
        setCurrent({ status: 'idle' });
        try {
            setCurrent(await apiClient.post<PayEftsStatus>(payEftsPath, {}));
        } catch (err) {
            const message = err instanceof Error ? err.message : '';
            setError(message && !message.trimStart().startsWith('<')
                ? message : 'Could not confirm the request. Refresh the page before retrying.');
        } finally {
            setSubmitting(false);
        }
    }

    return (
        <div className="space-y-6">
            <section className="app-panel p-6">
                <h2 className="text-xl font-semibold text-gray-900">PayEFTs download</h2>
                <p className="mt-2 text-sm text-gray-600">
                    Once the filenames are final in FMIS, tick the box and click Download PayEFTs
                    to copy the payroll files to Treasury’s Banking folder.
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-4">
                    <label className="flex items-center gap-2 text-sm text-gray-800">
                        <input type="checkbox" checked={confirmed} disabled={running}
                            onChange={event => setConfirmed(event.target.checked)} />
                        Payroll has finalised the filenames in SaaS.
                    </label>
                    <button type="button" className="toolbar-button toolbar-button-primary"
                        disabled={!confirmed || running || !current} onClick={download}>
                        <Icon name="download" />
                        {running ? 'Downloading…' : 'Download PayEFTs'}
                    </button>
                </div>
                <div role="status" className="mt-3 text-sm">
                    {running && !error && <p className="text-gray-600">Downloading PayEFTs. You can return to this page for the result.</p>}
                    {error && <p className="text-red-700">{error}</p>}
                    {result && <PayEftsResult result={result} />}
                </div>
            </section>
            <PayEftsHistory running={running} />
        </div>
    );
}

const historyStatus = {
    completed: 'Completed',
    processing: 'Downloading',
    unconfirmed: 'Unconfirmed',
    failed: 'Failed',
    busy: 'Already running',
    not_configured: 'Not configured',
};

interface PayEftsHistoryPage {
    entries: {
        id: string;
        requestedAt: string | null;
        finishedAt: string | null;
        requester: string;
        status: keyof typeof historyStatus;
        reason: string | null;
        downloaded: number | null;
        duplicates: number | null;
        alreadyPresent: number | null;
        seenBefore: number | null;
        conflicts: number | null;
    }[];
    pageSize: number;
    total: number;
}

/** Same contents as a delivered file, or a name already used by a different file. */
function notCopied(entry: { seenBefore: number | null; conflicts: number | null }) {
    return (entry.seenBefore ?? 0) + (entry.conflicts ?? 0);
}

function PayEftsHistory({ running }: { running: boolean }) {
    const [page, setPage] = useState(0);
    const [history, setHistory] = useState<PayEftsHistoryPage | null>(null);
    const [error, setError] = useState('');
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        let timer: number;
        async function load() {
            try {
                const data = await apiClient.get<PayEftsHistoryPage>(
                    '/payroll/payefts/history?page=' + (page + 1), { signal: controller.signal },
                );
                if (controller.signal.aborted) return;
                setHistory(data);
                setError('');
                if (data.entries.some(entry => entry.status === 'processing')) {
                    timer = window.setTimeout(load, 5000);
                }
            } catch {
                if (!controller.signal.aborted) setError('Could not load the download log.');
            }
        }
        void load();
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [page, refresh, running]);

    return (
        <section className="app-panel p-6">
            <div className="mb-3 flex items-center justify-between gap-3">
                <h2 className="text-xl font-semibold text-gray-900">
                    Download log <span className="ml-2 text-xs font-normal text-gray-600">Nauru time</span>
                </h2>
                <button type="button" className="toolbar-button" onClick={() => setRefresh(value => value + 1)}>
                    <Icon name="refresh" /> Refresh
                </button>
            </div>
            {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
            {!history && !error && <p className="text-sm text-gray-600">Loading downloads…</p>}
            {history && history.entries.length === 0 && <p className="text-sm text-gray-600">No downloads recorded yet.</p>}
            {history && history.entries.length > 0 && (
                <>
                    <div className="data-table-wrap">
                        <div className="data-table-scroll">
                            <table className="data-table" aria-label="PayEFTs download log">
                                <thead>
                                    <tr>
                                        <th scope="col">Requested</th>
                                        <th scope="col">Requested by</th>
                                        <th scope="col">Status</th>
                                        <th scope="col" className="text-right">Copied</th>
                                        <th scope="col" className="text-right">Already in folder</th>
                                        <th scope="col" className="text-right">Not copied</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {history.entries.map(entry => (
                                        <tr key={entry.id}>
                                            <td>
                                                {formatDateTime(entry.requestedAt)}
                                                {entry.finishedAt && (
                                                    <span className="block text-xs text-gray-500">
                                                        Finished {formatDateTime(entry.finishedAt)}
                                                    </span>
                                                )}
                                            </td>
                                            <td>{entry.requester}</td>
                                            <td className={entry.status === 'completed' ? 'text-emerald-700' : 'text-amber-800'}>
                                                {historyStatus[entry.status]}
                                                {entry.status === 'failed' && (
                                                    <span className="block text-xs">{failureMessage(entry.reason, entry.downloaded)}</span>
                                                )}
                                            </td>
                                            <td className="text-right tabular-nums">{entry.downloaded ?? '—'}</td>
                                            <td className="text-right tabular-nums">{entry.alreadyPresent ?? entry.duplicates ?? '—'}</td>
                                            <td className={`text-right tabular-nums ${notCopied(entry) ? 'text-amber-800' : ''}`}>
                                                {entry.conflicts === null ? '—' : notCopied(entry)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                    <Pager page={page} pageCount={Math.ceil(history.total / history.pageSize)}
                        total={history.total} pageSize={history.pageSize} setPage={setPage} />
                </>
            )}
        </section>
    );
}

export function Payroll() {
    const { user } = useAuth();
    const canFormat = user?.role === 'payroll' || user?.role === 'admin';
    const canDownload = user?.permissions?.payroll_access === true;
    const sections = [
        ...(canDownload ? [{ to: '/payroll/payefts', label: 'PayEFTs download' }] : []),
        ...(canFormat ? [{ to: '/payroll/nsf', label: 'NSF file format' }] : []),
    ];
    // The portal's sticky bar draws these; the app only says what they are.
    useAppSections(sections);
    if (!sections.length) {
        return (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-6 text-amber-900">
                <h2 className="text-xl font-semibold">Payroll access required</h2>
            </div>
        );
    }

    return (
        <Routes>
            {/* Absolute: a relative target under the catch-all resolves beneath the bad address and loops. */}
            {canDownload && <Route path="payefts" element={<PayEftsDownload />} />}
            {canFormat && <Route path="nsf" element={<NsfFormatter />} />}
            <Route path="*" element={<Navigate to={sections[0].to} replace />} />
        </Routes>
    );
}

function NsfFormatter() {
    const { addToast } = useToast();
    const [selectedFile, setSelectedFile] = useState<File | null>(null);
    const [processing, setProcessing] = useState(false);
    const [error, setError] = useState('');
    const [result, setResult] = useState<PayrollResponse | null>(null);

    const acceptedTypes = '.xlsx,.xls,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
        const nextFile = event.target.files?.[0] || null;
        setError('');
        setResult(null);
        if (!nextFile) {
            setSelectedFile(null);
            return;
        }
        const extension = nextFile.name.split('.').pop()?.toLowerCase();
        if (!extension || !['xlsx', 'xls'].includes(extension)) {
            setSelectedFile(null);
            setError('Please choose an Excel workbook (.xlsx or .xls).');
            return;
        }
        setSelectedFile(nextFile);
    };

    const handleProcess = async () => {
        if (!selectedFile) {
            setError('Choose an Excel workbook to continue.');
            return;
        }

        setProcessing(true);
        setError('');
        setResult(null);

        try {
            const fileData = await fileToBase64(selectedFile);
            const response = await apiClient.post<PayrollResponse>('/payroll/reformat', {
                file_name: selectedFile.name,
                file_data: fileData,
                mime_type: selectedFile.type || 'application/octet-stream',
            });
            setResult(response);
            addToast('NSF file formatted successfully.', 'success');
        } catch (err) {
            const message = (err as Error)?.message || 'Unable to create the NSF file format.';
            setError(message);
            addToast(message, 'error');
        } finally {
            setProcessing(false);
        }
    };

    const handleDownload = () => {
        if (!result) return;
        const blob = base64ToBlob(result.file_data, result.mime_type);
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = result.file_name;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    return (
        <section className="app-panel p-6">
            <h2 className="text-xl font-semibold text-gray-900">NSF file format</h2>
            <p className="mt-2 text-sm text-gray-600">
                Upload the TechOne payroll deduction export to create the NSF-formatted workbook.
            </p>
            <div className="mt-4 flex flex-wrap items-end gap-4">
                <label className="block text-sm font-medium text-gray-700">
                    Source workbook
                    <input
                        type="file"
                        accept={acceptedTypes}
                        onChange={handleFileChange}
                        className="mt-1 block w-full max-w-md rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 file:mr-4 file:rounded-full file:border-0 file:bg-amber-50 file:px-4 file:py-1.5 file:text-sm file:font-semibold file:text-amber-700 hover:file:bg-amber-100"
                    />
                </label>
                <button
                    type="button"
                    onClick={handleProcess}
                    disabled={processing || !selectedFile}
                    className="toolbar-button toolbar-button-primary"
                >
                    {processing && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
                    {processing ? 'Processing…' : 'Create NSF file'}
                </button>
            </div>
            <div role="status" className="mt-3 text-sm">
                {error && <p className="text-red-700">{error}</p>}
                {result && (
                    <div className="flex flex-wrap items-center gap-4">
                        <p className="text-emerald-800">{result.file_name} is ready.</p>
                        <button type="button" onClick={handleDownload} className="toolbar-button">
                            <Icon name="download" />
                            Download NSF file
                        </button>
                    </div>
                )}
            </div>
        </section>
    );
}
