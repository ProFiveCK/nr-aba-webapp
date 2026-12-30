# Run as Administrator.
# Opens port 8088 for the SFTP Sync Web Service to the web app's backend only.
# Example: .\setup-firewall.ps1 -BackendAddress 192.168.1.20
param([Parameter(Mandatory)][string]$BackendAddress)

Remove-NetFirewallRule -DisplayName "SFTP Sync Web Service" -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName "SFTP Sync Web Service" `
    -Direction Inbound `
    -Protocol TCP `
    -LocalPort 8088 `
    -RemoteAddress $BackendAddress `
    -Action Allow `
    -Enabled True `
    -Profile Any | Out-Null

Write-Host "Port 8088 now accepts connections from $BackendAddress only."
