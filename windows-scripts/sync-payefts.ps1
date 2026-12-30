# Downloads the Payroll PayEFTs files for the listener. Run as the sync service
# account. Keep the state directory private and on the same volume as PayEFTs
# so a completed file is published by rename.
#
# Every run ends with a saved result under results\<request ID>.json, also when
# it fails, so the web app can collect the outcome after a dropped connection.
# This file must stay ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
param(
    [string]$SessionScript = $env:PAYEFTS_SESSION_SCRIPT,
    [string]$WinSCP = "${env:ProgramFiles(x86)}\WinSCP\WinSCP.com",
    [string]$Root = 'E:\SaaS',
    [string]$RequestId = [guid]::NewGuid().ToString(),
    # Self-test only: use this folder as the finished download.
    [string]$StagedFrom
)

$ErrorActionPreference = 'Stop'
if ($RequestId -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'Invalid request ID.' }
$RequestId = $RequestId.ToLowerInvariant()
$destination = [IO.Path]::Combine($Root, 'saas-in', 'CES', 'HRP', 'PayEFTs')
$state = Join-Path $Root '.payefts-state'
$history = Join-Path $state 'hashes'
$results = Join-Path $state 'results'
$logs = Join-Path $state 'logs'
$resultPath = Join-Path $results ($RequestId + '.json')
$stage = Join-Path $state ('stage-' + [guid]::NewGuid().ToString('N'))
$winScpLimitMs = 300000

foreach ($folder in $history, $results, $logs) { [void][IO.Directory]::CreateDirectory($folder) }
# A repeated request returns the saved result. It never downloads twice.
if ([IO.File]::Exists($resultPath)) { return [IO.File]::ReadAllText($resultPath) | ConvertFrom-Json }

# reason names the step that failed: busy, setup, connect, timeout, transfer,
# access or copy. The web app turns it into a message for Payroll.
$result = [ordered]@{
    requestId = $RequestId; success = $false; reason = 'access'
    downloaded = 0; duplicates = 0; alreadyPresent = 0; seenBefore = 0; conflicts = 0; failed = 0
    files = @(); seconds = 0; finishedAt = ''
}
# Every staged file with what happened to it: copied, present, duplicate
# (with the name it was delivered under), conflict or failed.
$files = New-Object 'Collections.Generic.List[object]'

# A marker is named after a file's SHA-256 and holds the name those contents
# were first delivered under. Markers from earlier versions are empty.
function Set-Marker([string]$Hash, [string]$Name) {
    $path = Join-Path $history $Hash
    if (![IO.File]::Exists($path) -or !(Get-Item -LiteralPath $path -Force).Length) { [IO.File]::WriteAllText($path, $Name) }
}
$problem = ''
$clock = [Diagnostics.Stopwatch]::StartNew()
$lock = $null
try {
    try { $lock = [IO.File]::Open((Join-Path $state 'sync.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch {
        if ($_.Exception.GetBaseException() -is [IO.IOException]) { $result.reason = 'busy' }
        throw
    }

    # Holding the lock, anything left here belongs to a run that was killed.
    # Its WinSCP script holds the connection line, so remove it.
    Get-ChildItem -LiteralPath $state -Force |
        Where-Object { $_.Name -match '^(stage-)?[0-9a-f]{32}(\.txt)?$' } |
        Remove-Item -Recurse -Force
    Get-ChildItem -LiteralPath $results, $logs -File |
        Where-Object { $_.Name -ne 'runs.log' -and $_.LastWriteTimeUtc -lt [datetime]::UtcNow.AddDays(-30) } |
        Remove-Item -Force

    [void][IO.Directory]::CreateDirectory($stage)
    if ($StagedFrom) {
        Copy-Item -Path (Join-Path $StagedFrom '*') -Destination $stage -Recurse -Force
    } else {
        $result.reason = 'setup'
        # Read the pinned connection and the scheduled date-folder exclusions.
        # The general sync command itself is never executed here.
        $session = Get-Content -LiteralPath $SessionScript
        $connection = @($session | Where-Object { $_ -match '^\s*open\s+' })
        if ($connection.Count -ne 1 -or $connection[0] -notmatch '^\s*open\s+sftp://' -or
            $connection[0] -notmatch '\s-hostkey=' -or $connection[0] -match '\s-hostkey=["'']?\*') {
            throw 'Expected one SFTP connection with a pinned host key.'
        }
        $syncLines = @($session | Where-Object { $_ -match '^\s*synchronize\s+local\s+' })
        if ($syncLines.Count -ne 1 -or $syncLines[0] -notmatch '-filemask="(\*>=3D\|\./CES/HRP/;[^"]+)"') {
            throw 'Expected the general 3-day mask with the CES/HRP exclusion.'
        }
        $mask = $Matches[1].Replace('./CES/HRP/;', '')
        if ($mask -notmatch '%TIMESTAMP-45D#yyyymm%\?\?/' -or $mask -notmatch '^[a-zA-Z0-9*>=|%;#?./~_-]+$') {
            throw 'Expected the dated-folder exclusions from the scheduled script.'
        }
        if (![IO.File]::Exists($WinSCP)) { throw 'WinSCP.com is missing.' }

        $commands = @(
            'option batch abort'
            'option confirm off'
            $connection[0]
            "synchronize local `"$stage`" `"/saas-in/CES/HRP/PayEFTs`" -filemask=`"$mask`" -criteria=none -preservetime -resumesupport=on -transfer=binary -rawtransfersettings ExcludeEmptyDirectories=on"
            'exit'
        )
        $scriptPath = Join-Path $state ([guid]::NewGuid().ToString('N') + '.txt')
        $process = New-Object Diagnostics.Process
        try {
            [IO.File]::WriteAllLines($scriptPath, $commands, (New-Object Text.UTF8Encoding($true)))
            $process.StartInfo.FileName = $WinSCP
            $process.StartInfo.Arguments = '/ini=nul /nointeractiveinput /script="' + $scriptPath +
                '" /log="' + (Join-Path $logs "winscp-$RequestId.log") + '"'
            $process.StartInfo.UseShellExecute = $false
            $process.StartInfo.CreateNoWindow = $true
            $process.StartInfo.RedirectStandardInput = $true
            $process.StartInfo.RedirectStandardOutput = $true
            $process.StartInfo.RedirectStandardError = $true
            $result.reason = 'connect'
            [void]$process.Start()
            $process.StandardInput.Close()
            $stdout = $process.StandardOutput.ReadToEndAsync()
            $stderr = $process.StandardError.ReadToEndAsync()
            if (!$process.WaitForExit($winScpLimitMs)) {
                $result.reason = 'timeout'
                & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F 2>&1 | Out-Null
                throw 'WinSCP timed out.'
            }
            if ($process.ExitCode -ne 0) {
                if ($stdout.GetAwaiter().GetResult() -match 'Session started|Active session') { $result.reason = 'transfer' }
                throw "WinSCP exit code $($process.ExitCode)."
            }
        } finally {
            $process.Dispose()
            [IO.File]::Delete($scriptPath)
        }
    }

    # Remember the contents of every file already in the folder, however it got
    # there. Each file is hashed once: indexed-names.txt lists the ones already
    # done. (indexed.txt is from the version that did not record names.)
    $result.reason = 'access'
    [void][IO.Directory]::CreateDirectory($destination)
    $indexPath = Join-Path $state 'indexed-names.txt'
    $indexed = New-Object 'Collections.Generic.HashSet[string]'
    if ([IO.File]::Exists($indexPath)) {
        foreach ($line in [IO.File]::ReadAllLines($indexPath)) { [void]$indexed.Add($line) }
    }
    foreach ($existing in Get-ChildItem -LiteralPath $destination -File -Recurse -Force) {
        $relative = $existing.FullName.Substring($destination.Length + 1)
        $key = '{0}|{1}|{2}' -f $existing.Length, $existing.LastWriteTimeUtc.Ticks, $relative
        if ($indexed.Contains($key)) { continue }
        try {
            Set-Marker (Get-FileHash -LiteralPath $existing.FullName -Algorithm SHA256).Hash $relative
            [IO.File]::AppendAllText($indexPath, $key + [Environment]::NewLine)
        } catch { }   # Open in another program: indexed on the next run.
    }

    $result.reason = 'copy'
    foreach ($file in Get-ChildItem -LiteralPath $stage -File -Recurse -Force) {
        $name = $file.FullName.Substring($stage.Length + 1)
        try {
            $target = Join-Path $destination $name
            $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
            $marker = Join-Path $history $hash
            if ([IO.File]::Exists($target)) {
                if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -eq $hash) {
                    Set-Marker $hash $name
                    $result.alreadyPresent++
                    $files.Add([ordered]@{ name = $name; result = 'present' })
                } else {
                    $result.conflicts++
                    $files.Add([ordered]@{ name = $name; result = 'conflict' })
                }
            } elseif ([IO.File]::Exists($marker)) {
                # Same contents delivered before: renamed in SaaS, a second copy
                # in this download, or since moved out of the folder.
                $result.seenBefore++
                $files.Add([ordered]@{ name = $name; result = 'duplicate'; sameAs = [IO.File]::ReadAllText($marker).Trim() })
            } else {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
                [IO.File]::Move($file.FullName, $target)
                # A moved file keeps the private staging folder's permissions.
                # Give it the Banking folder's, or the staff cannot see it.
                if ($env:OS -eq 'Windows_NT') {
                    $null = & "$env:SystemRoot\System32\icacls.exe" $target /reset /q
                    if ($LASTEXITCODE) { throw 'Could not give the file the permissions of the folder.' }
                }
                Set-Marker $hash $name
                $result.downloaded++
                $files.Add([ordered]@{ name = $name; result = 'copied' })
            }
        } catch {
            $result.failed++
            $files.Add([ordered]@{ name = $name; result = 'failed' })
            $problem = $_.Exception.GetBaseException().Message
        }
    }
    if ($result.failed) { throw "Could not copy $($result.failed) file(s): $problem" }
    $result.success = $true
    $result.reason = ''
} catch {
    $problem = $_.Exception.GetBaseException().Message
} finally {
    if ($lock) { $lock.Dispose() }
    try { if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) } } catch { }
}

$result.duplicates = $result.alreadyPresent + $result.seenBefore
$result.files = $files.GetRange(0, [math]::Min(200, $files.Count)).ToArray()
$result.seconds = [math]::Round($clock.Elapsed.TotalSeconds, 1)
$result.finishedAt = [datetime]::UtcNow.ToString('o')
[IO.File]::WriteAllText($resultPath, ($result | ConvertTo-Json -Compress -Depth 4))
# The local log also keeps the error text. It stays on this server.
$result.error = $problem
[IO.File]::AppendAllText((Join-Path $logs 'runs.log'), ($result | ConvertTo-Json -Compress -Depth 4) + [Environment]::NewLine)
$result.Remove('error')
[pscustomobject]$result
