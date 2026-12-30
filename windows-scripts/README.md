# Payroll PayEFTs download

Payroll users with the payroll_access permission can request a download after confirming the final filenames. The app calls the Windows listener, which runs the worker under SYSTEM. The general SaaS action in Tools requires the administrator role.

This folder is the only source for the server's scripts. The earlier one-off scripts (`Payroll-Sync.ps1`, `Repair-PayEFTs.ps1`, `Update-PayEFTs.ps1`, `Inspect-PayEFTs.ps1`, `Test-PayEFTsAccount.ps1`) are replaced by `Install-PayEFTs.ps1`. Delete them from the server.

| File | Installed at | Purpose |
|---|---|---|
| `sftp-sync-web-service.ps1` | `C:\Scripts` | Listener on port 8088 |
| `sync-payefts.ps1` | `C:\Scripts` | Payroll worker |
| `t1-sftp-batch.bat` | `C:\SFTP` | General sync, kept here for reference |
| `Install-PayEFTs.ps1` | run from a copy of this folder | Check and install |
| `Test-PayEFTs.ps1` | run from a copy of this folder | Worker self-test, no SaaS needed |

The WinSCP session script, the SSH key and the service token are never stored here.

## Install or update

Copy this folder to the server. In an elevated Windows PowerShell, when no download is running:

```powershell
.\Install-PayEFTs.ps1
.\Install-PayEFTs.ps1 -Action Install
```

The first command compares the installed files with this folder and checks the listener. Install runs the self-test, backs up the installed listener and worker to `C:\ProgramData\SaaS-PayEFTs\backup-<time>`, replaces them, restarts the `SFTPSyncWebService` task and restores the backup if the listener does not come back healthy with the new worker. `GET /health` reports the SHA-256 of the installed worker as `payEftsWorker`.

On a new server Install also creates the private folders and `C:\ProgramData\SaaS-PayEFTs\token.txt`. Set the same value as `PAYEFTS_SYNC_TOKEN` in the backend's `.env.prod`, with `SFTP_SYNC_METHOD=direct`, `WINDOWS_SYNC_URL` for the listener and `SYNC_ALLOWED_HOSTS` with its exact hostname or IP. Do not send the token by email or chat. A new server also needs the task itself (`install-sync-service.ps1`) and the firewall rule (`setup-firewall.ps1 -BackendAddress <backend IP>`).

The listener expects the WinSCP session script at `C:\SFTP\t1-sftp-sync - 29-12.txt`. The worker reads its pinned SFTP connection and its date-folder exclusions, and removes the `./CES/HRP/` exclusion only for its fixed PayEFTs path. The scheduled task and the general sync must keep that exclusion.

## How a download runs

1. The app sends a request ID. The worker downloads the last three days of eligible files to a private staging folder under `E:\SaaS\.payefts-state`. WinSCP is stopped after five minutes.
2. Each staged file is compared with `E:\SaaS\saas-in\CES\HRP\PayEFTs`:
   - new contents are moved into the folder (downloaded)
   - same name and same contents: already in the folder
   - contents delivered before (renamed in SaaS, a second copy in the same download, or since moved out of the folder): not copied, and the result names the delivered file it matches
   - same name with different contents: a conflict, the original stays
3. The result lists every file with what happened to it. It is saved as `results\<request ID>.json` and returned. If the app's connection drops or the backend restarts, the app collects the saved result by request ID. A repeated request ID returns the saved result and never downloads twice.

The app shows Completed, Failed with a reason, or Unconfirmed. Unconfirmed now means the Windows server could not be reached and has no saved result: check the share before retrying. After a failure that copied nothing it is safe to retry.

| Reason | Meaning |
|---|---|
| `timeout` | WinSCP ran longer than five minutes |
| `connect` | WinSCP could not open the SFTP session |
| `transfer` | The session opened and the transfer then failed |
| `access` | The worker could not open its state folder or the PayEFTs folder |
| `busy` | Another download was running |
| `setup` | The session script or WinSCP.com is missing or not as expected |
| `copy` | Some files could not be moved into the folder |

## Logs and state

All under `E:\SaaS\.payefts-state`, restricted to SYSTEM and administrators. Keep this folder when archiving.

- `logs\runs.log`: one line per run with counts, seconds, the reason and the error text
- `logs\winscp-<request ID>.log`: WinSCP session log, kept 30 days
- `results\`: saved results, kept 30 days
- `hashes\`: one marker per file contents ever seen in the folder, holding the name it was delivered under. Removing a marker allows that file to be delivered again.
- `indexed-names.txt`: files in the folder that are already hashed, so each file is hashed once

The listener logs each request to `C:\Scripts\Logs\sync-web-service-<year><month>.log`.

Files archived out of the PayEFTs folder before the worker first ran are not in `hashes`. Review recent archives for duplicates before first use on a new server.

## Verification

- `.\Install-PayEFTs.ps1` reports all files as matching and the listener as healthy.
- With an approved test file, a Payroll account downloads it and the log shows Downloaded 1. A second request shows it as already in the folder. After a rename in SaaS, the next request lists the new name as not copied, same as the delivered file.
- A request without the service token receives HTTP 403. The general SaaS trigger rejects a non-admin account.

## Access

- Port 8088: allow the backend's address only. The general sync endpoint has no token and relies on this rule. The Payroll token travels over plain HTTP, so keep it on a protected network.
- `C:\SFTP` and `C:\Scripts`: only SYSTEM, administrators and the sync service account may modify them. The session script holds the SSH key passphrase.
