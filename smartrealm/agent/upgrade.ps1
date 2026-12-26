# SmartRealm Agent Universal Upgrader for Windows PowerShell
# Verifies offline Ed25519 release signature + SHA256 before replacing binary.
# Usage:
#   irm https://sub.example.com/agent/upgrade.ps1 | iex
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072

$CfgPath = Join-Path $env:USERPROFILE ".cloudrealm\config.json"
if (-not (Test-Path $CfgPath)) {
    $LegacyCfg = Join-Path $env:USERPROFILE ".smartrealm-agent\config.json"
    if (Test-Path $LegacyCfg) { $CfgPath = $LegacyCfg }
}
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
# Must end with .exe on Windows so Start-Process can execute it for signature pre-flight
$Tmp      = Join-Path $InstallDir "smartrealm-agent.new.exe"
$SumsPath = Join-Path $InstallDir "SHA256SUMS.txt.tmp"
$SigPath  = Join-Path $InstallDir "SHA256SUMS.txt.sig.tmp"

function Invoke-VerifyBinary($ExePath, $Sums, $Sig, $FileToCheck, $NameInSums) {
    $p = Start-Process -FilePath $ExePath `
        -ArgumentList @("verify-release", "--sums", $Sums, "--sig", $Sig, "--file", $FileToCheck, "--name", $NameInSums) `
        -Wait -PassThru -WindowStyle Hidden
    return ($p.ExitCode -eq 0)
}

try {
    Write-Host "[1/4] Downloading signed manifest & offline Ed25519 signature ..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing
    Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt.sig" -OutFile $SigPath -UseBasicParsing

    Write-Host "[2/4] Downloading $BinName ..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$Server/agent/$BinName" -OutFile $Tmp -UseBasicParsing

    Write-Host "[3/4] Verifying offline Ed25519 signature & SHA256 ..." -ForegroundColor Cyan
    $VerifiedWithLocal = $false
    if (Test-Path $Target) {
        try {
            if (Invoke-VerifyBinary $Target $SumsPath $SigPath $Tmp $BinName) {
                $VerifiedWithLocal = $true
                Write-Host "      Ed25519 signature + SHA256 verified OK (trusted local binary)." -ForegroundColor Green
            }
        } catch {}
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
        if (-not (Invoke-VerifyBinary $Tmp $SumsPath $SigPath $Tmp $BinName)) {
            throw "Ed25519 offline release signature verification FAILED!"
        }
        Write-Host "      SHA256 + Ed25519 verified OK." -ForegroundColor Green
    }

    Write-Host "[4/4] Restarting smartrealm-agent ..." -ForegroundColor Cyan
    Get-Process -Name "smartrealm-agent" -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 600
    Move-Item -Force $Tmp $Target
    $TaskName = "SmartRealmAgent"
    try {
        schtasks /Create /TN $TaskName /TR "`"$Target`" run" /SC ONLOGON /RL LIMITED /IT /F | Out-Null
        schtasks /Run /TN $TaskName | Out-Null
    } catch {
        Start-Process -FilePath $Target -ArgumentList "run" -WindowStyle Hidden
    }
    Write-Host "Upgraded & restarted cleanly!" -ForegroundColor Green
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $SumsPath, $SigPath, $Tmp
}
