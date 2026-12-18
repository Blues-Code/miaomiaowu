# SmartRealm Agent Universal Upgrader for Windows PowerShell
# Usage:
#   irm https://sub.example.com/agent/upgrade.ps1 | iex
$ErrorActionPreference = "Stop"

$CfgPath = Join-Path $env:USERPROFILE ".smartrealm-agent\config.json"
$Server = $env:SR_SERVER
if (-not $Server -and (Test-Path $CfgPath)) {
    $Server = (Get-Content $CfgPath -Raw | ConvertFrom-Json).server
}
if (-not $Server) {
    Write-Error "Could not detect server URL from $CfgPath. Set `$env:SR_SERVER first."
    exit 1
}
$Server = $Server.TrimEnd("/")

$InstallDir = Join-Path $env:LOCALAPPDATA "SmartRealm"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$BinName = "smartrealm-agent-windows-amd64.exe"
$Target  = Join-Path $InstallDir "smartrealm-agent.exe"
$Tmp     = "$Target.new"

Write-Host "[1/3] Downloading $BinName ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "$Server/agent/$BinName" -OutFile $Tmp -UseBasicParsing

Write-Host "[2/3] Verifying SHA256 checksum ..." -ForegroundColor Cyan
$Sums = (Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt" -UseBasicParsing).Content
$Line = ($Sums -split "`n") | Where-Object { $_ -match [regex]::Escape($BinName) } | Select-Object -First 1
if ($Line) {
    $Expected = ($Line.Trim() -split "\s+")[0].ToLower()
    $Actual   = (Get-FileHash -Path $Tmp -Algorithm SHA256).Hash.ToLower()
    if ($Actual -ne $Expected) {
        Remove-Item -Force $Tmp
        throw "SHA256 mismatch! expected=$Expected actual=$Actual"
    }
    Write-Host "      SHA256 verified OK." -ForegroundColor Green
}

Write-Host "[3/3] Restarting smartrealm-agent ..." -ForegroundColor Cyan
Get-Process -Name "smartrealm-agent" -ErrorAction SilentlyContinue | Stop-Process -Force
Move-Item -Force $Tmp $Target
& $Target version
Start-Process -FilePath $Target -ArgumentList "run" -WindowStyle Hidden
Write-Host "Upgraded & restarted cleanly!" -ForegroundColor Green
