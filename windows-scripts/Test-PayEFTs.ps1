# Self-test for sync-payefts.ps1. It needs no SaaS connection and touches only
# a temporary folder: a local folder stands in for the finished download.
$ErrorActionPreference = 'Stop'
$worker = Join-Path $PSScriptRoot 'sync-payefts.ps1'
$root = Join-Path ([IO.Path]::GetTempPath()) ('payefts-test-' + [guid]::NewGuid().ToString('N'))
$remote = Join-Path $root 'remote'
$destination = [IO.Path]::Combine($root, 'saas-in', 'CES', 'HRP', 'PayEFTs')
$state = Join-Path $root '.payefts-state'

function Sync([string]$Id = [guid]::NewGuid().ToString()) {
    $result = @(& $worker -Root $root -StagedFrom $remote -RequestId $Id)
    if ($result.Count -ne 1) { throw "Expected one result, got $($result.Count)." }
    $result[0]
}
function Expect($result, [hashtable]$values) {
    foreach ($name in $values.Keys) {
        if ("$($result.$name)" -ne "$($values[$name])") {
            throw "${name}: expected '$($values[$name])', got '$($result.$name)'."
        }
    }
}
# The outcome recorded for one file, as "result" or "result=name it matches".
function Outcome($result, [string]$Name) {
    $file = @($result.files | Where-Object { $_.name -eq $Name })
    if ($file.Count -ne 1) { throw "Expected one entry for $Name, got $($file.Count)." }
    if ($file[0].sameAs) { return "$($file[0].result)=$($file[0].sameAs)" }
    $file[0].result
}
function Same([string]$Label, $actual, $expected) {
    if ("$actual" -ne "$expected") { throw "${Label}: expected '$expected', got '$actual'." }
}
function Put([string]$Folder, [string]$Name, [string]$Text) {
    $path = Join-Path $Folder $Name
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path, $Text)
}

try {
    Put $remote 'a.txt' 'one'
    Put $remote (Join-Path 'sub' 'b.txt') 'two'

    # Windows: give the staging folder a permission the Banking folder lacks
    # (dial-up users, S-1-5-1), as the private state folder has on the server.
    if ($env:OS -eq 'Windows_NT') {
        [void][IO.Directory]::CreateDirectory($state)
        $null = & "$env:SystemRoot\System32\icacls.exe" $state /grant '*S-1-5-1:(OI)(CI)R' /q
        if ($LASTEXITCODE) { throw 'Could not prepare the staging folder.' }
    }

    'New files are copied, keeping subfolders.'
    $first = Sync
    Expect $first @{ success = $true; reason = ''; downloaded = 2; duplicates = 0; conflicts = 0 }
    if ($env:OS -eq 'Windows_NT') {
        $rules = (Get-Acl -LiteralPath (Join-Path $destination 'a.txt')).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if ($rules | Where-Object { $_.IdentityReference.Value -eq 'S-1-5-1' }) { throw 'A copied file kept the permissions of the staging folder.' }
    }
    Same 'a.txt' (Outcome $first 'a.txt') 'copied'
    Same 'b.txt' (Outcome $first (Join-Path 'sub' 'b.txt')) 'copied'
    if ([IO.File]::ReadAllText((Join-Path $destination (Join-Path 'sub' 'b.txt'))) -ne 'two') { throw 'b.txt was not published.' }

    'A second run finds them already in the folder.'
    $second = Sync
    Expect $second @{ success = $true; downloaded = 0; alreadyPresent = 2; seenBefore = 0; duplicates = 2 }
    Same 'a.txt' (Outcome $second 'a.txt') 'present'

    'A file renamed in SaaS is not delivered twice.'
    Move-Item -LiteralPath (Join-Path $remote 'a.txt') -Destination (Join-Path $remote 'renamed.txt')
    $renamed = Sync
    Expect $renamed @{ success = $true; downloaded = 0; alreadyPresent = 1; seenBefore = 1; duplicates = 2 }
    Same 'renamed.txt' (Outcome $renamed 'renamed.txt') 'duplicate=a.txt'
    if ([IO.File]::Exists((Join-Path $destination 'renamed.txt'))) { throw 'The renamed file was published.' }

    'A file moved out of the folder is not delivered again.'
    Remove-Item -LiteralPath (Join-Path $destination 'a.txt')
    Expect (Sync) @{ success = $true; downloaded = 0; seenBefore = 1 }

    'A file placed in the folder by hand is recognised by its contents.'
    Put $destination 'manual.txt' 'three'
    Put $remote 'other-name.txt' 'three'
    $manual = Sync
    Expect $manual @{ success = $true; downloaded = 0; seenBefore = 2 }
    Same 'other-name.txt' (Outcome $manual 'other-name.txt') 'duplicate=manual.txt'
    Remove-Item -LiteralPath (Join-Path $remote 'other-name.txt')

    'Two copies of the same contents in one download: one is copied, the other names it.'
    Put $remote 'twin-1.txt' 'pair'
    Put $remote 'twin-2.txt' 'pair'
    $twins = Sync
    Expect $twins @{ success = $true; downloaded = 1; seenBefore = 2 }
    Same 'twin-1.txt' (Outcome $twins 'twin-1.txt') 'copied'
    Same 'twin-2.txt' (Outcome $twins 'twin-2.txt') 'duplicate=twin-1.txt'
    Remove-Item -LiteralPath (Join-Path $remote 'twin-1.txt'), (Join-Path $remote 'twin-2.txt')

    'A marker from an earlier version has no name: the file is still skipped.'
    Put $remote 'old-marker.txt' 'legacy'
    $legacyHash = (Get-FileHash -LiteralPath (Join-Path $remote 'old-marker.txt') -Algorithm SHA256).Hash
    [IO.File]::WriteAllText((Join-Path (Join-Path $state 'hashes') $legacyHash), '')
    Same 'old-marker.txt' (Outcome (Sync) 'old-marker.txt') 'duplicate'
    Remove-Item -LiteralPath (Join-Path $remote 'old-marker.txt')

    'Same name with different contents is a conflict and the original stays.'
    Put $remote (Join-Path 'sub' 'b.txt') 'changed'
    $conflict = Sync
    Expect $conflict @{ success = $true; downloaded = 0; conflicts = 1 }
    Same 'b.txt' (Outcome $conflict (Join-Path 'sub' 'b.txt')) 'conflict'
    if ([IO.File]::ReadAllText((Join-Path $destination (Join-Path 'sub' 'b.txt'))) -ne 'two') { throw 'The conflict overwrote the original.' }

    'A repeated request returns the saved result without downloading again.'
    Put $remote 'late.txt' 'four'
    $repeated = Sync $conflict.requestId
    Expect $repeated @{ success = $true; downloaded = 0; conflicts = 1; seconds = $conflict.seconds }
    Same 'b.txt in the saved result' (Outcome $repeated (Join-Path 'sub' 'b.txt')) 'conflict'
    if ([IO.File]::Exists((Join-Path $destination 'late.txt'))) { throw 'A repeated request downloaded again.' }

    'Leftovers from a killed run are removed.'
    $stale = Join-Path $state ('stage-' + [guid]::NewGuid().ToString('N'))
    $staleScript = Join-Path $state ([guid]::NewGuid().ToString('N') + '.txt')
    Put $stale 'half.txt' 'partial'
    [IO.File]::WriteAllText($staleScript, 'open')
    Expect (Sync) @{ success = $true; downloaded = 1 }
    if ([IO.Directory]::Exists($stale) -or [IO.File]::Exists($staleScript)) { throw 'Leftovers were not removed.' }
    if ([IO.File]::Exists((Join-Path $destination 'half.txt'))) { throw 'A leftover file was published.' }

    'A run that overlaps another fails as busy, copies nothing and saves its result.'
    Put $remote 'during.txt' 'five'
    $held = [IO.File]::Open((Join-Path $state 'sync.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    try { $busy = Sync } finally { $held.Dispose() }
    Expect $busy @{ success = $false; reason = 'busy'; downloaded = 0 }
    if ([IO.File]::Exists((Join-Path $destination 'during.txt'))) { throw 'A busy run published a file.' }
    $saved = [IO.File]::ReadAllText((Join-Path (Join-Path $state 'results') ($busy.requestId + '.json'))) | ConvertFrom-Json
    Expect $saved @{ success = $false; reason = 'busy' }

    'A missing session script fails as setup.'
    $setup = @(& $worker -Root $root -SessionScript (Join-Path $root 'missing.txt'))[0]
    Expect $setup @{ success = $false; reason = 'setup'; downloaded = 0 }

    'Every run is in the local log.'
    $lines = @([IO.File]::ReadAllLines((Join-Path (Join-Path $state 'logs') 'runs.log')))
    if ($lines.Count -ne 11) { throw "Expected 11 log lines, got $($lines.Count)." }
    if (!($lines[-1] | ConvertFrom-Json).error) { throw 'The failed run has no error text in the log.' }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
'PayEFTs worker self-test passed.'
