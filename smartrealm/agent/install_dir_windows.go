//go:build windows

package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// 用户可以在安装时自选目录。这样装好后：
//
//	自选目录\SmartRealm.exe        客户端，更新时由它自己原地替换
//	自选目录\data\<用户 SID>\       这个用户的设置、日志和内核文件
//
// 自选目录可能在任何位置，它的上级目录别的程序往往也能改动，所以那里的程序只以普通用户身份运行。
// 需要管理员权限的部分（开 TUN 的助手）仍然只从 Program Files\CloudRealm 运行，用户打开 TUN 时才装。
//
// 装在哪里记在 HKLM，只有管理员能改。没有记录就是装在默认的 Program Files\CloudRealm\app。

const (
	installDirValue  = "InstallDir"
	previousDirValue = "PreviousDir" // 上一次的自选目录，用来找到还留在那里的数据
)

// 测试时改到别处。
var (
	installRegRoot = registry.LOCAL_MACHINE
	installRegPath = `Software\CloudRealm`
)

func readInstallValue(name string) string {
	k, err := registry.OpenKey(installRegRoot, installRegPath, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, err := k.GetStringValue(name)
	if err != nil || !filepath.IsAbs(v) {
		return ""
	}
	return filepath.Clean(v)
}

// chosenInstallDir 是用户自选的安装目录；空表示用默认位置。
func chosenInstallDir() string { return readInstallValue(installDirValue) }

// rememberInstallDir 记下新的安装目录（空表示默认位置），并留住上一个，好找到它里面的数据。
func rememberInstallDir(dir string) error {
	k, _, err := registry.CreateKey(installRegRoot, installRegPath, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	// 上一个目录里没有数据（装完没打开过又换了地方）时，保留更早的记录，数据还在那里
	if old := chosenInstallDir(); old != "" && !strings.EqualFold(old, dir) && hasUserData(old) {
		if err := k.SetStringValue(previousDirValue, old); err != nil {
			return err
		}
	}
	return k.SetStringValue(installDirValue, dir)
}

// installedProgramPath 是客户端装在哪里：自选目录，或默认的受保护目录。
func installedProgramPath() string {
	if dir := chosenInstallDir(); dir != "" {
		return filepath.Join(dir, programExeName)
	}
	return protectedProgramPath()
}

// isChosenProgram 表示 exe 就是装在自选目录里的客户端。
func isChosenProgram(exe string) bool {
	dir := chosenInstallDir()
	return dir != "" && strings.EqualFold(filepath.Clean(exe), filepath.Join(dir, programExeName))
}

// ---- 选目录 ----

// 自己会放进安装目录的东西，包括旧版安装包留下的。
func isOwnInstallFile(name string) bool {
	name = strings.ToLower(name)
	return slices.Contains([]string{"smartrealm.exe", "smartrealm.exe.new", "smartrealm.exe.old", "smartrealm.ico", "uninstall.exe", "data", coreBundleDirName, coreBundleDirName + ".new"}, name) ||
		strings.HasPrefix(name, "smartrealm.exe.old-")
}

// hasUserData 表示 dir\data 里有某个用户的数据（文件夹名是用户 SID）。
func hasUserData(dir string) bool {
	users, _ := filepath.Glob(filepath.Join(dir, "data", "S-1-*"))
	return len(users) > 0
}

// freeForInstall 表示可以直接装进 dir：它是空的，或者就是以前装本程序的地方。
func freeForInstall(dir string) (bool, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) || (err == nil && len(entries) == 0) {
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("打不开这个文件夹: %w", err)
	}
	if slices.ContainsFunc(entries, func(e os.DirEntry) bool { return !isOwnInstallFile(e.Name()) }) {
		return false, nil
	}
	_, err = os.Stat(filepath.Join(dir, programExeName))
	return err == nil || hasUserData(dir), nil
}

// resolveInstallDir 把用户选的目录变成实际安装的目录，返回空表示默认位置。
// 选了磁盘根目录或放着别的东西的文件夹时，装到里面新建的 CloudRealm 文件夹，不去改别人文件夹的权限。
func resolveInstallDir(choice string) (string, error) {
	choice = filepath.Clean(strings.TrimSpace(choice))
	vol := filepath.VolumeName(choice)
	if len(vol) != 2 || !filepath.IsAbs(choice) {
		return "", errors.New("请选择这台电脑本地磁盘上的文件夹")
	}
	root := vol + `\`
	if p, err := windows.UTF16PtrFromString(root); err != nil || windows.GetDriveType(p) != windows.DRIVE_FIXED {
		return "", errors.New("请选择这台电脑本地磁盘上的文件夹，不能装在 U 盘、光盘或网络位置")
	}
	if win, err := windows.GetSystemWindowsDirectory(); err == nil && insideDir(choice, win) {
		return "", errors.New("不能装在 Windows 系统文件夹里")
	}
	if own := filepath.Dir(filepath.Dir(protectedProgramPath())); insideDir(choice, own) || insideDir(filepath.Join(choice, "CloudRealm"), own) {
		return "", nil // Program Files\CloudRealm 就是默认位置
	}
	if !strings.EqualFold(choice, root) {
		free, err := freeForInstall(choice)
		if err != nil {
			return "", err
		}
		if free {
			return choice, requirePermissions(root)
		}
	}
	choice = filepath.Join(choice, "CloudRealm")
	if free, err := freeForInstall(choice); err != nil || !free {
		return "", errors.Join(err, fmt.Errorf("%s 里已经有别的文件，请选一个空文件夹", choice))
	}
	return choice, requirePermissions(root)
}

// requirePermissions 确认磁盘格式支持权限：安装目录的 data 里有登录密钥。
func requirePermissions(root string) error {
	var flags uint32
	p, _ := windows.UTF16PtrFromString(root)
	if err := windows.GetVolumeInformation(p, nil, 0, nil, nil, &flags, nil, 0); err != nil || flags&windows.FILE_PERSISTENT_ACLS == 0 {
		return fmt.Errorf("%s 盘的格式不支持权限保护（需要 NTFS），请选其他磁盘", strings.TrimSuffix(root, `:\`))
	}
	return nil
}

func insideDir(p, dir string) bool {
	rel, err := filepath.Rel(strings.ToLower(dir), strings.ToLower(p))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, `..\`)
}

// desktopUserSID 是正坐在桌面前的用户。普通账号安装时，确认窗口里用的是另一个管理员账号，
// 所以不能直接用本进程的身份；认不出来就给所有在本机登录的人（INTERACTIVE）。
func desktopUserSID() string {
	const anyone = "S-1-5-4"
	var pid uint32
	if _, err := windows.GetWindowThreadProcessId(windows.GetShellWindow(), &pid); err != nil || pid == 0 {
		return anyone
	}
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return anyone
	}
	defer windows.CloseHandle(proc)
	var token windows.Token
	if err := windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &token); err != nil {
		return anyone
	}
	defer token.Close()
	u, err := token.GetTokenUser()
	if err != nil {
		return anyone
	}
	return u.User.Sid.String()
}

// 使用者能改（客户端要原地更新自己），同一台电脑上的其他用户只能运行程序，看不到 data 里的内容。
const sddlChosenDir = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;%s)(A;OINP;0x1200a9;;;BU)(A;;0x1200a9;;;BU)"

// putChosenProgram 把程序装进自选目录。以管理员身份运行。
func putChosenProgram(dir string, raw []byte) error {
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return err
	}
	if err := secureDir(dir, fmt.Sprintf(sddlChosenDir, desktopUserSID())); err != nil {
		return fmt.Errorf("设置安装目录的权限失败: %w", err)
	}
	return putProgramAt(filepath.Join(dir, programExeName), raw, func(string) error { return nil })
}

// removeChosenProgram 删掉自选目录里的程序，data 里的设置留着。
func removeChosenProgram(dir string) {
	if dir == "" {
		return
	}
	_ = os.RemoveAll(filepath.Join(dir, coreBundleDirName))
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if isOwnInstallFile(e.Name()) && !e.IsDir() {
			removeNowOrAtReboot(filepath.Join(dir, e.Name()))
		}
	}
	_ = os.Remove(dir) // 只删得掉空目录
}

// removeNowOrAtReboot 删除文件；还在运行的先改名，等重启时删，以免删掉重启前重新装上的。
func removeNowOrAtReboot(path string) {
	if os.Remove(path) == nil {
		return
	}
	if gone := fmt.Sprintf("%s.old-%d", path, time.Now().UnixNano()); os.Rename(path, gone) == nil {
		path = gone
	}
	if p, err := windows.UTF16PtrFromString(path); err == nil {
		_ = windows.MoveFileEx(p, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
	}
}

// needsProtectedCopy 表示自选目录之外还要在 Program Files 里留一份：有用户开过 TUN。
func needsProtectedCopy() bool {
	root, err := protectedRoot()
	if err != nil {
		return false
	}
	users, _ := os.ReadDir(filepath.Join(root, "CloudRealm", "core"))
	return len(users) > 0
}

// removeProtectedCopy 在改用自选目录、又没人用 TUN 时，删掉默认位置那份程序和更新任务。
func removeProtectedCopy() {
	target := protectedProgramPath()
	cmd := exec.Command(systemTool("schtasks.exe"), "/Delete", "/TN", updateTaskName, "/F")
	hideSubprocessWindow(cmd)
	_ = cmd.Run()
	files, _ := filepath.Glob(target + "*")
	for _, f := range files {
		removeNowOrAtReboot(f)
	}
	_ = os.RemoveAll(filepath.Join(filepath.Dir(target), coreBundleDirName))
	_ = os.Remove(filepath.Dir(target))
}

// refreshProtectedCopy 让开 TUN 用的那份跟上新版本。没更新成也不影响客户端本身。
func refreshProtectedCopy(st *stagedUpgrade) {
	if !protectedProgramInstalled() {
		return
	}
	var err error
	if processElevated() {
		var raw []byte
		if raw, err = readRegular(st.TmpPath, maxReleaseSize); err == nil {
			err = installRelease(raw, st.Sums, st.Sig, "v"+agentVersion)
		}
	} else {
		err = requestProtectedUpdate(st, false)
	}
	if err != nil {
		log.Printf("program: TUN helper not updated, keeping the previous one: %v", err)
	}
}

// ---- 数据目录 ----

// dataDirPlaces 返回数据该在的位置，以及以前可能在的位置（最后一个总是用户目录）。
func dataDirPlaces(home string) (want string, others []string) {
	inHome := migrateLegacyDataDir(home)
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return inHome, nil
	}
	in := func(dir string) string { return filepath.Join(dir, "data", u.User.Sid.String()) }
	now, before := chosenInstallDir(), readInstallValue(previousDirValue)
	want = inHome
	if now != "" {
		want = in(now)
	}
	if before != "" && !strings.EqualFold(before, now) {
		others = append(others, in(before))
	}
	if now != "" || len(others) > 0 {
		others = append(others, inHome)
	}
	return want, others
}

// createPrivateDir 建一个只有当前用户、系统和管理员能进的目录：里面有登录密钥和节点信息。
func createPrivateDir(dir string) error {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return err
	}
	if st, err := os.Lstat(dir); err == nil {
		if !st.IsDir() {
			return fmt.Errorf("%s 不是普通目录", dir)
		}
		return nil
	}
	sid := u.User.Sid.String()
	return secureDir(dir, "O:"+sid+"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;"+sid+")")
}

// stopEngineIn 停掉 dir 里的内核。
func stopEngineIn(dir string) {
	for pid, p := range scanOSProcessTree() {
		if !strings.EqualFold(filepath.Clean(p.Comm), filepath.Join(dir, "mihomo.exe")) {
			continue
		}
		if proc, err := os.FindProcess(pid); err == nil {
			_ = proc.Kill()
			waitForPIDExit(pid, 5*time.Second)
		}
	}
}
