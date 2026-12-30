# SmartRealm Agent Universal Upgrader for Windows PowerShell
# Usage:
#   irm https://sub.example.com/agent/upgrade.ps1 | iex
# Runs install.ps1 without enrollment: it verifies the offline Ed25519 signature + SHA256 before replacing anything and
# moves a copy installed in the user's folder by earlier versions to Program Files.
# Older releases are refused unless the server currently publishes them or $env:SR_ALLOW_DOWNGRADE="1".
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072

$CfgPath = Join-Path $env:USERPROFILE ".cloudrealm\config.json"
# With a folder of the user's own choice, the settings are kept there.
$Chosen = (Get-ItemProperty -Path "HKLM:\Software\CloudRealm" -ErrorAction SilentlyContinue).InstallDir
if ($Chosen) {
    $Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $ChosenCfg = Join-Path $Chosen "data\$Sid\config.json"
    if (Test-Path $ChosenCfg) { $CfgPath = $ChosenCfg }
}
if (-not (Test-Path $CfgPath)) {
    $LegacyCfg = Join-Path $env:USERPROFILE ".smartrealm-agent\config.json"
    if (Test-Path $LegacyCfg) { $CfgPath = $LegacyCfg }
}
if (-not $env:SR_SERVER -and (Test-Path $CfgPath)) {
    $env:SR_SERVER = (Get-Content $CfgPath -Raw | ConvertFrom-Json).server
}
if (-not $env:SR_SERVER) {
    Write-Host "Could not detect server URL from $CfgPath. Set `$env:SR_SERVER first." -ForegroundColor Red
    exit 1
}
$env:SR_STEP = "upgrade"
Invoke-Expression (Invoke-RestMethod ($env:SR_SERVER.TrimEnd("/") + "/agent/install.ps1"))
