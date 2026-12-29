//go:build darwin

package main

import (
	"archive/tar"
	"bytes"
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

// macPrivilegedCoreRoot matches installRoot in tunlauncher/main.go; a variable only so tests never look at the
// developer's real installation.
var macPrivilegedCoreRoot = "/Library/Application Support/CloudRealm"

const (
	// The version is part of the name: bump it when the launcher's behaviour or input format changes, and the
	// next explicit "enable TUN" installs the new one. A mere rebuild must not cost users a password prompt.
	macTUNLauncherName = "cloudrealm-tun-v1"
)

// Layout below privilegedUserDir (root-owned, only searchable by the user it belongs to):
//
//	bin/cloudrealm-tun-v1  setuid root, see tunlauncher/main.go: the only way to run the engine as root
//	bin/mihomo             root only, not setuid
//	run/                   home directory of the root engine: configuration, geo data, caches
//
// In earlier versions the engine itself was setuid, so any program of that user could become root with
// "mihomo -post-up ...". Such engines are still started automatically (an unattended machine must not lose TUN
// or show a password prompt out of nowhere), but switching TUN on replaces them.
func privilegedUserDir() string {
	return filepath.Join(macPrivilegedCoreRoot, "core", strconv.Itoa(os.Getuid()))
}

func privilegedCorePath() string { return filepath.Join(privilegedUserDir(), "bin", "mihomo") }

func privilegedLauncherPath() string {
	return filepath.Join(privilegedUserDir(), "bin", macTUNLauncherName)
}

func privilegedEngineHome() string { return filepath.Join(privilegedUserDir(), "run") }

func legacyPrivilegedCorePath() string { return filepath.Join(privilegedUserDir(), "mihomo") }

func privilegedCorePaths() []string {
	return []string{privilegedCorePath(), legacyPrivilegedCorePath()}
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
	return isSealedBelowRoot(privilegedLauncherPath()) && isSetuid(privilegedLauncherPath()) &&
		isSealedBelowRoot(privilegedCorePath()) && isRootOwnedAndSealed(privilegedEngineHome(), true)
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

// coreCommand picks the engine to start: root only when TUN needs it, and then through the launcher.
func (m *CoreManager) coreCommand(tun bool) (*exec.Cmd, error) {
	if tun && isTUNLauncherReady() {
		input, err := m.tunLauncherInput()
		if err != nil {
			return nil, err
		}
		cmd := exec.Command(privilegedLauncherPath())
		cmd.Stdin = bytes.NewReader(input)
		return cmd, nil
	}
	bin := m.binaryPath()
	if tun {
		if legacy := m.legacySetuidCore(); legacy != "" {
			log.Printf("core: starting TUN with an engine authorized by an older version; switch TUN off and on once to replace it")
			bin = legacy
		}
	} else {
		m.adoptTUNCache()
	}
	return exec.Command(bin, "-d", m.coreDir(), "-f", m.configYAMLPath()), nil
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

// tunLauncherInput packs what the root engine may see of the user's core directory; see tunlauncher/main.go for
// the accepted names. The configuration goes last, so a stream cut short never starts anything.
func (m *CoreManager) tunLauncherInput() ([]byte, error) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	add := func(name, file string) error {
		raw, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o600, Size: int64(len(raw))}); err != nil {
			return err
		}
		_, err = tw.Write(raw)
		return err
	}
	for _, f := range []string{m.geoSitePath(), m.countryMMDBPath()} {
		if err := add(filepath.Base(f), f); err != nil {
			return nil, err
		}
	}
	// cache.db holds the selected nodes; whichever mode ran last has the current one.
	if own := m.cacheDBPath(); newerFile(own, filepath.Join(privilegedEngineHome(), "cache.db")) {
		if err := add("cache.db", own); err != nil {
			log.Printf("core: node selection not carried over to TUN mode: %v", err)
		}
	}
	files, _ := os.ReadDir(filepath.Join(m.coreDir(), "providers", "files"))
	for _, f := range files {
		if f.Type().IsRegular() {
			if err := add("providers/files/"+f.Name(), filepath.Join(m.coreDir(), "providers", "files", f.Name())); err != nil {
				return nil, err
			}
		}
	}
	if err := add("config.yaml", m.configYAMLPath()); err != nil {
		return nil, err
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (m *CoreManager) cacheDBPath() string { return filepath.Join(m.coreDir(), "cache.db") }

func newerFile(a, b string) bool {
	sa, err := os.Stat(a)
	if err != nil {
		return false
	}
	sb, err := os.Stat(b)
	return err != nil || sa.ModTime().After(sb.ModTime())
}

// adoptTUNCache brings node selections made in TUN mode back for the unprivileged engine.
func (m *CoreManager) adoptTUNCache() {
	src := filepath.Join(privilegedEngineHome(), "cache.db")
	if !newerFile(src, m.cacheDBPath()) {
		return
	}
	raw, err := os.ReadFile(src)
	if err == nil {
		err = writeCoreFileAtomic(m.cacheDBPath(), raw, 0o600)
	}
	if err != nil {
		log.Printf("core: node selection not carried over from TUN mode: %v", err)
	}
}

// wipePrivilegedEngineHome removes the account's configuration and caches from the root-owned directory.
func wipePrivilegedEngineHome() {
	if !isTUNLauncherReady() {
		return
	}
	var empty bytes.Buffer
	_ = tar.NewWriter(&empty).Close()
	cmd := exec.Command(privilegedLauncherPath())
	cmd.Stdin = &empty
	if out, err := cmd.CombinedOutput(); err != nil {
		log.Printf("core: wiping the TUN engine directory failed: %v %s", err, bytes.TrimSpace(out))
	}
}

// ensureCoreTUNPrivilege makes sure the engine can be started as root. Only an explicit request by the user
// replaces an authorization that still works.
func (m *CoreManager) ensureCoreTUNPrivilege(ctx context.Context, explicit bool) error {
	legacy := m.legacySetuidCore()
	if isTUNLauncherReady() {
		return nil
	}
	if legacy != "" && !explicit {
		m.recordSecurityEvent("guard", "warn", "TUN 授权需要更新", "本机仍在使用旧版授权，本机其他程序可能借此取得管理员权限。请关闭 TUN 再重新打开，并输入一次管理员密码。")
		return nil
	}
	launcher, err := tunLauncherBinary()
	if err != nil {
		return err
	}
	raw, err := m.fetchVerifiedCoreBinary(ctx)
	if err != nil {
		if legacy != "" { // offline: better the old engine than no TUN
			log.Printf("core: cannot replace the old TUN engine now: %v", err)
			return nil
		}
		return fmt.Errorf("授权前重新校验内核失败: %w", err)
	}
	if err := installPrivilegedCore(launcher, raw); err != nil {
		return err
	}
	if isSetuid(m.binaryPath()) { // the directory is ours, so replacing the root-owned file needs no root
		if err := writeCoreFileAtomic(m.binaryPath(), raw, 0o755); err != nil {
			return fmt.Errorf("替换旧的特权内核失败: %w", err)
		}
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

// privilegedInstallScript copies the staged files into a root-owned place FIRST and only then checks the
// copies' hashes, so nothing the user can still write to is ever trusted. bin/ is replaced as a whole and then
// made immutable (uchg stops root as well): the engine's own "upgrade" API must not be able to replace it.
func privilegedInstallScript(launcher, core stagedFile, root, userDir, userName string) string {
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
		`put() { cat "$1" > "$NEW/$3"; [ "$(shasum -a 256 "$NEW/$3" | cut -d ' ' -f 1)" = "$2" ] || { echo "$3 hash mismatch" >&2; exit 9; }; chown root:wheel "$NEW/$3"; }`,
		"put " + shellSingleQuote(launcher.path) + " " + launcher.sha256Hex + " " + macTUNLauncherName,
		"put " + shellSingleQuote(core.path) + " " + core.sha256Hex + " mihomo",
		`chmod 700 "$NEW/mihomo"`,
		`chmod 4755 "$NEW/` + macTUNLauncherName + `"`,
		`chmod 755 "$NEW"`,
		`mkdir -p "$DIR/run/ctl"`,
		`chown root:wheel "$DIR/run" "$DIR/run/ctl"`,
		`chmod 755 "$DIR/run"`,
		`chmod 700 "$DIR/run/ctl"`,
		`if [ -d "$DIR/bin" ]; then chflags -R nouchg "$DIR/bin"; rm -rf "$DIR/bin"; fi`,
		`mv "$NEW" "$DIR/bin"`,
		`rm -f "$DIR/mihomo"`, // setuid engine of an older version
		`chflags uchg "$DIR/bin/mihomo" "$DIR/bin/` + macTUNLauncherName + `" "$DIR/bin"`,
	}, "\n")
}

func installPrivilegedCore(launcherRaw, coreRaw []byte) error {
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
	core, err := stageFile(stageDir, "mihomo", coreRaw)
	if err != nil {
		return err
	}
	script := privilegedInstallScript(launcher, core, macPrivilegedCoreRoot, privilegedUserDir(), u.Username)
	out, err := exec.Command("osascript", "-e", "do shell script "+appleScriptQuote(script)+" with administrator privileges").CombinedOutput()
	if err != nil {
		return fmt.Errorf("macOS 管理员授权失败: %s (%v)", strings.TrimSpace(string(out)), err)
	}
	if !isTUNLauncherReady() {
		return errors.New("macOS 管理员授权后内核权限校验未通过")
	}
	log.Printf("core: installed verified privileged engine at %s", privilegedCorePath())
	return nil
}
