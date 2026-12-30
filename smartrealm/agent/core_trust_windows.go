//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows can only create a TUN interface as administrator. The agent runs as the normal user, the engine is started
// by an elevated helper (tun_helper.go); only if the user started the agent as administrator does it do that itself.
// An elevated engine must not come from the user's own directory: any program of that user could
// replace it there. It is therefore started from a directory below Program Files that only administrators can
// write to, downloaded and verified by elevated code:
//
//	bin\mihomo.exe
//	run\            engine home; configuration and data are copied here before every start
//
// The user may read it (for the node selection in cache.db); other users may not, it contains node credentials.

// Variables only for tests.
var (
	processElevated = func() bool { return windows.GetCurrentProcessToken().IsElevated() }
	protectedRoot   = func() (string, error) { return windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0) }
)

const (
	sddlShared  = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)"
	sddlPerUser = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;%s)"
)

func protectedDir() (dir, sid string, err error) {
	root, err := protectedRoot()
	if err != nil {
		return "", "", err
	}
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", "", err
	}
	sid = u.User.Sid.String()
	return filepath.Join(root, "CloudRealm", "core", sid), sid, nil
}

func protectedEnginePath() string {
	dir, _, err := protectedDir()
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "bin", "mihomo.exe")
}

func protectedEngineHome() string {
	return filepath.Join(filepath.Dir(filepath.Dir(protectedEnginePath())), "run")
}

func privilegedCorePaths() []string {
	if p := protectedEnginePath(); p != "" {
		return []string{p}
	}
	return nil
}

// secureDir creates dir with the given owner and permissions, or gives an existing one exactly those.
func secureDir(dir, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	if err = windows.CreateDirectory(name, &sa); err == nil {
		return nil
	}
	if !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return err
	}
	st, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !st.IsDir() { // also a junction or link
		return fmt.Errorf("%s 不是普通目录", dir)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		owner, nil, dacl, nil)
}

// ensureProtectedEngine makes the verified engine available to an elevated agent; otherwise it does nothing.
func (m *CoreManager) ensureProtectedEngine(ctx context.Context) error {
	if !processElevated() {
		return nil
	}
	return m.installProtectedEngine(ctx, "")
}

func ensureProtectedDirs() error {
	dir, sid, err := protectedDir()
	if err != nil {
		return err
	}
	perUser := fmt.Sprintf(sddlPerUser, sid)
	shared := filepath.Dir(dir)
	for _, d := range []struct{ path, sddl string }{
		{filepath.Dir(shared), sddlShared}, {shared, sddlShared},
		{dir, perUser}, {filepath.Join(dir, "bin"), perUser}, {filepath.Join(dir, "run"), perUser},
	} {
		if err := secureDir(d.path, d.sddl); err != nil {
			return fmt.Errorf("创建受保护的内核目录失败: %w", err)
		}
	}
	return nil
}

// enginePath is the engine this process would start: an elevated agent must not run, check or update any other.
func (m *CoreManager) enginePath() string {
	if processElevated() {
		return protectedEnginePath()
	}
	return m.binaryPath()
}

func (m *CoreManager) engineHome() string {
	if processElevated() {
		return protectedEngineHome()
	}
	return m.coreDir()
}

// engineTool runs the engine for a one-off task, with the same environment as a normal start.
func (m *CoreManager) engineTool(ctx context.Context, engine string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, engine, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if processElevated() {
		home := protectedEngineHome()
		env, err := protectedEngineEnv(home)
		cmd.Dir, cmd.Env, cmd.Err = home, env, errors.Join(cmd.Err, err)
	}
	return cmd
}

// coreUpdateBlocked: with TUN another engine file is in use, it follows when TUN is switched on the next time.
func (m *CoreManager) coreUpdateBlocked(tun bool) string {
	if needsTUNHelper(tun) {
		return "TUN 开着时不能更换内核，请先关闭 TUN，更新完再打开"
	}
	return ""
}

// ensureCoreTUNPrivilege asks for administrator rights only if explicit: the user is switching TUN on right now.
func (m *CoreManager) ensureCoreTUNPrivilege(ctx context.Context, explicit bool) error {
	if processElevated() {
		return m.ensureProtectedEngine(ctx)
	}
	if tunAuthorized() {
		if explicit {
			m.syncProtectedEngine(ctx)
		}
		return nil
	}
	if !explicit {
		return errors.New("还没有管理员授权，请在客户端里重新打开一次 TUN")
	}
	return m.authorizeTUN(ctx)
}

func (m *CoreManager) coreCommand(bool) (*exec.Cmd, error) {
	if !processElevated() {
		m.adoptProtectedCache()
		return exec.Command(m.binaryPath(), "-d", m.coreDir(), "-f", m.configYAMLPath()), nil
	}
	engine, home := protectedEnginePath(), protectedEngineHome()
	if _, err := os.Lstat(engine); err != nil {
		return nil, fmt.Errorf("受保护的内核未安装: %w", err)
	}
	if err := m.fillProtectedHome(home); err != nil {
		return nil, err
	}
	cmd := exec.Command(engine, "-d", home, "-f", filepath.Join(home, "config.yaml"))
	cmd.Dir = home
	env, err := protectedEngineEnv(home)
	cmd.Env = env
	return cmd, err
}

// protectedEngineEnv replaces the user's environment: any program of the user can set variables in it, and mihomo
// runs commands from CLASH_POST_UP and leaves its home directory with SAFE_PATHS.
func protectedEngineEnv(home string) ([]string, error) {
	windir, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return nil, err
	}
	sysdir, err := windows.GetSystemDirectory()
	if err != nil {
		return nil, err
	}
	return []string{
		"SystemRoot=" + windir, "windir=" + windir, "SystemDrive=" + filepath.VolumeName(windir),
		"PATH=" + sysdir + ";" + windir, "TEMP=" + home, "TMP=" + home, "USERPROFILE=" + home,
	}, nil
}

func (m *CoreManager) cacheDBPath() string { return filepath.Join(m.coreDir(), "cache.db") }

// fillProtectedHome copies configuration and data; os.Root keeps links in the user's directory from leading
// anywhere else.
func (m *CoreManager) fillProtectedHome(home string) error {
	src, err := os.OpenRoot(m.coreDir())
	if err != nil {
		return err
	}
	defer src.Close()
	put := func(name string) error { return copyRegular(src, home, name) }
	for _, name := range []string{filepath.Base(m.geoSitePath()), filepath.Base(m.countryMMDBPath()), "config.yaml"} {
		if err := put(name); err != nil {
			return fmt.Errorf("准备内核目录失败: %w", err)
		}
	}
	// cache.db holds the selected nodes; whichever engine ran last has the current one.
	if newerFile(m.cacheDBPath(), filepath.Join(home, "cache.db")) {
		if err := put("cache.db"); err != nil {
			log.Printf("core: node selection not carried over: %v", err)
		}
	}
	return m.copyProviders(home, true)
}

// copyProviders copies the node files of an external subscription. A running engine may be reading the old ones, so
// they are only removed before a start.
func (m *CoreManager) copyProviders(home string, clean bool) error {
	src, err := os.OpenRoot(m.coreDir())
	if err != nil {
		return err
	}
	defer src.Close()
	files := filepath.Join("providers", "files")
	if clean {
		if err := os.RemoveAll(filepath.Join(home, files)); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Join(home, files), 0o700); err != nil {
		return err
	}
	entries, _ := fs.ReadDir(src.FS(), "providers/files")
	for _, e := range entries {
		if e.Type().IsRegular() {
			if err := copyRegular(src, home, filepath.Join(files, e.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyRegular(src *os.Root, home, name string) error {
	st, err := src.Lstat(name)
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("%s 不是普通文件", name)
	}
	raw, err := src.ReadFile(name)
	if err != nil {
		return err
	}
	return writeCoreFileAtomic(filepath.Join(home, name), raw, 0o600)
}

func newerFile(a, b string) bool {
	sa, err := os.Stat(a)
	if err != nil {
		return false
	}
	sb, err := os.Stat(b)
	return err != nil || sa.ModTime().After(sb.ModTime())
}

// adoptProtectedCache brings node selections made while elevated back for the normal engine.
func (m *CoreManager) adoptProtectedCache() {
	src := filepath.Join(protectedEngineHome(), "cache.db")
	if !newerFile(src, m.cacheDBPath()) {
		return
	}
	raw, err := os.ReadFile(src)
	if err == nil {
		err = writeCoreFileAtomic(m.cacheDBPath(), raw, 0o600)
	}
	if err != nil {
		log.Printf("core: node selection not carried over: %v", err)
	}
}

// wipePrivilegedEngineHome removes the account's configuration from the protected directory.
func wipePrivilegedEngineHome() {
	home := protectedEngineHome()
	entries, err := os.ReadDir(home)
	if err != nil {
		return
	}
	for _, e := range entries {
		if err := os.RemoveAll(filepath.Join(home, e.Name())); err != nil {
			log.Printf("core: %s needs administrator rights to be removed: %v", filepath.Join(home, e.Name()), err)
		}
	}
}
