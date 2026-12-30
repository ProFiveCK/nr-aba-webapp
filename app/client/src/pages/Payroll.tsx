import { useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useAuth } from '../contexts/useAuth';
import { useToast } from '../contexts/useToast';
import { Icon } from '../components/Ui';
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

type PayEftsStatus =
    | { status: 'idle' }
    | { status: 'processing' | 'unconfirmed'; requestId: string }
    | { status: 'completed'; requestId: string; completedAt: string; downloaded: number; duplicates: number; conflicts: number };

const payEftsPath = '/payroll/payefts/sync';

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
                    : '');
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
        <section className="app-panel p-6">
            <h2 className="text-xl font-semibold text-gray-900">SaaS PayEFTs</h2>
            <p className="mt-2 text-sm text-gray-600">
                Download files modified in the last 3 days to the shared CES\HRP\PayEFTs folder.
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
                {result && (
                    <>
                        <p className="text-gray-800">
                            {new Date(result.completedAt).toLocaleString()} · Downloaded {result.downloaded} · Skipped {result.duplicates} with matching contents
                        </p>
                        {result.conflicts > 0 && (
                            <p className="mt-1 text-amber-800">
                                {result.conflicts} skipped due to filename conflicts.
                                Check the shared folder before processing these payments.
                            </p>
                        )}
                    </>
                )}
            </div>
        </section>
    );
}

export function Payroll() {
    const { user } = useAuth();
    const canFormat = user?.role === 'payroll' || user?.role === 'admin';
    const canDownload = user?.permissions?.payroll_access === true;
    if (!canFormat && !canDownload) {
        return (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-6 text-amber-900">
                <h2 className="text-xl font-semibold">Payroll access required</h2>
            </div>
        );
    }

    return (
        <section className="space-y-6">
            {canDownload && <PayEftsDownload />}
            {canFormat && <NsfFormatter />}
        </section>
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
        <div className="space-y-6">
            <div className="app-panel p-6">
                <div className="max-w-3xl">
                    <h2 className="text-2xl font-semibold text-gray-900">NSF File Format</h2>
                    <p className="mt-2 text-sm text-gray-600">
                        Upload the TechOne payroll deduction export, run the existing payroll formatting script, and download the NSF-formatted workbook.
                    </p>
                </div>

                <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_280px]">
                    <div className="rounded-2xl border border-dashed border-gray-300 bg-gray-50 p-6">
                        <label className="block text-sm font-medium text-gray-700">
                            Source workbook
                            <input
                                type="file"
                                accept={acceptedTypes}
                                onChange={handleFileChange}
                                className="mt-3 block w-full rounded-lg border border-gray-300 bg-white px-3 py-3 text-sm text-gray-700 file:mr-4 file:rounded-full file:border-0 file:bg-amber-50 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-amber-700 hover:file:bg-amber-100"
                            />
                        </label>
                        <p className="mt-3 text-xs text-gray-500">
                            Accepted formats: Excel `.xlsx` or `.xls`
                        </p>
                        {selectedFile && (
                            <div className="mt-4 rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-700">
                                <div className="font-medium text-gray-900">{selectedFile.name}</div>
                                <div className="mt-1 text-xs text-gray-500">
                                    {(selectedFile.size / 1024).toFixed(1)} KB
                                </div>
                            </div>
                        )}
                        {error && <p className="mt-4 text-sm text-red-600">{error}</p>}
                    </div>

                    <div className="app-panel flex flex-col justify-between p-6">
                        <button
                            type="button"
                            onClick={handleProcess}
                            disabled={processing || !selectedFile}
                            className="toolbar-button toolbar-button-primary w-full py-3"
                        >
                            {processing && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
                            {processing ? 'Processing…' : 'Create NSF file format'}
                        </button>
                        <button
                            type="button"
                            onClick={handleDownload}
                            disabled={!result}
                            className="toolbar-button mt-3 w-full py-3"
                        >
                            <Icon name="download" />
                            Download NSF file
                        </button>
                    </div>
                </div>
            </div>

            <div className="app-panel p-6">
                <h3 className="text-lg font-semibold text-gray-900">Result</h3>
                {!result ? (
                    <p className="mt-2 text-sm text-gray-500">No processed file yet.</p>
                ) : (
                    <div className="mt-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
                        <p className="text-sm font-medium text-emerald-900">{result.file_name}</p>
                        <p className="mt-1 text-sm text-emerald-800">
                            The workbook is ready. Use the download button above to save the NSF-formatted file.
                        </p>
                    </div>
                )}
            </div>
        </div>
    );
}
