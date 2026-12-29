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
# Fresh private folder per run, so nothing left behind by someone else can be picked up.
$WorkDir  = Join-Path $InstallDir (".install-" + [Guid]::NewGuid().ToString("N"))
$Tmp      = Join-Path $WorkDir "smartrealm-agent.exe"
$SumsPath = Join-Path $WorkDir "SHA256SUMS.txt"
$SigPath  = Join-Path $WorkDir "SHA256SUMS.txt.sig"

# --- BEGIN SmartRealm release verifier (identical in install.ps1 and upgrade.ps1) ---
# Stock Windows PowerShell 5.1 has no Ed25519, so RFC 8032 verification is done here with BigInteger math.
# The downloaded program is never started before its signature and hash were checked by this code.
$ReleasePubHex = "8a29616a39a96386a8339eae37fb1a408c6d15fe87cead5a2426530f3616be1d"
Add-Type -AssemblyName System.Numerics

function ConvertFrom-SrLittleEndian([byte[]]$Bytes) {
    $buf = New-Object byte[] ($Bytes.Length + 1)   # trailing zero keeps the number positive
    [Array]::Copy($Bytes, $buf, $Bytes.Length)
    return (New-Object System.Numerics.BigInteger -ArgumentList (,$buf))
}

function Test-SrEd25519([byte[]]$PublicKey, [byte[]]$Message, [byte[]]$Signature) {
    if ($PublicKey.Length -ne 32 -or $Signature.Length -ne 64) { return $false }
    $BI = [System.Numerics.BigInteger]
    $one = $BI::One; $zero = $BI::Zero; $two = $BI::Parse("2")
    $p = $BI::Pow($two, 255) - $BI::Parse("19")
    $L = $BI::Pow($two, 252) + $BI::Parse("27742317777372353535851937790883648493")
    $mod = { param($v) $r = $BI::Remainder($v, $p); if ($r.Sign -lt 0) { $r + $p } else { $r } }
    $inv = { param($v) $BI::ModPow($v, $p - $two, $p) }
    $d = & $mod ($BI::Parse("-121665") * (& $inv $BI::Parse("121666")))
    $sqrtM1 = $BI::ModPow($two, $BI::Divide($p - $one, $BI::Parse("4")), $p)
    $d2 = & $mod ($d * $two)

    # Decompress a point; returns $null when it is not on the curve.
    $decode = {
        param([byte[]]$enc)
        $raw = [byte[]]$enc.Clone()
        $sign = $raw[31] -shr 7
        $raw[31] = $raw[31] -band 0x7f
        $y = ConvertFrom-SrLittleEndian $raw
        if ($y.CompareTo($p) -ge 0) { return $null }
        $yy = & $mod ($y * $y)
        $xx = & $mod (($yy - $one) * (& $inv (& $mod ($d * $yy + $one))))
        $x = $BI::ModPow($xx, $BI::Divide($p + $BI::Parse("3"), $BI::Parse("8")), $p)
        if ((& $mod ($x * $x - $xx)).Sign -ne 0) { $x = & $mod ($x * $sqrtM1) }
        if ((& $mod ($x * $x - $xx)).Sign -ne 0) { return $null }
        if ($x.IsZero -and $sign -eq 1) { return $null }
        if ([int](-not $x.IsEven) -ne $sign) { $x = & $mod ($p - $x) }
        return ,@($x, $y, $one, (& $mod ($x * $y)))
    }
    $add = {
        param($P1, $Q1)
        $a = & $mod (($P1[1] - $P1[0]) * ($Q1[1] - $Q1[0]))
        $b = & $mod (($P1[1] + $P1[0]) * ($Q1[1] + $Q1[0]))
        $c = & $mod ((& $mod ($P1[3] * $Q1[3])) * $d2)
        $e = & $mod ($P1[2] * $Q1[2] * $two)
        $ee = $b - $a; $ff = $e - $c; $gg = $e + $c; $hh = $b + $a
        return ,@((& $mod ($ee * $ff)), (& $mod ($gg * $hh)), (& $mod ($ff * $gg)), (& $mod ($ee * $hh)))
    }
    $mul = {
        param($Pt, $scalar)
        $res = @($zero, $one, $one, $zero)
        $n = $scalar
        while ($n.Sign -gt 0) {
            if (-not $n.IsEven) { $res = & $add $res $Pt }
            $Pt = & $add $Pt $Pt
            $n = $BI::Divide($n, $two)
        }
        return ,$res
    }

    $rEnc = New-Object byte[] 32; [Array]::Copy($Signature, 0, $rEnc, 0, 32)
    $sEnc = New-Object byte[] 32; [Array]::Copy($Signature, 32, $sEnc, 0, 32)
    $s = ConvertFrom-SrLittleEndian $sEnc
    if ($s.CompareTo($L) -ge 0) { return $false }
    $A = & $decode $PublicKey
    $R = & $decode $rEnc
    if ($null -eq $A -or $null -eq $R) { return $false }
    $hashInput = New-Object byte[] (64 + $Message.Length)
    [Array]::Copy($rEnc, 0, $hashInput, 0, 32)
    [Array]::Copy($PublicKey, 0, $hashInput, 32, 32)
    [Array]::Copy($Message, 0, $hashInput, 64, $Message.Length)
    $sha = [System.Security.Cryptography.SHA512]::Create()
    try { $digest = $sha.ComputeHash($hashInput) } finally { $sha.Dispose() }
    $k = $BI::Remainder((ConvertFrom-SrLittleEndian $digest), $L)

    # Base point: y = 4/5, even x.
    $baseY = & $mod ($BI::Parse("4") * (& $inv $BI::Parse("5")))
    $baseEnc = New-Object byte[] 32
    $yBytes = $baseY.ToByteArray()
    [Array]::Copy($yBytes, $baseEnc, [Math]::Min($yBytes.Length, 32))
    $B = & $decode $baseEnc

    $left = & $mul $B $s
    $right = & $add $R (& $mul $A $k)
    return ((& $mod ($left[0] * $right[2] - $right[0] * $left[2])).Sign -eq 0 -and
            (& $mod ($left[1] * $right[2] - $right[1] * $left[2])).Sign -eq 0)
}

# Throws unless $FilePath is exactly the artifact $NameInSums from a manifest signed with the release key.
function Assert-SrRelease($SumsPath, $SigPath, $FilePath, $NameInSums) {
    $pub = New-Object byte[] 32
    for ($i = 0; $i -lt 32; $i++) { $pub[$i] = [Convert]::ToByte($ReleasePubHex.Substring($i * 2, 2), 16) }
    $msg = [IO.File]::ReadAllBytes($SumsPath)
    $sig = [Convert]::FromBase64String([IO.File]::ReadAllText($SigPath).Trim())
    if (-not (Test-SrEd25519 $pub $msg $sig)) {
        throw "Ed25519 offline release signature verification FAILED!"
    }
    $expected = $null
    foreach ($line in ([Text.Encoding]::UTF8.GetString($msg) -split "`n")) {
        $f = @($line.Trim() -split "\s+")
        if ($f.Count -eq 2 -and $f[1] -ceq $NameInSums) { $expected = $f[0].ToLowerInvariant(); break }
    }
    if (-not $expected) { throw "$NameInSums missing from signed SHA256SUMS.txt" }
    $actual = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $expected) { throw "SHA256 mismatch! expected=$expected actual=$actual" }
}

function Get-SrAgentVersion($ExePath) {
    $outFile = [IO.Path]::GetTempFileName()
    try {
        $null = Start-Process -FilePath $ExePath -ArgumentList "version" -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $outFile
        if ([IO.File]::ReadAllText($outFile) -match "smartrealm-agent v(\d+\.\d+\.\d+)") { return [version]$Matches[1] }
    } catch {
    } finally {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $outFile
    }
    return $null
}

# Refuse replayed older releases: they are validly signed but may bring back fixed vulnerabilities.
function Assert-SrNoDowngrade($NewExe, $InstalledExe) {
    $new = Get-SrAgentVersion $NewExe
    if (-not $new) { throw "verified binary does not report a version; refusing to install" }
    if (-not (Test-Path -LiteralPath $InstalledExe)) { return }
    $cur = Get-SrAgentVersion $InstalledExe
    if (-not $cur -or $new -ge $cur -or $env:SR_ALLOW_DOWNGRADE -eq "1") { return }
    # A deliberate admin rollback: the server confirms (device-signed request) that it publishes this version.
    $rp = Start-Process -FilePath $InstalledExe -ArgumentList @("release-allowed", "--version", "v$new") -Wait -PassThru -WindowStyle Hidden
    if ($rp.ExitCode -eq 0) { return }
    throw "Refusing downgrade v$cur -> v$new. Set `$env:SR_ALLOW_DOWNGRADE=1 to override."
}
# --- END SmartRealm release verifier ---

try {
    New-Item -ItemType Directory -Path $WorkDir | Out-Null
    Write-Host "[1/3] Downloading $BinName & signed manifest ..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $SumUrl -OutFile $SumsPath -UseBasicParsing
    Invoke-WebRequest -Uri $SigUrl -OutFile $SigPath -UseBasicParsing
    Invoke-WebRequest -Uri $BinUrl -OutFile $Tmp -UseBasicParsing

    Write-Host "[2/3] Verifying offline Ed25519 signature & SHA256 ..." -ForegroundColor Cyan
    Assert-SrRelease $SumsPath $SigPath $Tmp $BinName
    Assert-SrNoDowngrade $Tmp $Target
    # A running agent locks its .exe; the scheduled task below starts the new one.
    Get-Process -Name "smartrealm-agent" -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 600
    Move-Item -Force -LiteralPath $Tmp -Destination $Target
    Write-Host "      Ed25519 signature + SHA256 verified OK." -ForegroundColor Green
} catch {
    # Write-Error would already stop here under ErrorActionPreference=Stop.
    Write-Host $_ -ForegroundColor Red
    exit 1
} finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $WorkDir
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
