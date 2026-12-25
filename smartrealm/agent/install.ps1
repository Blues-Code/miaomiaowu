# SmartRealm Agent One-Line Installer for Windows PowerShell
# Usage:
#   $env:SR_SERVER="https://sub.example.com"; $env:SR_TOKEN="SR-xxxx"; $env:SR_NAME="Office PC"; irm https://sub.example.com/agent/install.ps1 | iex
$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 defaults to TLS 1.0/1.1, which Caddy (TLS 1.2/1.3) rejects.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072

$Server = ($env:SR_SERVER).TrimEnd("/")
$Token  = $env:SR_TOKEN
$Name   = $env:SR_NAME

if (-not $Server -or -not $Token) {
    Write-Error "Please set `$env:SR_SERVER and `$env:SR_TOKEN first."
    exit 1
}

$InstallDir = Join-Path $env:LOCALAPPDATA "SmartRealm"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$BinName = "smartrealm-agent-windows-amd64.exe"
$Target  = Join-Path $InstallDir "smartrealm-agent.exe"
$BinUrl  = "$Server/agent/$BinName"
$SumUrl  = "$Server/agent/SHA256SUMS.txt"
$SigUrl  = "$Server/agent/SHA256SUMS.txt.sig"
$SumsPath = Join-Path $InstallDir "SHA256SUMS.txt.tmp"
$SigPath  = Join-Path $InstallDir "SHA256SUMS.txt.sig.tmp"

Write-Host "[1/3] Downloading $BinName & signed manifest ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $SumUrl -OutFile $SumsPath -UseBasicParsing
Invoke-WebRequest -Uri $SigUrl -OutFile $SigPath -UseBasicParsing
Invoke-WebRequest -Uri $BinUrl -OutFile $Target -UseBasicParsing

Write-Host "[2/3] Verifying offline Ed25519 signature & SHA256 ..." -ForegroundColor Cyan
try {
    $Sums = Get-Content $SumsPath -Raw
    $Line = ($Sums -split "`n") | Where-Object { $_ -match [regex]::Escape($BinName) } | Select-Object -First 1
    if (-not $Line) { throw "$BinName missing from SHA256SUMS.txt" }
    $Expected = ($Line.Trim() -split "\s+")[0].ToLower()
    $Actual   = (Get-FileHash -Path $Target -Algorithm SHA256).Hash.ToLower()
    if ($Actual -ne $Expected) {
        Remove-Item -Force $Target
        throw "SHA256 mismatch! expected=$Expected actual=$Actual"
    }
    $vp = Start-Process -FilePath $Target `
        -ArgumentList @("verify-release", "--sums", $SumsPath, "--sig", $SigPath, "--file", $Target, "--name", $BinName) `
        -Wait -PassThru -WindowStyle Hidden
    if ($vp.ExitCode -ne 0) {
        Remove-Item -Force $Target
        throw "Ed25519 offline release signature verification FAILED!"
    }
    Write-Host "      Ed25519 signature + SHA256 verified OK." -ForegroundColor Green
} catch {
    Remove-Item -Force -ErrorAction SilentlyContinue $SumsPath, $SigPath, $Target
    Write-Error $_
    exit 1
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $SumsPath, $SigPath
}

Write-Host "[3/3] Enrolling device with SmartRealm ..." -ForegroundColor Cyan
$ArgsList = @("enroll", "--server", $Server, "--token", $Token)
if ($Name) { $ArgsList += @("--name", $Name) }
& $Target @ArgsList
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "`nStarting SmartRealm Agent & registering logon autostart ..." -ForegroundColor Green
$TaskName = "SmartRealmAgent"
try {
    schtasks /Create /TN $TaskName /TR "`"$Target`" run" /SC ONLOGON /RL LIMITED /IT /F | Out-Null
    schtasks /Run /TN $TaskName | Out-Null
    Write-Host "Registered scheduled task '$TaskName' and started in desktop session!" -ForegroundColor Green
} catch {
    Start-Process -FilePath $Target -ArgumentList "run" -WindowStyle Hidden
    Write-Host "Installed at $Target and started in background!" -ForegroundColor Green
}
Write-Host "Refresh SmartRealm console to view live status." -ForegroundColor Green
