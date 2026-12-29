# Payroll PayEFTs download

Payroll users with the payroll_access permission can request a download after confirming the final filenames. The app calls the Windows service at POST /payroll/payefts. The general SaaS action in Tools requires the administrator role.

## Setup

1. Check that the scheduled task and the general manual sync both use a WinSCP mask excluding ./CES/HRP/.
2. Install sync-payefts.ps1 beside sftp-sync-web-service.ps1. When updating the listener, retain its current port and general script path. The copy in this repository contains a placeholder for the general script.
3. Set PAYEFTS_SESSION_SCRIPT in the Windows service environment to the absolute path of the existing WinSCP text script. The worker reads the pinned SFTP connection and the general sync mask. It reuses the dated-folder exclusions and removes the HRP exclusion only for its fixed PayEFTs path. The service account needs access to the script, the SSH key, WinSCP.com and the E: drive. The worker defaults to the WinSCP installation under Program Files (x86).
4. Give the service account write access to the PayEFTs destination and a private state directory at E:\SaaS\.payefts-state. Keep the state directory off user shares. Limit access to the listener to the application backend and use a protected network connection. The existing general service endpoint relies on network restrictions.
5. Configure the same randomly generated secret in the Windows service environment and the backend's .env.prod as PAYEFTS_SYNC_TOKEN. Use a separate secret from the SFTP credentials. Configure SFTP_SYNC_METHOD=direct, WINDOWS_SYNC_URL for the existing listener, and SYNC_ALLOWED_HOSTS with its exact hostname or IP. The Payroll endpoint uses the same origin with its own fixed path.
6. Restart the listener with the new environment and recreate the backend container to apply its configuration. Deploy the frontend build. A missing token or a non-direct sync method disables Payroll downloads.

## Verification

- Confirm that a Payroll account can see the new action, and that a request without the service token receives HTTP 403. The general SaaS trigger should still reject a non-admin account.
- With an approved test file, confirm that Payroll downloads it to E:\SaaS\saas-in\CES\HRP\PayEFTs. Check the count and the payroll.payefts.completed audit entry. Repeat after a remote rename and verify that the second run reports a duplicate.
- The worker stages the last three days of eligible files, preserving subdirectories. As with the scheduled job, a recently modified file inside an excluded older date folder is skipped. It keeps a SHA-256 marker for each file already in the destination and each new download. Retain these markers when archiving. Files archived before the first run are outside the initial scan. Review recent archives for duplicates before first use.
- A same-name file with different contents counts as a conflict and leaves the original in place. The webapp checks download progress every three seconds and displays the last result for the signed-in user on reload. If a request is unconfirmed, check the share before retrying.
