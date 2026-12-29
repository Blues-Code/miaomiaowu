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
	"strconv"
	"strings"
	"syscall"
)

const macPrivilegedCoreRoot = "/Library/Application Support/CloudRealm"

// privilegedCorePath is where the root+setuid engine lives: every directory on the way is root-owned, so no
// user process can swap the file, and the per-user directory is only searchable by that user (ACL).
func privilegedCorePath() string {
	return filepath.Join(macPrivilegedCoreRoot, "core", strconv.Itoa(os.Getuid()), "mihomo")
}

func isRootOwnedAndSealed(path string, wantDir bool) bool {
	st, err := os.Lstat(path)
	if err != nil || st.IsDir() != wantDir || (!wantDir && !st.Mode().IsRegular()) || st.Mode().Perm()&0o022 != 0 {
		return false
	}
	stat, ok := st.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == 0
}

func isPrivilegedCoreReady() bool {
	p := privilegedCorePath()
	for dir := filepath.Dir(p); len(dir) >= len(macPrivilegedCoreRoot); dir = filepath.Dir(dir) {
		if !isRootOwnedAndSealed(dir, true) {
			return false
		}
	}
	if !isRootOwnedAndSealed(p, false) {
		return false
	}
	st, err := os.Lstat(p)
	return err == nil && st.Mode()&os.ModeSetuid != 0
}

// isLegacyPrivilegedCore accepts engines authorized by older versions in the user dir: the file itself is
// root-owned, so it cannot have been modified since without losing setuid.
func isLegacyPrivilegedCore(p string) bool {
	st, err := os.Lstat(p)
	return err == nil && st.Mode()&os.ModeSetuid != 0 && isRootOwnedAndSealed(p, false)
}

// coreLaunchPath picks the engine to start: the privileged copy only when TUN needs it.
func (m *CoreManager) coreLaunchPath(tun bool) string {
	if tun && isPrivilegedCoreReady() {
		return privilegedCorePath()
	}
	return m.binaryPath()
}

func (m *CoreManager) ensureCoreTUNPrivilege(ctx context.Context) error {
	if isPrivilegedCoreReady() || isLegacyPrivilegedCore(m.binaryPath()) {
		return nil
	}
	raw, err := m.fetchVerifiedCoreBinary(ctx)
	if err != nil {
		return fmt.Errorf("授权前重新校验内核失败: %w", err)
	}
	return installPrivilegedCore(raw)
}

func shellSingleQuote(s string) string {
	return `'` + strings.ReplaceAll(s, `'`, `'\''`) + `'`
}

func appleScriptQuote(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

// privilegedInstallScript copies the staged engine into a root-owned place FIRST and only then checks the
// copy's hash, so nothing the user can still write to is ever trusted.
func privilegedInstallScript(staged, sha256Hex, root, dest, userName string) string {
	coreDir := filepath.Dir(filepath.Dir(dest))
	return strings.Join([]string{
		"set -e",
		"umask 022",
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin",
		"SRC=" + shellSingleQuote(staged),
		"ROOT=" + shellSingleQuote(root),
		"CORE=" + shellSingleQuote(coreDir),
		"DIR=" + shellSingleQuote(filepath.Dir(dest)),
		`for d in "$ROOT" "$CORE" "$DIR"; do [ ! -L "$d" ] || rm -f "$d"; mkdir -p "$d"; chown root:wheel "$d"; chmod -N "$d"; done`,
		`chmod 755 "$ROOT" "$CORE"`,
		`chmod 700 "$DIR"`,
		"chmod +a " + shellSingleQuote("user:"+userName+" allow list,search,readattr,readextattr,readsecurity") + ` "$DIR"`,
		`TMP="$(mktemp "$DIR/.new.XXXXXX")"`,
		`trap 'rm -f "$TMP"' EXIT`,
		`cat "$SRC" > "$TMP"`,
		`[ "$(shasum -a 256 "$TMP" | cut -d ' ' -f 1)" = ` + shellSingleQuote(sha256Hex) + ` ] || { echo "core hash mismatch" >&2; exit 9; }`,
		`chown root:wheel "$TMP"`,
		`chmod 4755 "$TMP"`,
		`mv -f "$TMP" ` + shellSingleQuote(dest),
	}, "\n")
}

func installPrivilegedCore(raw []byte) error {
	u, err := user.Current()
	if err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp("", "cloudrealm-core-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stageDir)
	staged := filepath.Join(stageDir, "mihomo")
	if err := os.WriteFile(staged, raw, 0o600); err != nil {
		return err
	}
	sum := sha256.Sum256(raw)
	script := privilegedInstallScript(staged, hex.EncodeToString(sum[:]), macPrivilegedCoreRoot, privilegedCorePath(), u.Username)
	out, err := exec.Command("osascript", "-e", "do shell script "+appleScriptQuote(script)+" with administrator privileges").CombinedOutput()
	if err != nil {
		return fmt.Errorf("macOS 管理员授权失败: %s (%v)", strings.TrimSpace(string(out)), err)
	}
	if !isPrivilegedCoreReady() {
		return errors.New("macOS 管理员授权后内核权限校验未通过")
	}
	log.Printf("core: installed verified privileged engine at %s", privilegedCorePath())
	return nil
}
