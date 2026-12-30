//go:build darwin

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

// macPrivilegedCoreRoot is a variable only so tests never look at the developer's real installation.
var macPrivilegedCoreRoot = "/Library/Application Support/CloudRealm"

const (
	// The version is part of the name: bump it when the launcher's behaviour or command line changes, and the
	// next explicit "enable TUN" installs the new one. A mere rebuild must not cost users a password prompt.
	macTUNLauncherName = "cloudrealm-tun-v2"
)

// Layout below privilegedUserDir (root-owned, only searchable by the user it belongs to):
//
//	bin/cloudrealm-tun-v2  setuid root, see tunlauncher/main.go
//
// The launcher opens the TUN interface as root and then runs the user's own engine as that user. In earlier
// versions the engine itself was setuid, so any program of that user could become root with
// "mihomo -post-up <command>".
func privilegedUserDir() string {
	return filepath.Join(macPrivilegedCoreRoot, "core", strconv.Itoa(os.Getuid()))
}

func privilegedLauncherPath() string {
	return filepath.Join(privilegedUserDir(), "bin", macTUNLauncherName)
}

func legacyPrivilegedCorePath() string { return filepath.Join(privilegedUserDir(), "mihomo") }

func privilegedCorePaths() []string {
	return []string{legacyPrivilegedCorePath()}
}

func isRootOwnedAndSealed(path string, wantDir bool) bool {
	st, err := os.Lstat(path)
	if err != nil || st.IsDir() != wantDir || (!wantDir && !st.Mode().IsRegular()) || st.Mode().Perm()&0o022 != 0 {
		return false
	}
	stat, ok := st.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == 0
}

func isSealedBelowRoot(p string) bool {
	for dir := filepath.Dir(p); len(dir) >= len(macPrivilegedCoreRoot); dir = filepath.Dir(dir) {
		if !isRootOwnedAndSealed(dir, true) {
			return false
		}
	}
	return isRootOwnedAndSealed(p, false)
}

func isSetuid(p string) bool {
	st, err := os.Lstat(p)
	return err == nil && st.Mode()&os.ModeSetuid != 0
}

func isTUNLauncherReady() bool {
	return isSealedBelowRoot(privilegedLauncherPath()) && isSetuid(privilegedLauncherPath())
}

// tunUsesDescriptor reports whether TUN goes through the launcher; a variable only for tests.
var tunUsesDescriptor = isTUNLauncherReady

func wipePrivilegedEngineHome() {}

func (m *CoreManager) ensureProtectedEngine(context.Context) error { return nil }

func (m *CoreManager) enginePath() string { return m.binaryPath() }

func (m *CoreManager) engineHome() string { return m.coreDir() }

func (m *CoreManager) engineTool(ctx context.Context, engine string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, engine, args...)
}

// coreUpdateBlocked tells the user what to do before the engine can be replaced, "" if nothing: TUN mode with an
// engine authorized by an older version only works with exactly that file.
func (m *CoreManager) coreUpdateBlocked(tun bool) string {
	if tun && !tunUsesDescriptor() && m.legacySetuidCore() != "" {
		return "TUN 还在使用旧版授权，请先关闭 TUN 再重新打开一次，之后就能更新内核"
	}
	return ""
}

// legacySetuidCore returns an engine authorized by an older version, or "". One in the user's directory is
// itself root-owned, so it cannot have been modified since without losing setuid.
func (m *CoreManager) legacySetuidCore() string {
	if p := legacyPrivilegedCorePath(); isSetuid(p) && isSealedBelowRoot(p) {
		return p
	}
	if p := m.binaryPath(); isSetuid(p) && isRootOwnedAndSealed(p, false) {
		return p
	}
	return ""
}

// coreCommand starts the engine as the user, for TUN through the launcher that hands it the interface.
func (m *CoreManager) coreCommand(tun bool) (*exec.Cmd, error) {
	bin := m.binaryPath()
	args := []string{"-d", m.coreDir(), "-f", m.configYAMLPath()}
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		return nil, err
	}
	excludes, descriptor := tunExcludes(string(raw))
	if descriptor != (tun && tunUsesDescriptor()) {
		return nil, errors.New("TUN 配置与授权状态不一致，请重新切换一次 TUN")
	}
	if tun && !descriptor {
		if legacy := m.legacySetuidCore(); legacy != "" {
			log.Printf("core: starting TUN with an engine authorized by an older version; switch TUN off and on once to replace it")
			return exec.Command(legacy, args...), nil
		}
	}
	m.reclaimCoreDir()
	if !descriptor {
		// Without TUN nothing needs root, but an engine authorized by an older version would still get it.
		if isSetuid(bin) {
			if err := dropEngineSetuid(bin); err != nil {
				return nil, err
			}
		}
		return exec.Command(bin, args...), nil
	}
	if err := writeCoreFileAtomic(m.tunKeyPath(), []byte(tunInterfaceKey(string(raw))), 0o600); err != nil {
		return nil, err
	}
	return exec.Command(privilegedLauncherPath(), append([]string{excludes, bin}, args...)...), nil
}

// reclaimCoreDir replaces what a root engine of an older version left in the core directory (cache.db with the
// selected nodes, downloaded providers) by copies the user's engine can write to. The directory itself is ours,
// so entries in it can be renamed and removed even if they belong to root.
func (m *CoreManager) reclaimCoreDir() {
	entries, _ := os.ReadDir(m.coreDir())
	for _, e := range entries {
		p := filepath.Join(m.coreDir(), e.Name())
		if p == m.binaryPath() || !hasForeignOwner(p) {
			continue
		}
		fresh, old := p+".reclaimed", p+".root-owned"
		_ = os.RemoveAll(fresh)
		_ = os.RemoveAll(old)
		if err := copyRegularFiles(p, fresh); err != nil {
			log.Printf("core: %s of the old TUN engine is not readable, starting without it: %v", e.Name(), err)
			_ = os.RemoveAll(fresh)
			fresh = ""
		}
		if err := os.Rename(p, old); err != nil {
			log.Printf("core: cannot take over %s: %v", e.Name(), err)
			_ = os.RemoveAll(fresh)
			continue
		}
		if fresh != "" {
			_ = os.Rename(fresh, p)
		}
		_ = os.RemoveAll(old)
	}
}

func hasForeignOwner(p string) (foreign bool) {
	_ = filepath.WalkDir(p, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			foreign = true
			return filepath.SkipAll
		}
		if info, ierr := d.Info(); ierr == nil {
			if st, ok := info.Sys().(*syscall.Stat_t); ok && int(st.Uid) != os.Getuid() {
				foreign = true
				return filepath.SkipAll
			}
		}
		return nil
	})
	return foreign
}

func copyRegularFiles(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		target := dst + strings.TrimPrefix(p, src)
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, raw, 0o600)
	})
}

// tunLauncherBinary returns the launcher embedded by build-tunlauncher.sh. A plain "go build" of a clean checkout
// only embeds a placeholder; such a build works except that it cannot authorize TUN mode.
func tunLauncherBinary() ([]byte, error) {
	raw, err := tunLauncherFS.ReadFile("tunlauncher_dist/" + runtime.GOARCH + "/tunlauncher")
	if err != nil {
		return nil, errors.New("此构建未包含 TUN 启动器，请先运行 build-tunlauncher.sh 再编译")
	}
	return raw, nil
}

// ensureCoreTUNPrivilege makes sure TUN mode can be started. Only an explicit request by the user replaces an
// authorization that still works.
func (m *CoreManager) ensureCoreTUNPrivilege(_ context.Context, explicit bool) error {
	if isTUNLauncherReady() {
		return nil
	}
	if m.legacySetuidCore() != "" && !explicit {
		m.recordSecurityEvent("guard", "warn", "TUN 授权需要更新", "本机仍在使用旧版授权，本机其他程序可能借此取得管理员权限。请关闭 TUN 再重新打开，并输入一次管理员密码。")
		return nil
	}
	launcher, err := tunLauncherBinary()
	if err != nil {
		return err
	}
	if err := installTUNLauncher(launcher); err != nil {
		return err
	}
	if bin := m.binaryPath(); isSetuid(bin) {
		return dropEngineSetuid(bin)
	}
	return nil
}

// dropEngineSetuid replaces a root-owned engine by a copy without privileges. The directory is ours, so this
// needs no root.
func dropEngineSetuid(bin string) error {
	raw, err := os.ReadFile(bin)
	if err == nil {
		err = writeCoreFileAtomic(bin, raw, 0o755)
	}
	if err != nil {
		return fmt.Errorf("替换旧的特权内核失败: %w", err)
	}
	return nil
}

func shellSingleQuote(s string) string {
	return `'` + strings.ReplaceAll(s, `'`, `'\''`) + `'`
}

func appleScriptQuote(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

type stagedFile struct {
	path, sha256Hex string
}

func stageFile(dir, name string, raw []byte) (stagedFile, error) {
	sum := sha256.Sum256(raw)
	p := filepath.Join(dir, name)
	return stagedFile{path: p, sha256Hex: hex.EncodeToString(sum[:])}, os.WriteFile(p, raw, 0o600)
}

// privilegedInstallScript copies the staged launcher into a root-owned place FIRST and only then checks the
// copy's hash, so nothing the user can still write to is ever trusted. bin/ is replaced as a whole.
func privilegedInstallScript(launcher stagedFile, root, userDir, userName string) string {
	return strings.Join([]string{
		"set -e",
		"umask 022",
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin",
		"ROOT=" + shellSingleQuote(root),
		"DIR=" + shellSingleQuote(userDir),
		`for d in "$ROOT" "$ROOT/core" "$DIR"; do [ ! -L "$d" ] || rm -f "$d"; mkdir -p "$d"; chown root:wheel "$d"; chmod -N "$d"; done`,
		`chmod 755 "$ROOT" "$ROOT/core"`,
		`chmod 700 "$DIR"`,
		"chmod +a " + shellSingleQuote("user:"+userName+" allow list,search,readattr,readextattr,readsecurity") + ` "$DIR"`,
		`NEW="$(mktemp -d "$DIR/.new.XXXXXX")"`,
		`trap 'rm -rf "$NEW"' EXIT`,
		`BIN="$NEW/` + macTUNLauncherName + `"`,
		"cat " + shellSingleQuote(launcher.path) + ` > "$BIN"`,
		`[ "$(shasum -a 256 "$BIN" | cut -d ' ' -f 1)" = "` + launcher.sha256Hex + `" ] || { echo "hash mismatch" >&2; exit 9; }`,
		`chown root:wheel "$BIN"`,
		`chmod 4755 "$BIN"`,
		`chmod 755 "$NEW"`,
		`rm -rf "$DIR/bin"`,
		`mv "$NEW" "$DIR/bin"`,
		`rm -f "$DIR/mihomo"`, // setuid engine of an older version
	}, "\n")
}

func installTUNLauncher(launcherRaw []byte) error {
	u, err := user.Current()
	if err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp("", "cloudrealm-core-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stageDir)
	launcher, err := stageFile(stageDir, "launcher", launcherRaw)
	if err != nil {
		return err
	}
	script := privilegedInstallScript(launcher, macPrivilegedCoreRoot, privilegedUserDir(), u.Username)
	out, err := exec.Command("osascript", "-e", "do shell script "+appleScriptQuote(script)+" with administrator privileges").CombinedOutput()
	if err != nil {
		return fmt.Errorf("macOS 管理员授权失败: %s (%v)", strings.TrimSpace(string(out)), err)
	}
	if !isTUNLauncherReady() {
		return errors.New("macOS 管理员授权后权限校验未通过")
	}
	log.Printf("core: installed TUN launcher at %s", privilegedLauncherPath())
	return nil
}
