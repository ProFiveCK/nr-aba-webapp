# Run as the sync service account. Keep the state directory private and on the
# same volume as PayEFTs so a completed file can be published by atomic rename.
param(
    [string]$SessionScript = $env:PAYEFTS_SESSION_SCRIPT,
    [string]$WinSCP = "${env:ProgramFiles(x86)}\WinSCP\WinSCP.com",
    [string]$Root = 'E:\SaaS'
)

$ErrorActionPreference = 'Stop'
$destination = Join-Path $Root 'saas-in\CES\HRP\PayEFTs'
$state = Join-Path $Root '.payefts-state'
$history = Join-Path $state 'hashes'
$stage = Join-Path $state ([guid]::NewGuid().ToString('N'))

# Read the pinned connection and the scheduled date-folder exclusions. The
# general sync command itself is never executed by the Payroll worker.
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
$mask = $Matches[1].Replace('./CES/HRP/;','')
if ($mask -notmatch '%TIMESTAMP-45D#yyyymm%\?\?/' -or $mask -notmatch '^[a-zA-Z0-9*>=|%;#?./~_-]+$') {
    throw 'Expected the dated-folder exclusions from the scheduled script.'
}

[void][IO.Directory]::CreateDirectory($history)
$lock = [IO.File]::Open((Join-Path $state 'sync.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    [void][IO.Directory]::CreateDirectory($stage)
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
        [IO.File]::WriteAllLines($scriptPath, $commands, [Text.UTF8Encoding]::new($true))
        $process.StartInfo.FileName = $WinSCP
        $process.StartInfo.Arguments = '/ini=nul /nointeractiveinput /script="' + $scriptPath + '"'
        $process.StartInfo.UseShellExecute = $false
        $process.StartInfo.CreateNoWindow = $true
        $process.StartInfo.RedirectStandardInput = $true
        $process.StartInfo.RedirectStandardOutput = $true
        $process.StartInfo.RedirectStandardError = $true
        [void]$process.Start()
        $process.StandardInput.Close()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(120000)) {
            & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F 2>&1 | Out-Null
            throw 'WinSCP timed out'
        }
        if ($process.ExitCode -ne 0) { throw "WinSCP exit code $($process.ExitCode)" }
    } finally {
        $process.Dispose()
        [IO.File]::Delete($scriptPath)
    }

    # Seed the history from files already delivered by the old schedule.
    [void][IO.Directory]::CreateDirectory($destination)
    foreach ($existing in Get-ChildItem -LiteralPath $destination -File -Recurse -Force) {
        $hash = (Get-FileHash -LiteralPath $existing.FullName -Algorithm SHA256).Hash
        [IO.File]::WriteAllText((Join-Path $history $hash), '')
    }

    $downloaded = 0
    $duplicates = 0
    $conflicts = 0
    foreach ($file in Get-ChildItem -LiteralPath $stage -File -Recurse -Force) {
        $target = Join-Path $destination $file.FullName.Substring($stage.Length + 1)
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
        $marker = Join-Path $history $hash
        if ([IO.File]::Exists($target) -and (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ne $hash) {
            $conflicts++
            continue
        }
        if ([IO.File]::Exists($marker)) {
            $duplicates++
            continue
        }
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Move($file.FullName, $target)
        [IO.File]::WriteAllText($marker, '')
        $downloaded++
    }
    @{
        success = $true
        downloaded = $downloaded
        duplicates = $duplicates
        conflicts = $conflicts
    }
}
finally {
    $lock.Dispose()
    if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) }
}
