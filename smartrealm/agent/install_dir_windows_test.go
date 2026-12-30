//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// installRegFixture 把安装位置的记录改到当前用户下的临时位置，不碰这台电脑真正的安装。
func installRegFixture(t *testing.T) {
	t.Helper()
	oldRoot, oldPath := installRegRoot, installRegPath
	installRegRoot, installRegPath = registry.CURRENT_USER, fmt.Sprintf(`Software\CloudRealmTest%d`, os.Getpid())
	t.Cleanup(func() {
		_ = registry.DeleteKey(installRegRoot, installRegPath)
		installRegRoot, installRegPath = oldRoot, oldPath
	})
}

func TestInstallDirResolve(t *testing.T) {
	programFixture(t)
	installRegFixture(t)
	root := t.TempDir()
	at := func(parts ...string) string { return filepath.Join(append([]string{root}, parts...)...) }
	putFile(t, at("used", "别人的文件.txt"), "x")
	putFile(t, at("again", programExeName), "v1")
	putFile(t, at("again", "data", "S-1-5-21-1", dataConfigName), "{}")
	putFile(t, at("datadir", "data", "我的资料.txt"), "x") // 恰好也叫 data，但不是我们的
	putFile(t, at("full", "a.txt"), "x")
	putFile(t, at("full", "CloudRealm", "b.txt"), "x")
	pf, _ := protectedRoot()
	win, _ := windows.GetSystemWindowsDirectory()

	for name, c := range map[string]struct {
		choice, want string
		ok           bool
	}{
		"新文件夹":                {at("new", "deep"), at("new", "deep"), true},
		"末尾带反斜杠和点":            {at("new") + `\.`, at("new"), true},
		"有别的文件，装进子文件夹":        {at("used"), at("used", "CloudRealm"), true},
		"重装到原来的地方":            {at("again"), at("again"), true},
		"别人的 data 文件夹不能动":     {at("datadir"), at("datadir", "CloudRealm"), true},
		"子文件夹也被占了":            {at("full"), "", false},
		"默认位置":                {filepath.Join(pf, "CloudRealm"), "", true},
		"选了 Program Files 本身": {pf, "", true},
		"系统文件夹":               {filepath.Join(win, "System32", "x"), "", false},
		"网络位置":                {`\\server\share\x`, "", false},
		"相对路径":                {`apps\x`, "", false},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := resolveInstallDir(c.choice)
			if (err == nil) != c.ok || (c.ok && !strings.EqualFold(got, c.want)) {
				t.Fatalf("%s -> %q %v，应为 %q", c.choice, got, err, c.want)
			}
		})
	}
	if got, err := resolveInstallDir(filepath.VolumeName(root) + `\`); err != nil || got != filepath.VolumeName(root)+`\CloudRealm` {
		t.Errorf("磁盘根目录 -> %q %v", got, err)
	}
}

func TestInstallDirRemembersWhereDataIs(t *testing.T) {
	programFixture(t)
	installRegFixture(t)
	home := useTempDataDir(t)
	inHome := filepath.Join(home, ".cloudrealm")
	if want, others := dataDirPlaces(home); want != inHome || len(others) != 0 {
		t.Fatalf("没有自选目录时应当只用用户目录：%s %v", want, others)
	}
	a, b := filepath.Join(t.TempDir(), "a"), filepath.Join(t.TempDir(), "b")
	remember := func(dir string) {
		t.Helper()
		if err := rememberInstallDir(dir); err != nil {
			t.Fatal(err)
		}
	}
	remember(a)
	if installedProgramPath() != filepath.Join(a, programExeName) || !isChosenProgram(strings.ToUpper(installedProgramPath())) || isChosenProgram(protectedProgramPath()) {
		t.Fatal("没有认出自选目录里的程序")
	}
	inA, others := dataDirPlaces(home)
	if !strings.HasPrefix(inA, filepath.Join(a, "data", "S-1-")) || others[len(others)-1] != inHome {
		t.Fatalf("%s %v", inA, others)
	}
	putFile(t, filepath.Join(inA, dataConfigName), "{}")
	remember(b)
	remember(filepath.Join(home, "c")) // b 里从来没有数据，仍要记得 a
	if _, others = dataDirPlaces(home); others[0] != inA {
		t.Fatalf("找不到以前的数据：%v", others)
	}
	remember("") // 卸载或改回默认位置
	if want, others := dataDirPlaces(home); want != inHome || others[0] != inA || installedProgramPath() != protectedProgramPath() {
		t.Fatalf("改回默认位置后：%s %v", want, others)
	}
}

// 启动时把数据搬进自选目录，且别的用户进不去。
func TestInstallDirAdoptsData(t *testing.T) {
	programFixture(t)
	installRegFixture(t)
	home := useTempDataDir(t)
	putFile(t, filepath.Join(home, ".cloudrealm", dataConfigName), usableConfig)
	dir := filepath.Join(t.TempDir(), "app")
	if err := putChosenProgram(dir, []byte("v1")); err != nil {
		t.Skipf("需要管理员权限：%v", err)
	}
	if err := rememberInstallDir(dir); err != nil {
		t.Fatal(err)
	}
	adoptDataDir()
	want, _ := dataDirPlaces(home)
	if agentDataDir() != want || !hasClientConfig(want) || hasClientConfig(filepath.Join(home, ".cloudrealm")) {
		t.Fatalf("没有搬过来：现在用 %s", agentDataDir())
	}
	sd, err := windows.GetNamedSecurityInfo(want, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	users, _ := windows.CreateWellKnownSid(windows.WinBuiltinUsersSid)
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatal(err)
		}
		if (*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(users) {
			t.Fatalf("其他用户能读到登录密钥：%s", sd)
		}
	}
	// 卸载只删程序，设置留着
	removeChosenProgram(dir)
	if _, err := os.Stat(filepath.Join(dir, programExeName)); err == nil || !hasClientConfig(want) {
		t.Fatal("卸载后应当只剩设置")
	}
}

// 完整走一遍安装：会写快捷方式、计划任务和系统卸载列表，只在用完即弃的测试机上跑。
func TestInstallDirFullInstall(t *testing.T) {
	if os.Getenv("GITHUB_ACTIONS") == "" || !processElevated() {
		t.Skip("只在 CI 的 Windows 测试机上运行")
	}
	programFixture(t)
	installRegFixture(t)
	useTempDataDir(t)
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
	install := func(args ...string) {
		t.Helper()
		if err := cmdInstallProgram(args); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(t.TempDir(), "我的 App & 工具", "灵域")
	exe := filepath.Join(dir, programExeName)

	install("--desktop", "--dir", dir+`\.`)
	if !exists(exe) || exists(protectedProgramPath()) || installedProgramPath() != exe {
		t.Fatal("应当只装在自选目录")
	}
	public, _ := windows.KnownFolderPath(windows.FOLDERID_PublicDesktop, 0)
	if !exists(filepath.Join(public, shortcutName)) {
		t.Fatal("没有桌面快捷方式")
	}
	install("--helper") // 打开 TUN：多一份受保护的，客户端位置不变
	if !exists(exe) || !exists(protectedProgramPath()) || installedProgramPath() != exe {
		t.Fatal("开 TUN 后客户端应当还在自选目录")
	}
	install("--dir", filepath.Dir(filepath.Dir(protectedProgramPath()))) // 改回默认位置
	if exists(exe) || !exists(protectedProgramPath()) || installedProgramPath() != protectedProgramPath() {
		t.Fatal("没有改回默认位置")
	}
	why := filepath.Join(t.TempDir(), "error.txt")
	if err := cmdInstallProgram([]string{"--error-file", why, "--dir", `\\server\x`}); err == nil || !exists(why) {
		t.Fatalf("选了网络位置应当失败并说明原因：%v", err)
	}
	if !exists(protectedProgramPath()) {
		t.Fatal("失败的安装弄坏了原来的")
	}
}
