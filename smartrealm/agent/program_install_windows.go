//go:build windows

package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// The client is installed below Program Files, where only administrators can write. In the user's own directory any
// program of that user could replace it and would run as administrator the next time TUN is used.
//
//	Program Files\CloudRealm\app\SmartRealm.exe   the program
//	ProgramData\CloudRealm\update\                everyone may put a signed release here
//
// The client normally runs without administrator rights and cannot replace itself there. The scheduled task
// updateTaskName runs "SmartRealm.exe apply-update" as SYSTEM: it takes the release from the update directory,
// verifies the signature and installs it only if it is newer. Everything in that directory is untrusted.
//
// If the user chose another directory, the client itself is there instead (install_dir_windows.go) and this copy only
// exists for TUN.

const (
	programExeName   = "SmartRealm.exe"
	updateTaskName   = "CloudRealmUpdate"
	windowsAssetName = "smartrealm-agent-windows-amd64.exe"
	maxReleaseSize   = 64 << 20
	uninstallRegKey  = `Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudRealm`
	oldUninstallKey  = `Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm`

	// Users may create and change files, but not the directory itself.
	sddlUpdateDir = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200af;;;BU)(A;OICIIO;0x1301bf;;;BU)"
)

// Variables only for tests.
var (
	programDataRoot = func() (string, error) { return windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0) }
	probeRelease    = probeAgentBinaryVersion
)

func protectedProgramPath() string {
	root, err := protectedRoot()
	if err != nil {
		return ""
	}
	return filepath.Join(root, "CloudRealm", "app", programExeName)
}

func updateDir() (string, error) {
	root, err := programDataRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "CloudRealm", "update"), nil
}

func currentExe() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil && resolved != "" {
		exe = resolved
	}
	return exe
}

func isProtectedProgram(exe string) bool {
	p := protectedProgramPath()
	return p != "" && strings.EqualFold(filepath.Clean(exe), p)
}

// runsWithoutWriteAccess: installed in the protected directory, but not running as administrator.
func runsWithoutWriteAccess() bool { return isProtectedProgram(currentExe()) && !processElevated() }

// upgradeStagingPath is where a downloaded release waits for its installation.
func upgradeStagingPath(exePath string) (string, error) {
	if !isProtectedProgram(exePath) || processElevated() {
		return exePath + ".new", nil
	}
	dir := filepath.Join(agentDataDir(), "update")
	return filepath.Join(dir, programExeName), os.MkdirAll(dir, 0o700)
}

func ensureProgramDirs() error {
	program := protectedProgramPath()
	update, err := updateDir()
	if err != nil {
		return err
	}
	if program == "" {
		return errors.New("无法定位 Program Files")
	}
	app := filepath.Dir(program)
	for _, d := range []struct{ path, sddl string }{
		{filepath.Dir(app), sddlShared}, {app, sddlShared},
		{filepath.Dir(update), sddlShared}, {update, sddlUpdateDir},
	} {
		if err := secureDir(d.path, d.sddl); err != nil {
			return fmt.Errorf("创建受保护的程序目录失败: %w", err)
		}
	}
	return nil
}

// putProgram replaces the protected program. A running one can be renamed but not overwritten.
func putProgram(raw []byte, accept func(path string) error) error {
	return putProgramAt(protectedProgramPath(), raw, accept)
}

func putProgramAt(target string, raw []byte, accept func(path string) error) error {
	stale, _ := filepath.Glob(target + ".old-*")
	for _, p := range stale {
		_ = os.Remove(p) // still running: next time
	}
	next := target + ".new"
	_ = os.Remove(next)
	if err := os.WriteFile(next, raw, 0o755); err != nil {
		return err
	}
	defer os.Remove(next)
	if err := accept(next); err != nil {
		return err
	}
	old := fmt.Sprintf("%s.old-%d", target, time.Now().UnixNano())
	err := os.Rename(target, old)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	hadOld := err == nil
	if err := os.Rename(next, target); err != nil {
		if hadOld {
			_ = os.Rename(old, target)
		}
		return err
	}
	return nil
}

// installRelease puts a signed release into the protected directory unless it is not newer than minVersion.
func installRelease(raw, sums []byte, sig, minVersion string) error {
	if err := verifyReleaseArtifactWithPubKey(releaseVerifyPubKeyHex, sums, sig, windowsAssetName, raw); err != nil {
		return err
	}
	if err := ensureProgramDirs(); err != nil {
		return err
	}
	return putProgram(raw, func(path string) error {
		v, err := probeRelease(context.Background(), path)
		if err != nil {
			return fmt.Errorf("新版本自检失败: %w", err)
		}
		if compareSemver(v, minVersion) <= 0 {
			return fmt.Errorf("%s 不比已安装的 %s 新，已忽略", v, minVersion)
		}
		return nil
	})
}

// cmdInstallProgram copies the running, already verified program to where it is installed. Used by the installers.
//
//	--dir D:\CloudRealm   用户选的目录；不带就沿用上次的位置
//	--helper              自选目录之外，再在受保护目录里放一份给 TUN 用
//	--error-file          失败时把原因写进这个文件，给安装界面显示（命令行输出的中文在那里会乱码）
func cmdInstallProgram(args []string) (err error) {
	fs := flag.NewFlagSet("install-program", flag.ContinueOnError)
	desktop := fs.Bool("desktop", false, "Create a desktop shortcut")
	helper := fs.Bool("helper", false, "Also install the protected copy that TUN needs")
	choice := fs.String("dir", "", "Installation directory")
	errorFile := fs.String("error-file", "", "Write the reason of a failure to this file")
	if err := fs.Parse(args); err != nil {
		return err
	}
	defer func() {
		if err != nil && *errorFile != "" {
			_ = os.WriteFile(*errorFile, utf16File(err.Error()), 0o600)
		}
	}()
	if !processElevated() {
		return errors.New("install-program 需要管理员权限")
	}
	raw, err := os.ReadFile(currentExe())
	if err != nil {
		return err
	}
	old := chosenInstallDir()
	dir := old
	if *choice != "" {
		if dir, err = resolveInstallDir(*choice); err != nil {
			return err
		}
	}
	protected := dir == "" || *helper || needsProtectedCopy()
	if protected {
		if err := installProtectedCopy(raw); err != nil {
			return err
		}
	}
	if dir != "" {
		if err := putChosenProgram(dir, raw); err != nil {
			return err
		}
	}
	// 安装界面把自带的内核解在本程序旁边，要跟着装过去，那个临时目录随后会删掉。
	for _, d := range []struct {
		use bool
		dir string
	}{{protected, filepath.Dir(protectedProgramPath())}, {dir != "", dir}} {
		if d.use {
			if err := installCoreBundle(filepath.Dir(currentExe()), d.dir); err != nil {
				return err
			}
		}
	}
	// 新位置装好、记下之后才删旧的，中途失败时原来的还能用
	if err := rememberInstallDir(dir); err != nil {
		return fmt.Errorf("记录安装目录失败: %w", err)
	}
	if !strings.EqualFold(old, dir) {
		removeChosenProgram(old)
	}
	if !protected {
		removeProtectedCopy()
	}
	if err := registerProgram(*desktop); err != nil {
		fmt.Fprintf(os.Stderr, "warning: %v\n", err)
	}
	fmt.Printf("Installed %s\n", installedProgramPath())
	return nil
}

// utf16File 编码成 NSIS 能读的文本：UTF-16，带文件头，一行。
func utf16File(s string) []byte {
	raw := []byte{0xff, 0xfe}
	for _, u := range utf16.Encode([]rune(strings.ReplaceAll(s, "\n", "；"))) {
		raw = append(raw, byte(u), byte(u>>8))
	}
	return raw
}

// installProtectedCopy installs the program below Program Files, together with its update task.
func installProtectedCopy(raw []byte) error {
	if err := ensureProgramDirs(); err != nil {
		return err
	}
	if !isProtectedProgram(currentExe()) {
		if err := putProgram(raw, func(string) error { return nil }); err != nil {
			return err
		}
	}
	if err := registerUpdateTask(); err != nil {
		fmt.Fprintf(os.Stderr, "warning: %v\n", err) // updates then ask for administrator rights
	}
	return nil
}

// cmdApplyUpdate runs as SYSTEM from the update task, or as administrator after the user confirmed.
func cmdApplyUpdate() error {
	if !processElevated() || !isProtectedProgram(currentExe()) {
		return errors.New("apply-update 只能由已安装的程序以管理员权限运行")
	}
	return applyPendingUpdate()
}

func applyPendingUpdate() error {
	dir, err := updateDir()
	if err != nil {
		return err
	}
	var files [3][]byte
	for i, f := range []struct {
		name  string
		limit int64
	}{{windowsAssetName, maxReleaseSize}, {"SHA256SUMS.txt", 1 << 16}, {"SHA256SUMS.txt.sig", 4096}} {
		if files[i], err = readRegular(filepath.Join(dir, f.name), f.limit); err != nil {
			return err
		}
	}
	return installRelease(files[0], files[1], string(files[2]), "v"+agentVersion)
}

func readRegular(path string, limit int64) ([]byte, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() > limit {
		return nil, fmt.Errorf("%s 不是有效的更新文件", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}

// commitBinaryUpgrade installs a staged release and restarts into it.
func commitBinaryUpgrade(st *stagedUpgrade, beforeExec func(), interactive bool) error {
	target := installedProgramPath()
	installed := isProtectedProgram(st.ExePath)
	inPlace := func() error { return atomicSwapAndRestart(st.ExePath, st.TmpPath, beforeExec, interactive) }

	if isChosenProgram(st.ExePath) { // 装在用户自选的目录里：就在那里更新
		refreshProtectedCopy(st)
		return inPlace()
	}
	var err error
	switch {
	case processElevated():
		var raw []byte
		if raw, err = readRegular(st.TmpPath, maxReleaseSize); err == nil {
			err = installRelease(raw, st.Sums, st.Sig, "v"+agentVersion)
		}
		if err == nil && !installed {
			if rerr := errors.Join(registerUpdateTask(), registerProgram(false)); rerr != nil {
				log.Printf("program: %v", rerr)
			}
		}
	case installed, protectedProgramInstalled(): // 后者：只为 TUN 装过一份，这次更新后就从那里运行
		err = requestProtectedUpdate(st, interactive)
	case interactive:
		// Still in the user's directory. This is the one time the user is asked to confirm the move.
		err = runElevatedInstaller(st)
	default:
		return inPlace()
	}
	if err != nil {
		if installed {
			return err
		}
		log.Printf("program: not moved to the protected directory, updating in place: %v", err)
		return inPlace()
	}
	_ = os.Remove(st.TmpPath)
	return startReplacement(target, beforeExec, interactive)
}

func protectedProgramInstalled() bool {
	_, err := os.Stat(protectedProgramPath())
	return err == nil
}

// requestProtectedUpdate hands the release to the update task and waits until it is installed.
func requestProtectedUpdate(st *stagedUpgrade, interactive bool) error {
	raw, err := readRegular(st.TmpPath, maxReleaseSize)
	if err != nil {
		return err
	}
	dir, err := updateDir()
	if err != nil {
		return err
	}
	for name, body := range map[string][]byte{windowsAssetName: raw, "SHA256SUMS.txt": st.Sums, "SHA256SUMS.txt.sig": []byte(st.Sig)} {
		p := filepath.Join(dir, name)
		_ = os.Remove(p)
		if err := os.WriteFile(p, body, 0o644); err != nil {
			return fmt.Errorf("准备更新文件失败: %w", err)
		}
	}
	want := sha256.Sum256(raw)
	cmd := exec.Command(systemTool("schtasks.exe"), "/Run", "/TN", updateTaskName)
	hideSubprocessWindow(cmd)
	err = cmd.Run()
	if err == nil {
		if waitForProgram(want, nil, 60*time.Second) {
			return nil
		}
		err = errors.New("更新任务没有完成")
	}
	if !interactive {
		return fmt.Errorf("自动安装更新失败（%w），请在客户端里点击安装并允许管理员确认", err)
	}
	log.Printf("program: update task failed (%v), asking for administrator rights", err)
	proc, err := runAsAdmin(protectedProgramPath(), "apply-update")
	if err != nil {
		return err
	}
	defer windows.CloseHandle(proc)
	if !waitForProgram(want, &proc, 2*time.Minute) {
		return errors.New("新版本没有装上，已保留当前版本")
	}
	return nil
}

// waitForProgram waits until the installed program has the wanted content, or proc ended without that.
func waitForProgram(want [32]byte, proc *windows.Handle, limit time.Duration) bool {
	matches := func() bool {
		raw, err := os.ReadFile(protectedProgramPath())
		return err == nil && sha256.Sum256(raw) == want
	}
	var seen time.Time
	for deadline := time.Now().Add(limit); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		ended := false
		if proc != nil {
			ev, _ := windows.WaitForSingleObject(*proc, 0)
			ended = ev == windows.WAIT_OBJECT_0
		}
		if info, err := os.Stat(protectedProgramPath()); err == nil && (ended || !info.ModTime().Equal(seen)) {
			seen = info.ModTime()
			if matches() {
				return true
			}
		}
		if ended {
			return false
		}
	}
	return matches()
}

func systemTool(name string) string {
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return name
	}
	return filepath.Join(dir, name)
}

func powershellPath() string { return systemTool(`WindowsPowerShell\v1.0\powershell.exe`) }

func encodePowerShell(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, 0, len(units)*2)
	for _, u := range units {
		raw = append(raw, byte(u), byte(u>>8))
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func psQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func runPowerShell(script string) error {
	cmd := exec.Command(powershellPath(), "-NoProfile", "-NonInteractive", "-EncodedCommand",
		encodePowerShell("$ErrorActionPreference='Stop'; $env:PSModulePath=\"$PSHOME\\Modules\"; "+script))
	hideSubprocessWindow(cmd)
	// Any program of the user can set these variables; .NET would load a library from COR_PROFILER_PATH.
	cmd.Env = slices.DeleteFunc(os.Environ(), func(kv string) bool {
		kv = strings.ToUpper(kv)
		return strings.HasPrefix(kv, "COR_") || strings.HasPrefix(kv, "COMPLUS_") || strings.HasPrefix(kv, "PSMODULEPATH=")
	})
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

const updateTaskXML = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>CloudRealm: verify and install a downloaded update</Description></RegistrationInfo>
<Principals><Principal id="A"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><Hidden>true</Hidden>
<ExecutionTimeLimit>PT10M</ExecutionTimeLimit></Settings>
<Actions Context="A"><Exec><Command>%s</Command><Arguments>apply-update</Arguments></Exec></Actions>
</Task>`

// registerUpdateTask creates the task that updates the protected copy.
func registerUpdateTask() error {
	xml := fmt.Sprintf(updateTaskXML, strings.ReplaceAll(protectedProgramPath(), "&", "&amp;"))
	// Everyone may start the task; it only ever installs newer signed releases.
	if err := runPowerShell(fmt.Sprintf(`$s=New-Object -ComObject Schedule.Service; $s.Connect();
$t=$s.GetFolder('\').RegisterTask(%s,%s,6,'SYSTEM',$null,5);
$t.SetSecurityDescriptor('D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;BU)',0)`, psQuote(updateTaskName), psQuote(xml))); err != nil {
		return fmt.Errorf("更新任务没有建好，以后更新会要求管理员确认: %w", err)
	}
	return nil
}

// registerProgram creates the shortcuts and the entry in Windows Settings.
func registerProgram(desktop bool) error {
	target := installedProgramPath()
	links := []string{}
	if dir, err := windows.KnownFolderPath(windows.FOLDERID_CommonPrograms, 0); err == nil {
		links = append(links, filepath.Join(dir, shortcutName))
	}
	if dir, err := windows.KnownFolderPath(windows.FOLDERID_PublicDesktop, 0); err == nil {
		link := filepath.Join(dir, shortcutName)
		if _, err := os.Stat(link); desktop || err == nil { // 已有的也要改到新位置
			links = append(links, link)
		}
	}
	var errLinks error
	for _, l := range links {
		errLinks = errors.Join(errLinks, createShortcut(l, target))
	}
	if errLinks != nil {
		errLinks = fmt.Errorf("快捷方式没有建好: %w", errLinks)
	}

	k, _, err := registry.CreateKey(registry.LOCAL_MACHINE, uninstallRegKey, registry.SET_VALUE)
	if err != nil {
		return errors.Join(errLinks, err)
	}
	defer k.Close()
	for name, v := range map[string]string{
		"DisplayName": "灵域 · CloudRealm", "Publisher": "灵域 · CloudRealm", "DisplayIcon": target,
		"InstallLocation": filepath.Dir(target), "UninstallString": `"` + target + `" uninstall-program`,
	} {
		err = errors.Join(err, k.SetStringValue(name, v))
	}
	return errors.Join(errLinks, err, k.SetDWordValue("NoModify", 1), k.SetDWordValue("NoRepair", 1))
}

const shortcutName = "灵域.lnk"

// runAsAdmin starts exe after the user confirmed the Windows prompt.
func runAsAdmin(exe, args string) (windows.Handle, error) {
	type shellExecuteInfo struct {
		cbSize       uint32
		fMask        uint32
		hwnd         windows.Handle
		lpVerb       *uint16
		lpFile       *uint16
		lpParameters *uint16
		lpDirectory  *uint16
		nShow        int32
		hInstApp     windows.Handle
		lpIDList     uintptr
		lpClass      *uint16
		hkeyClass    windows.Handle
		dwHotKey     uint32
		hIcon        windows.Handle
		hProcess     windows.Handle
	}
	verb, _ := windows.UTF16PtrFromString("runas")
	file, err := windows.UTF16PtrFromString(exe)
	if err != nil {
		return 0, err
	}
	params, err := windows.UTF16PtrFromString(args)
	if err != nil {
		return 0, err
	}
	const seeMaskNoCloseProcess = 0x40
	info := shellExecuteInfo{fMask: seeMaskNoCloseProcess, lpVerb: verb, lpFile: file, lpParameters: params}
	info.cbSize = uint32(unsafe.Sizeof(info))
	ok, _, callErr := windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW").Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 || info.hProcess == 0 {
		return 0, fmt.Errorf("没有获得管理员权限: %w", callErr)
	}
	return info.hProcess, nil
}

// elevatedInstallScript runs only the administrator part of install.ps1. The script itself must be the one listed in the
// signed manifest; it then verifies the release on its own.
func elevatedInstallScript(server, scriptSHA256, dir string) string {
	return "$ErrorActionPreference='Stop'; $env:PSModulePath=\"$PSHOME\\Modules\"; $env:SR_STEP='program'; $env:SR_SERVER=" + psQuote(server) + "; $env:SR_DIR=" + psQuote(dir) +
		"; [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; " +
		"$b=(New-Object Net.WebClient).DownloadData(" + psQuote(server+"/agent/install.ps1") + "); " +
		"$h=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-',''); " +
		"if ($h -ne " + psQuote(scriptSHA256) + ") { exit 3 }; iex ([Text.Encoding]::UTF8.GetString($b))"
}

// signedHash returns the hash of a file listed in the signed manifest.
func signedHash(sums []byte, sig, name string) (string, error) {
	if err := verifyReleaseSignatureWithPubKey(releaseVerifyPubKeyHex, sums, sig); err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(sums), "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[1] == name {
			if raw, err := hex.DecodeString(f[0]); err == nil && len(raw) == sha256.Size {
				return f[0], nil
			}
		}
	}
	return "", fmt.Errorf("签名清单里没有 %s", name)
}

// oldCustomDir 是旧版安装包里用户自选的目录：本程序正从那里运行，且不是旧版的默认位置。
// 更新时继续装在那里，不替用户换地方。
func oldCustomDir() string {
	here := filepath.Dir(currentExe())
	local, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil || strings.EqualFold(here, filepath.Join(local, "Programs", "SmartRealm")) || !strings.EqualFold(here, oldSetupDir()) {
		return ""
	}
	return here
}

// oldSetupDir 是旧版安装包记下的安装目录。
func oldSetupDir() string {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\SmartRealm`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, err := k.GetStringValue("InstallDir")
	if err != nil || !filepath.IsAbs(v) {
		return ""
	}
	return filepath.Clean(v)
}

func runElevatedInstaller(st *stagedUpgrade) error {
	server := strings.TrimRight(st.Server, "/")
	if !strings.HasPrefix(server, "https://") {
		return errors.New("服务器地址不是 https，不以管理员身份运行安装脚本")
	}
	hash, err := signedHash(st.Sums, st.Sig, "install.ps1")
	if err != nil {
		return err
	}
	proc, err := runAsAdmin(powershellPath(), "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand "+encodePowerShell(elevatedInstallScript(server, hash, oldCustomDir())))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(proc)
	if ev, _ := windows.WaitForSingleObject(proc, uint32((5 * time.Minute).Milliseconds())); ev != windows.WAIT_OBJECT_0 {
		return errors.New("安装超时")
	}
	var code uint32
	if err := windows.GetExitCodeProcess(proc, &code); err != nil || code != 0 {
		return fmt.Errorf("安装程序返回 %d", code)
	}
	v, err := probeRelease(context.Background(), installedProgramPath())
	if err != nil {
		return err
	}
	if compareSemver(v, "v"+agentVersion) <= 0 {
		return fmt.Errorf("装好的版本 %s 不比当前新", v)
	}
	return nil
}

// handOverToProtectedProgram lets old shortcuts and autostart entries end up in the installed program.
func handOverToProtectedProgram() bool {
	exe, target := currentExe(), installedProgramPath()
	if exe == "" || target == "" || strings.EqualFold(filepath.Clean(exe), target) {
		return false
	}
	if _, err := os.Stat(target); err != nil {
		return false
	}
	v, err := probeRelease(context.Background(), target)
	if err != nil || compareSemver(v, "v"+agentVersion) < 0 {
		return false
	}
	return exec.Command(target, os.Args[1:]...).Start() == nil
}

// adoptProtectedProgram removes what earlier versions installed in the user's directory. Not as administrator: the
// paths come from places the user's programs can change.
func adoptProtectedProgram() {
	self := installedProgramPath()
	if processElevated() || !strings.EqualFold(filepath.Clean(currentExe()), self) {
		return
	}
	local, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return
	}
	setupDir := filepath.Join(local, "Programs", "SmartRealm")
	if v := oldSetupDir(); v != "" {
		setupDir = v
	}
	found := removeOldProgram(filepath.Join(local, "SmartRealm", "smartrealm-agent.exe"))
	oldExe := filepath.Join(setupDir, programExeName)
	stays := strings.EqualFold(oldExe, self) // 新版仍装在原来自选的目录里
	if stays || removeOldProgram(oldExe) {
		found = found || !stays
		_ = os.Remove(filepath.Join(setupDir, "SmartRealm.ico"))
		_ = os.Remove(filepath.Join(setupDir, "Uninstall.exe"))
		_ = os.Remove(setupDir) // only if empty
		_ = registry.DeleteKey(registry.CURRENT_USER, oldUninstallKey)
		_ = registry.DeleteKey(registry.CURRENT_USER, `Software\SmartRealm`)
		if dir, err := windows.KnownFolderPath(windows.FOLDERID_Programs, 0); err == nil {
			_ = os.Remove(filepath.Join(dir, "灵域", shortcutName))
			_ = os.Remove(filepath.Join(dir, "灵域", "卸载 灵域.lnk"))
			_ = os.Remove(filepath.Join(dir, "灵域"))
		}
		if dir, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, 0); err == nil {
			link := filepath.Join(dir, shortcutName)
			if _, err := os.Stat(link); err == nil {
				if err := createShortcut(link, self); err != nil {
					log.Printf("program: desktop shortcut: %v", err)
				}
			}
		}
	}
	if isLoginAutostartEnabled() && !autostartRuns(self) { // 换了安装目录，开机启动的还是旧位置
		registerLoginAutostart()
	}
	if found {
		log.Printf("program: now running from %s, old copies removed", self)
	}
}

// autostartRuns 表示开机启动项运行的就是 exe。
func autostartRuns(exe string) bool {
	script := fmt.Sprintf(`$s=New-Object -ComObject Schedule.Service; $s.Connect();
if ($s.GetFolder('\').GetTask('SmartRealmAgent').Definition.Actions.Item(1).Path.Trim('"') -ne %s) { exit 1 }`, psQuote(exe))
	return runPowerShell(script) == nil
}

func removeOldProgram(exe string) bool {
	if _, err := os.Lstat(exe); err != nil {
		return false
	}
	for i := 0; ; i++ { // the old process may still be shutting down
		err := os.Remove(exe)
		if err == nil || i == 10 {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	_ = os.Remove(exe + ".old")
	_ = os.Remove(exe + ".new")
	return true
}

// cmdUninstallProgram removes the installed program for all users. Settings and device identity of the users stay.
func cmdUninstallProgram() error {
	if !processElevated() {
		exe := currentExe()
		if protectedProgramInstalled() { // 自选目录里的程序可能被别的程序换过，有受保护的那份就用它
			exe = protectedProgramPath()
		}
		proc, err := runAsAdmin(exe, "uninstall-program")
		if err != nil {
			return err
		}
		return windows.CloseHandle(proc)
	}
	target, chosen := protectedProgramPath(), chosenInstallDir()
	if err := removeTUNTasks(); err != nil {
		log.Printf("program: %v", err)
	}
	for _, args := range [][]string{
		{"schtasks.exe", "/Delete", "/TN", updateTaskName, "/F"},
		{"schtasks.exe", "/Delete", "/TN", "SmartRealmAgent", "/F"},
		{"taskkill.exe", "/F", "/IM", programExeName, "/FI", fmt.Sprintf("PID ne %d", os.Getpid())},
	} {
		cmd := exec.Command(systemTool(args[0]), args[1:]...)
		hideSubprocessWindow(cmd)
		_ = cmd.Run()
	}
	for _, folder := range []*windows.KNOWNFOLDERID{windows.FOLDERID_CommonPrograms, windows.FOLDERID_PublicDesktop} {
		if dir, err := windows.KnownFolderPath(folder, 0); err == nil {
			_ = os.Remove(filepath.Join(dir, shortcutName))
		}
	}
	_ = registry.DeleteKey(registry.LOCAL_MACHINE, uninstallRegKey)
	if dir, err := updateDir(); err == nil {
		_ = os.RemoveAll(filepath.Dir(dir))
	}
	if chosen != "" {
		removeChosenProgram(chosen)
		if err := rememberInstallDir(""); err != nil { // 记住数据还在哪里，重新安装后不用再登录
			log.Printf("program: %v", err)
		}
	}
	root := filepath.Dir(filepath.Dir(target))
	if err := os.RemoveAll(root); err != nil { // this program is still running
		var left []string
		_ = filepath.WalkDir(root, func(path string, _ os.DirEntry, _ error) error {
			left = append(left, path)
			return nil
		})
		for _, path := range slices.Backward(left) { // contents before their directory
			removeNowOrAtReboot(path)
		}
	}
	return nil
}
