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
function Put([string]$Folder, [string]$Name, [string]$Text) {
    $path = Join-Path $Folder $Name
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path, $Text)
}

try {
    Put $remote 'a.txt' 'one'
    Put $remote (Join-Path 'sub' 'b.txt') 'two'

    'New files are copied, keeping subfolders.'
    Expect (Sync) @{ success = $true; reason = ''; downloaded = 2; duplicates = 0; conflicts = 0 }
    if ([IO.File]::ReadAllText((Join-Path $destination (Join-Path 'sub' 'b.txt'))) -ne 'two') { throw 'b.txt was not published.' }

    'A second run finds them already in the folder.'
    Expect (Sync) @{ success = $true; downloaded = 0; alreadyPresent = 2; seenBefore = 0; duplicates = 2 }

    'A file renamed in SaaS is not delivered twice.'
    Move-Item -LiteralPath (Join-Path $remote 'a.txt') -Destination (Join-Path $remote 'renamed.txt')
    $renamed = Sync
    Expect $renamed @{ success = $true; downloaded = 0; alreadyPresent = 1; seenBefore = 1; duplicates = 2; seenBeforeFiles = 'renamed.txt' }
    if ([IO.File]::Exists((Join-Path $destination 'renamed.txt'))) { throw 'The renamed file was published.' }

    'A file moved out of the folder is not delivered again.'
    Remove-Item -LiteralPath (Join-Path $destination 'a.txt')
    Expect (Sync) @{ success = $true; downloaded = 0; seenBefore = 1 }

    'A file placed in the folder by hand is recognised by its contents.'
    Put $destination 'manual.txt' 'three'
    Put $remote 'other-name.txt' 'three'
    Expect (Sync) @{ success = $true; downloaded = 0; seenBefore = 2 }
    Remove-Item -LiteralPath (Join-Path $remote 'other-name.txt')

    'Same name with different contents is a conflict and the original stays.'
    Put $remote (Join-Path 'sub' 'b.txt') 'changed'
    $conflict = Sync
    Expect $conflict @{ success = $true; downloaded = 0; conflicts = 1; conflictFiles = (Join-Path 'sub' 'b.txt') }
    if ([IO.File]::ReadAllText((Join-Path $destination (Join-Path 'sub' 'b.txt'))) -ne 'two') { throw 'The conflict overwrote the original.' }

    'A repeated request returns the saved result without downloading again.'
    Put $remote 'late.txt' 'four'
    Expect (Sync $conflict.requestId) @{ success = $true; downloaded = 0; conflicts = 1; seconds = $conflict.seconds }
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
    if ($lines.Count -ne 9) { throw "Expected 9 log lines, got $($lines.Count)." }
    if (!($lines[-1] | ConvertFrom-Json).error) { throw 'The failed run has no error text in the log.' }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
'PayEFTs worker self-test passed.'
