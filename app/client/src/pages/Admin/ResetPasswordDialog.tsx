import { useRef, useState } from 'react';
import { Button, Modal } from '../../components/Ui';
import { apiClient } from '../../lib/api';

type Method = 'temporary_password' | 'email_link';

/**
 * Resets a password one of two ways: a temporary password shown to the
 * administrator to pass on, or a reset link emailed to the account.
 */
export function ResetPasswordDialog({ account, onClose, onTemporaryPassword, onEmailed }: {
    account: { id: string; email: string | null };
    onClose: () => void;
    onTemporaryPassword: (password: string) => void;
    onEmailed: (email: string) => void;
}) {
    const [busy, setBusy] = useState<Method | null>(null);
    const [error, setError] = useState('');
    const running = useRef(false);

    async function reset(method: Method) {
        if (running.current) return;
        running.current = true; setBusy(method); setError('');
        try {
            const result = await apiClient.post<{ temporary_password?: string; emailed_to?: string }>(
                `/reviewers/${account.id}/reset-password`, { method });
            if (result.emailed_to) onEmailed(result.emailed_to);
            else if (result.temporary_password) onTemporaryPassword(result.temporary_password);
        } catch (err) {
            setError((err as Error).message || 'Unable to reset password.');
        } finally { running.current = false; setBusy(null); }
    }

    // Two choices, stacked; the dialog's close button cancels.
    return <Modal title="Reset password" description={account.email ?? undefined} onClose={onClose} closeDisabled={busy !== null} size="sm">
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        <div className="grid gap-2">
            {account.email && (
                <Button onClick={() => reset('email_link')} loading={busy === 'email_link'} disabled={busy !== null}>
                    Email reset link
                </Button>
            )}
            <Button variant="secondary" onClick={() => reset('temporary_password')} loading={busy === 'temporary_password'} disabled={busy !== null}>
                Show temporary password
            </Button>
        </div>
    </Modal>;
}
