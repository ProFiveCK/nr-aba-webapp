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

# Reuse only the pinned SFTP connection. Never run the general sync commands.
$connection = @(Get-Content -LiteralPath $SessionScript | Where-Object { $_ -match '^\s*open\s+' })
if ($connection.Count -ne 1 -or $connection[0] -notmatch '^\s*open\s+sftp://' -or
    $connection[0] -notmatch '\s-hostkey=' -or $connection[0] -match '\s-hostkey=["'']?\*') {
    throw 'Expected one SFTP connection with a pinned host key.'
}

[void][IO.Directory]::CreateDirectory($history)
$lock = [IO.File]::Open((Join-Path $state 'sync.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    [void][IO.Directory]::CreateDirectory($stage)
    $commands = @(
        'option batch abort'
        'option confirm off'
        $connection[0]
        "synchronize local `"$stage`" `"/saas-in/CES/HRP/PayEFTs`" -filemask=`"*>=3D|*/.git*;*.tmp;*.part;~*;desktop.ini`" -criteria=none -preservetime -resumesupport=on -transfer=binary -rawtransfersettings ExcludeEmptyDirectories=on"
        'exit'
    )
    $commands | & $WinSCP /ini=nul /nointeractiveinput 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'WinSCP could not complete the PayEFTs transfer.' }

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
