# SmartRealm Agent One-Line Installer for Windows PowerShell
# Usage:
#   $env:SR_SERVER="https://sub.example.com"; $env:SR_TOKEN="SR-xxxx"; $env:SR_NAME="Office PC"; irm https://sub.example.com/agent/install.ps1 | iex
$ErrorActionPreference = "Stop"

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

Write-Host "[1/3] Downloading $BinName ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $BinUrl -OutFile $Target -UseBasicParsing

Write-Host "[2/3] Verifying SHA256 checksum ..." -ForegroundColor Cyan
try {
    $Sums = (Invoke-WebRequest -Uri $SumUrl -UseBasicParsing).Content
    $Line = ($Sums -split "`n") | Where-Object { $_ -match [regex]::Escape($BinName) } | Select-Object -First 1
    if ($Line) {
        $Expected = ($Line.Trim() -split "\s+")[0].ToLower()
        $Actual   = (Get-FileHash -Path $Target -Algorithm SHA256).Hash.ToLower()
        if ($Actual -ne $Expected) {
            Remove-Item -Force $Target
            throw "SHA256 mismatch! expected=$Expected actual=$Actual"
        }
        Write-Host "      SHA256 verified OK." -ForegroundColor Green
    }
} catch {
    Write-Error $_
    exit 1
}

Write-Host "[3/3] Enrolling device with SmartRealm ..." -ForegroundColor Cyan
$ArgsList = @("enroll", "--server", $Server, "--token", $Token)
if ($Name) { $ArgsList += @("--name", $Name) }
& $Target @ArgsList
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "`nStarting SmartRealm Agent in background ..." -ForegroundColor Green
Start-Process -FilePath $Target -ArgumentList "run" -WindowStyle Hidden
Write-Host "Installed at $Target and running! Refresh SmartRealm console to view live status." -ForegroundColor Green
