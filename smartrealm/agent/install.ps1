# SmartRealm Agent One-Line Installer for Windows PowerShell
# Usage:
#   $env:SR_SERVER="https://sub.example.com"; $env:SR_TOKEN="SR-xxxx"; $env:SR_NAME="Office PC"; irm https://sub.example.com/agent/install.ps1 | iex
#
# The program goes to Program Files\CloudRealm\app, where other programs of the user cannot change it, or to the folder in
# $env:SR_DIR (for example "D:\CloudRealm"); later runs keep that folder. This part needs administrator rights: this script starts itself again with SR_STEP=program, Windows asks for confirmation once.
# Everything else (enrollment, autostart) runs as the normal user. upgrade.ps1 runs this script with SR_STEP=upgrade.
$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 defaults to TLS 1.0/1.1, which Caddy (TLS 1.2/1.3) rejects.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072

$Step   = $env:SR_STEP
$env:SR_STEP = $null   # must not leak into a later run in the same window
$Server = "$env:SR_SERVER".TrimEnd("/")
$Token  = $env:SR_TOKEN
$Name   = $env:SR_NAME
$Dir    = "$env:SR_DIR".Trim()

if (-not $Server -or (-not $Token -and -not $Step)) {
    Write-Host "Please set `$env:SR_SERVER and `$env:SR_TOKEN first." -ForegroundColor Red
    exit 1
}

$BinName = "smartrealm-agent-windows-amd64.exe"
$Wow64   = [Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess
$Root    = Join-Path $(if ($Wow64) { $env:ProgramW6432 } else { [Environment]::GetFolderPath("ProgramFiles") }) "CloudRealm"
$Target  = Join-Path $Root "app\SmartRealm.exe"

# Where the client is installed: the folder the user chose, or the default.
function Get-SrInstalled {
    try {
        $hive = [Microsoft.Win32.RegistryKey]::OpenBaseKey("LocalMachine", "Registry64")
        $key  = $hive.OpenSubKey("Software\CloudRealm")
        if ($key) { $chosen = "$($key.GetValue('InstallDir'))" }
        if ($chosen) { return Join-Path $chosen "SmartRealm.exe" }
    } catch {
    }
    return $Target
}

# --- BEGIN SmartRealm release verifier ---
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
        # PowerShell 7 on Unix copies the output through a pipe and may still be writing the file after the process
        # exited; read again for a moment instead of calling a working binary versionless.
        for ($i = 0; $i -lt 20; $i++) {
            if ([IO.File]::ReadAllText($outFile) -match "smartrealm-agent v(\d+\.\d+\.\d+)") { return [version]$Matches[1] }
            Start-Sleep -Milliseconds 100
        }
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

function Test-SrAdmin {
    $me = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
    return $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$TunExitCode = 0

# Administrator part. The working folder is below Program Files, so nothing can be swapped after the check.
function Install-SrProgram {
    $WorkDir  = Join-Path $Root (".install-" + [Guid]::NewGuid().ToString("N"))
    $Tmp      = Join-Path $WorkDir $BinName
    $SumsPath = Join-Path $WorkDir "SHA256SUMS.txt"
    $SigPath  = Join-Path $WorkDir "SHA256SUMS.txt.sig"
    New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
    try {
        Write-Host "[1/3] Downloading $BinName & signed manifest ..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing
        Invoke-WebRequest -Uri "$Server/agent/SHA256SUMS.txt.sig" -OutFile $SigPath -UseBasicParsing
        Invoke-WebRequest -Uri "$Server/agent/$BinName" -OutFile $Tmp -UseBasicParsing

        Write-Host "[2/3] Verifying offline Ed25519 signature & SHA256 ..." -ForegroundColor Cyan
        Assert-SrRelease $SumsPath $SigPath $Tmp $BinName
        Assert-SrNoDowngrade $Tmp (Get-SrInstalled)
        Write-Host "      Ed25519 signature + SHA256 verified OK." -ForegroundColor Green

        $what = "install-program"
        if ($env:SR_TUN_USER) { $what += " --helper" }   # TUN only ever runs from Program Files
        # The dot keeps a trailing backslash away from the quote. A path cannot contain quotes.
        if ($Dir) { $what += " --dir `"" + $Dir.Replace('"', '') + "\.`"" }
        $p = Start-Process -FilePath $Tmp -ArgumentList $what -Wait -PassThru -WindowStyle Hidden
        if ($p.ExitCode -ne 0) { throw "install-program failed with exit code $($p.ExitCode)" }
        # The client switches TUN on for the first time: set up its helper within the same confirmation.
        if ($env:SR_TUN_USER -match '^S-1-[0-9-]+$') {
            $p = Start-Process -FilePath $Target -ArgumentList @("tun-authorize", $env:SR_TUN_USER) -Wait -PassThru -WindowStyle Hidden
            $script:TunExitCode = $p.ExitCode
        }
    } finally {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $WorkDir
    }
}

function Get-SrElevatedCommand {
    $q = { param($s) "'" + "$s".Replace("'", "''") + "'" }
    # Only modules shipped with Windows: the user's own module folder is writable by any program.
    return '$env:PSModulePath = "$PSHOME\Modules"; $env:SR_STEP = ''program''; ' +
        '$env:SR_SERVER = ' + (& $q $Server) + '; $env:SR_ALLOW_DOWNGRADE = ' + (& $q $env:SR_ALLOW_DOWNGRADE) + '; $env:SR_DIR = ' + (& $q $Dir) + '; ' +
        '[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; ' +
        'iex (irm ' + (& $q "$Server/agent/install.ps1") + ')'
}

function Invoke-SrElevated {
    if (-not $Server.StartsWith("https://")) { throw "The server address must start with https://" }
    $sys = [Environment]::GetFolderPath("System")
    if ($Wow64) { $sys = "$env:windir\sysnative" }
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes((Get-SrElevatedCommand)))
    Write-Host "Windows will now ask for administrator rights to install the program ..." -ForegroundColor Cyan
    $p = Start-Process -Verb RunAs -FilePath "$sys\WindowsPowerShell\v1.0\powershell.exe" -Wait -PassThru `
        -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $enc)
    if ($p.ExitCode -ne 0) { throw "The administrator part failed with exit code $($p.ExitCode)" }
}

if ($Step -eq "program") {
    try { Install-SrProgram } catch {
        Write-Host $_ -ForegroundColor Red
        Start-Sleep -Seconds 8   # this window closes right away
        exit 1
    }
    exit $TunExitCode
}

try {
    if ((Test-SrAdmin) -and -not $Wow64) { Install-SrProgram } else { Invoke-SrElevated }
    $Target = Get-SrInstalled
    $now = Get-SrAgentVersion $Target
    if (-not $now) { throw "$Target was not installed" }
    # A copy from an earlier version in the user's folder must not be replaced by an older release either.
    $OldCopy = Join-Path $env:LOCALAPPDATA "SmartRealm\smartrealm-agent.exe"
    if ((Test-Path -LiteralPath $OldCopy) -and $env:SR_ALLOW_DOWNGRADE -ne "1") {
        $was = Get-SrAgentVersion $OldCopy
        if ($was -and $now -lt $was) { throw "The server offers v$now but v$was is in use. Set `$env:SR_ALLOW_DOWNGRADE=1 to override." }
    }
} catch {
    # Write-Error would already stop here under ErrorActionPreference=Stop.
    Write-Host $_ -ForegroundColor Red
    exit 1
}

if ($Step -ne "upgrade") {
    Write-Host "[3/3] Enrolling device with SmartRealm ..." -ForegroundColor Cyan
    $ArgsList = @("enroll", "--server", $Server, "--token", $Token)
    if ($Name) { $ArgsList += @("--name", $Name) }
    & $Target @ArgsList | Out-Host   # the pipe makes PowerShell wait for this windowed program
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "`nStarting SmartRealm Agent & registering logon autostart ..." -ForegroundColor Green
# The new program removes copies left in the user's folder by earlier versions.
Get-Process -Name "SmartRealm", "smartrealm-agent" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 600
$TaskName = "SmartRealmAgent"
# One ready-made command line: Windows PowerShell 5.1 does not escape quotes inside arguments, and the path has a space.
$schtasks = Join-Path ([Environment]::GetFolderPath("System")) "schtasks.exe"
$create = "/Create /TN $TaskName /TR `"\`"$Target\`" run`" /SC ONLOGON /RL LIMITED /IT /F"
$ok = $true
foreach ($line in @($create, "/Run /TN $TaskName")) {
    if ($ok) { $ok = (Start-Process -FilePath $schtasks -ArgumentList $line -Wait -PassThru -WindowStyle Hidden).ExitCode -eq 0 }
}
if (-not $ok) {
    Start-Process -FilePath $Target -ArgumentList "run" -WindowStyle Hidden
    Write-Host "Autostart could not be registered; started in background." -ForegroundColor Yellow
}
Write-Host "Installed at $Target. Refresh SmartRealm console to view live status." -ForegroundColor Green
