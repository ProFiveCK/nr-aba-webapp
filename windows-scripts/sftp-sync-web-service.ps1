# SFTP Sync Web Service
# A small HTTP server for the web app's sync requests. It runs as the
# SFTPSyncWebService scheduled task and handles one request at a time.
# This file must stay ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.

$ListenPort = 8088
$ListenPrefix = "http://+:$ListenPort/"
$SyncScriptPath = 'C:\SFTP\t1-sftp-batch.bat'
$PayEftsWorker = Join-Path $PSScriptRoot 'sync-payefts.ps1'
$PayEftsSessionScript = 'C:\SFTP\t1-sftp-sync - 29-12.txt'
$PayEftsResults = 'E:\SaaS\.payefts-state\results'
$TokenFile = Join-Path $env:ProgramData 'SaaS-PayEFTs\token.txt'
$LogDir = 'C:\Scripts\Logs'
$IdPattern = '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'

# One log file a month. Never log request bodies, tokens or WinSCP commands.
function Log([string]$Message) {
    Write-Host $Message
    try {
        [void][IO.Directory]::CreateDirectory($LogDir)
        $file = Join-Path $LogDir ('sync-web-service-{0:yyyyMM}.log' -f (Get-Date))
        [IO.File]::AppendAllText($file, ('{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Message) + [Environment]::NewLine)
    } catch { }
}

function Test-PayEftsToken($Request) {
    try { $token = [IO.File]::ReadAllText($TokenFile).Trim() } catch { $token = $null }
    return ![string]::IsNullOrWhiteSpace($token) -and $Request.Headers['Authorization'] -ceq "Bearer $token"
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($ListenPrefix)
try {
    $listener.Start()
    Log "Started on port $ListenPort. General sync: $SyncScriptPath"
}
catch {
    Log "Could not start on port $ListenPort. Check the port is free and the URL reservation. $($_.Exception.Message)"
    exit 1
}

while ($listener.IsListening) {
    try {
        $context = $listener.GetContext()
        $request = $context.Request
        $response = $context.Response
        $method = $request.HttpMethod
        $path = $request.Url.LocalPath
        $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
        $response.ContentType = 'application/json'
        Log "$method $path from $($request.RemoteEndPoint)"

        if ($method -eq 'GET' -and $path -eq '/health') {
            $workerHash = ''
            try { $workerHash = (Get-FileHash -LiteralPath $PayEftsWorker -Algorithm SHA256).Hash } catch { }
            $response.StatusCode = 200
            $responseData = @{
                status = 'healthy'
                service = 'SFTP Sync Service'
                timestamp = $timestamp
                syncScript = $SyncScriptPath
                payEftsWorker = $workerHash
            } | ConvertTo-Json
        }
        elseif (($path -in '/payroll/payefts', '/payroll/payefts/result') -and !(Test-PayEftsToken $request)) {
            $response.StatusCode = 403
            $responseData = @{ success = $false } | ConvertTo-Json
        }
        elseif ($method -eq 'POST' -and $path -eq '/payroll/payefts') {
            try {
                $reader = New-Object System.IO.StreamReader($request.InputStream)
                $body = $reader.ReadToEnd()
                $reader.Close()
                $requestId = ''
                try { $requestId = [string]($body | ConvertFrom-Json).requestId } catch { }
                # The installer's check and older backends send no request ID.
                if ($requestId -notmatch $IdPattern) { $requestId = [guid]::NewGuid().ToString() }
                # The worker reports its own failures in the result and saves it under the request ID.
                $result = & $PayEftsWorker -SessionScript $PayEftsSessionScript -RequestId $requestId
                Log "  PayEFTs ${requestId}: success=$($result.success) reason=$($result.reason) downloaded=$($result.downloaded) seconds=$($result.seconds)"
                $response.StatusCode = 200
                $responseData = $result | ConvertTo-Json -Compress -Depth 4
            }
            catch {
                Log "  PayEFTs worker could not run: $($_.Exception.Message)"
                $response.StatusCode = 500
                $responseData = @{ success = $false } | ConvertTo-Json
            }
        }
        elseif ($method -eq 'GET' -and $path -eq '/payroll/payefts/result') {
            $requestId = [string]$request.QueryString['requestId']
            $saved = Join-Path $PayEftsResults ($requestId.ToLowerInvariant() + '.json')
            if ($requestId -match $IdPattern -and [IO.File]::Exists($saved)) {
                $response.StatusCode = 200
                $responseData = [IO.File]::ReadAllText($saved)
            } else {
                $response.StatusCode = 404
                $responseData = @{ success = $false } | ConvertTo-Json
            }
        }
        elseif ($method -eq 'POST' -and $path -eq '/sync-trigger') {
            try {
                $reader = New-Object System.IO.StreamReader($request.InputStream)
                $requestBody = $reader.ReadToEnd()
                $reader.Close()
                $requestData = $null
                if ($requestBody) {
                    try { $requestData = $requestBody | ConvertFrom-Json } catch { Log '  Could not parse the request body.' }
                }

                $syncStartTime = Get-Date
                if (!(Test-Path -LiteralPath $SyncScriptPath -PathType Leaf)) { throw 'General sync batch file missing.' }
                $syncOutput = & $SyncScriptPath 2>&1
                $status = $LASTEXITCODE
                if ($status -ne 0) { throw "General sync failed with exit code $status." }
                $syncDuration = ((Get-Date) - $syncStartTime).TotalSeconds

                $countLine = @($syncOutput | Where-Object { $_ -match '^FILES_SYNCED=[0-9]+$' })
                if ($countLine.Count -ne 1) { throw 'General sync did not return a verified transfer count.' }
                $filesCount = [int]($countLine[0] -replace '^FILES_SYNCED=', '')
                Log "  General sync completed in $syncDuration seconds, $filesCount files."

                $response.StatusCode = 200
                $responseData = @{
                    success = $true
                    message = 'SFTP sync completed successfully'
                    timestamp = $timestamp
                    duration = $syncDuration
                    filesCount = $filesCount
                    requestedBy = $requestData.requestedBy
                } | ConvertTo-Json
            }
            catch {
                Log "  General sync failed: $($_.Exception.Message)"
                $response.StatusCode = 500
                $responseData = @{
                    success = $false
                    error = 'General sync failed. Check the Windows service log.'
                    timestamp = $timestamp
                } | ConvertTo-Json
            }
        }
        else {
            $response.StatusCode = 404
            $responseData = @{ error = 'Not Found'; path = $path; method = $method } | ConvertTo-Json
        }

        $buffer = [System.Text.Encoding]::UTF8.GetBytes($responseData)
        $response.ContentLength64 = $buffer.Length
        $response.OutputStream.Write($buffer, 0, $buffer.Length)
        $response.Close()
    }
    catch {
        # A caller that gave up waiting lands here. The worker's result is already saved.
        Log "Could not answer a request: $($_.Exception.Message)"
        try { $response.Close() } catch { }
    }
}

$listener.Stop()
$listener.Close()
Log 'Stopped.'
