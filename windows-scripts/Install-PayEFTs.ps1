# Installs the listener and the Payroll worker from this folder. Run in an
# elevated Windows PowerShell, when no download is running.
#
#   .\Install-PayEFTs.ps1            compares the server with this folder
#   .\Install-PayEFTs.ps1 -Action Install
#
# Install runs the worker self-test, backs up the installed files, replaces
# them, restarts the listener and restores the backup if the check fails.
[CmdletBinding()]
param([ValidateSet('Check', 'Install')][string]$Action = 'Check')

$ErrorActionPreference = 'Stop'
$taskName = 'SFTPSyncWebService'
$installDir = 'C:\Scripts'
$batch = 'C:\SFTP\t1-sftp-batch.bat'
$state = 'E:\SaaS\.payefts-state'
$private = Join-Path $env:ProgramData 'SaaS-PayEFTs'
$tokenFile = Join-Path $private 'token.txt'
$base = 'http://localhost:8088'
$files = 'sftp-sync-web-service.ps1', 'sync-payefts.ps1'

function Get-Hash([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
}

# The listener must be up, running this folder's worker, and refusing callers without the token.
function Test-Listener {
    $health = Invoke-RestMethod -Uri "$base/health" -TimeoutSec 10
    if ($health.status -ne 'healthy') { throw 'The listener is not healthy.' }
    if ($health.payEftsWorker -ne (Get-Hash (Join-Path $PSScriptRoot 'sync-payefts.ps1'))) {
        throw 'The listener is not running the worker from this folder.'
    }
    try {
        Invoke-RestMethod -Method Post -Uri "$base/payroll/payefts" -MaximumRedirection 0 -TimeoutSec 10 | Out-Null
    } catch {
        if ([int]$_.Exception.Response.StatusCode -eq 403) { return }
        throw
    }
    throw 'The Payroll route accepted a request without the token.'
}

if ($Action -eq 'Check') {
    foreach ($name in $files) {
        $installed = Get-Hash (Join-Path $installDir $name)
        $status = 'Different'
        if (!$installed) { $status = 'Missing' }
        elseif ($installed -eq (Get-Hash (Join-Path $PSScriptRoot $name))) { $status = 'Matches' }
        Write-Host "$name : $status"
    }
    # The general sync batch is not installed by this script. Report drift only.
    $status = 'Different'
    if ((Get-Hash $batch) -eq (Get-Hash (Join-Path $PSScriptRoot 't1-sftp-batch.bat'))) { $status = 'Matches' }
    Write-Host "t1-sftp-batch.bat : $status"
    try { Test-Listener; Write-Host 'Listener: healthy, current worker, token required.' }
    catch { Write-Host "Listener: $($_.Exception.Message)" }
    return
}

[void](Get-ScheduledTask -TaskName $taskName)
& (Join-Path $PSScriptRoot 'Test-PayEFTs.ps1') | Select-Object -Last 1
foreach ($name in $files) {
    $tokens = $null
    $parseErrors = $null
    [void][Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot $name), [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw "Cannot parse $name." }
}

# First install only: private folders for SYSTEM and administrators, and a new token.
foreach ($path in $private, $state) {
    if (Test-Path -LiteralPath $path) { continue }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in 'S-1-5-18', 'S-1-5-32-544') {
        $sid = New-Object Security.Principal.SecurityIdentifier($id)
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    }
    [void][IO.Directory]::CreateDirectory($path)
    Set-Acl -LiteralPath $path -AclObject $acl
}
$newToken = !(Test-Path -LiteralPath $tokenFile)
if ($newToken) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    [IO.File]::WriteAllText($tokenFile, [Convert]::ToBase64String($bytes))
}

$backup = Join-Path $private ('backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
[void][IO.Directory]::CreateDirectory($backup)
foreach ($name in $files) {
    $installed = Join-Path $installDir $name
    if (Test-Path -LiteralPath $installed) { Copy-Item -LiteralPath $installed -Destination $backup }
}

function Start-Listener {
    Start-ScheduledTask -TaskName $taskName
    $deadline = [datetime]::UtcNow.AddSeconds(20)
    while ($true) {
        Start-Sleep -Seconds 2
        try { Test-Listener; return }
        catch { if ([datetime]::UtcNow -gt $deadline) { throw } }
    }
}

Stop-ScheduledTask -TaskName $taskName
try {
    foreach ($name in $files) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $installDir -Force }
    Start-Listener
} catch {
    $reason = $_.Exception.Message
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    foreach ($name in $files) {
        $saved = Join-Path $backup $name
        if (Test-Path -LiteralPath $saved) { Copy-Item -LiteralPath $saved -Destination $installDir -Force }
    }
    Start-ScheduledTask -TaskName $taskName
    throw "Install failed and the previous files were restored: $reason"
}
Write-Host "Installed. Previous files: $backup"
if ($newToken) { Write-Host "Set PAYEFTS_SYNC_TOKEN on the backend to the value in $tokenFile. Keep it private." }
