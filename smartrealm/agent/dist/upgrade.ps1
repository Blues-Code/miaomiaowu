# SmartRealm Agent Universal Upgrader for Windows PowerShell
# Verifies offline Ed25519 release signature + SHA256 before replacing binary.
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
$BinName  = "smartrealm-agent-windows-amd64.exe"
$Target   = Join-Path $InstallDir "smartrealm-agent.exe"
$Tmp      = "$Target.new"
$SumsPath = Join-Path $InstallDir "SHA256SUMS.txt.tmp"
$SigPath  = Join-Path $InstallDir "SHA256SUMS.txt.sig.tmp"

try {
    Write-Host "[1/4] Downloading signed manifest & offline Ed25519 signature ..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing
    Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt.sig" -OutFile $SigPath -UseBasicParsing

    Write-Host "[2/4] Downloading $BinName ..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$Server/agent/$BinName" -OutFile $Tmp -UseBasicParsing

    Write-Host "[3/4] Verifying offline Ed25519 signature & SHA256 ..." -ForegroundColor Cyan
    $VerifiedWithLocal = $false
    if (Test-Path $Target) {
        & $Target verify-release --sums $SumsPath --sig $SigPath --file $Tmp --name $BinName *> $null
        if ($LASTEXITCODE -eq 0) {
            $VerifiedWithLocal = $true
            Write-Host "      Ed25519 signature + SHA256 verified OK (trusted local binary)." -ForegroundColor Green
        }
    }
    if (-not $VerifiedWithLocal) {
        $Sums = Get-Content $SumsPath -Raw
        $Line = ($Sums -split "`n") | Where-Object { $_ -match [regex]::Escape($BinName) } | Select-Object -First 1
        if (-not $Line) { throw "$BinName missing from SHA256SUMS.txt" }
        $Expected = ($Line.Trim() -split "\s+")[0].ToLower()
        $Actual   = (Get-FileHash -Path $Tmp -Algorithm SHA256).Hash.ToLower()
        if ($Actual -ne $Expected) {
            throw "SHA256 mismatch! expected=$Expected actual=$Actual"
        }
        & $Tmp verify-release --sums $SumsPath --sig $SigPath --file $Tmp --name $BinName
        if ($LASTEXITCODE -ne 0) {
            throw "Ed25519 offline release signature verification FAILED!"
        }
        Write-Host "      SHA256 + Ed25519 verified OK." -ForegroundColor Green
    }

    Write-Host "[4/4] Restarting smartrealm-agent ..." -ForegroundColor Cyan
    Get-Process -Name "smartrealm-agent" -ErrorAction SilentlyContinue | Stop-Process -Force
    Move-Item -Force $Tmp $Target
    & $Target version
    Start-Process -FilePath $Target -ArgumentList "run" -WindowStyle Hidden
    Write-Host "Upgraded & restarted cleanly!" -ForegroundColor Green
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $SumsPath, $SigPath, $Tmp
}
