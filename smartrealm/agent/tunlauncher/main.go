//go:build darwin

// Command tunlauncher is the only setuid-root program CloudRealm installs. It starts the TUN engine as root
// without letting the calling user choose anything but the engine's configuration text and data files:
//
//   - no arguments and no environment are accepted; the engine gets a fixed argv and a fixed environment
//     (mihomo runs shell commands from -post-up / CLASH_POST_UP and leaves its home directory with SAFE_PATHS);
//   - input arrives as a tar stream on stdin, already opened and read with the caller's own rights;
//   - the engine's home directory is root-owned, so the user cannot plant symlinks in it, and it does not
//     contain the engine or this program, because the configuration can make mihomo write files in there.
//
// The real uid stays the user's, so the agent can still stop the engine with a signal.
// An empty archive wipes the home directory and starts nothing.
package main

import (
	"archive/tar"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"syscall"
)

const (
	installRoot = "/Library/Application Support/CloudRealm/core"
	configName  = "config.yaml"
	filesPrefix = "providers/files/"

	maxConfigBytes = 32 << 20
	maxAssetBytes  = 128 << 20
	maxTotalBytes  = 384 << 20
	maxFiles       = 256
)

var errBadInput = errors.New("invalid input")

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "cloudrealm-tun:", err)
		os.Exit(1)
	}
}

func run() error {
	if len(os.Args) > 1 {
		return errors.New("no arguments are accepted")
	}
	if os.Geteuid() != 0 {
		return errors.New("not installed as setuid root")
	}
	syscall.Umask(0o022) // with the caller's umask the engine could create world-writable directories
	_ = syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{})
	if err := os.Chdir("/"); err != nil {
		return err
	}

	// Never derived from our own path: the user may have hard-linked this program somewhere else.
	base := filepath.Join(installRoot, strconv.Itoa(os.Getuid()))
	for _, p := range []string{base, filepath.Join(base, "bin"), engineHome(base), filepath.Join(base, "bin", "mihomo")} {
		if err := requireRootOwned(p); err != nil {
			return err
		}
	}
	started, err := prepare(engineHome(base), os.Stdin)
	if err != nil || !started {
		return err
	}
	null, err := os.Open(os.DevNull)
	if err != nil {
		return err
	}
	if err := syscall.Dup2(int(null.Fd()), 0); err != nil {
		return err
	}
	argv, env := engineCommand(base)
	return syscall.Exec(argv[0], argv, env)
}

func engineHome(base string) string { return filepath.Join(base, "run") }

// engineCommand only uses flags every mihomo since v1.19.0 knows. -ext-ctl-unix overrides the configuration's
// external-controller-unix, for which mihomo would unlink any path and serve its API without the secret; the
// socket ends up in a directory only root can enter.
func engineCommand(base string) (argv, env []string) {
	home := engineHome(base)
	argv = []string{
		filepath.Join(base, "bin", "mihomo"),
		"-d", home,
		"-f", filepath.Join(home, configName),
		"-ext-ctl-unix", filepath.Join(home, "ctl", "c.sock"),
	}
	env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=" + home, "TMPDIR=" + home}
	return argv, env
}

func requireRootOwned(p string) error {
	st, err := os.Lstat(p)
	if err != nil {
		return err
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok || sys.Uid != 0 || st.Mode().Perm()&0o022 != 0 || !(st.IsDir() || st.Mode().IsRegular()) {
		return fmt.Errorf("%s is not sealed", p)
	}
	return nil
}

var providerFileName = regexp.MustCompile(`^[^/\x00-\x1f]{1,200}$`)

func entryLimit(name string) (int64, bool) {
	switch name {
	case configName:
		return maxConfigBytes, true
	case "GeoSite.dat", "Country.mmdb", "cache.db":
		return maxAssetBytes, true
	}
	dir, file := path.Split(name)
	return maxConfigBytes, dir == filesPrefix && file != "." && file != ".." && providerFileName.MatchString(file)
}

// prepare unpacks the archive into the engine's home. It reports false when there was nothing to start.
func prepare(home string, in io.Reader) (bool, error) {
	root, err := os.OpenRoot(home) // every access below is confined to home, symlinks included
	if err != nil {
		return false, err
	}
	defer root.Close()

	// Provider files the user removed must not linger; downloaded caches may stay.
	if err := root.RemoveAll("providers/files"); err != nil {
		return false, err
	}
	tr := tar.NewReader(in)
	total, count, haveConfig := int64(0), 0, false
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return false, fmt.Errorf("%w: %v", errBadInput, err)
		}
		limit, ok := entryLimit(h.Name)
		count++
		total += h.Size
		if !ok || h.Typeflag != tar.TypeReg || h.Size > limit || total > maxTotalBytes || count > maxFiles {
			return false, fmt.Errorf("%w: entry %q", errBadInput, h.Name)
		}
		if err := writeEntry(root, h.Name, tr); err != nil {
			return false, err
		}
		haveConfig = haveConfig || h.Name == configName
	}
	if haveConfig {
		return true, os.MkdirAll(filepath.Join(home, "ctl"), 0o700)
	}
	if count > 0 {
		return false, fmt.Errorf("%w: no %s", errBadInput, configName)
	}
	return false, wipe(root)
}

func writeEntry(root *os.Root, name string, src io.Reader) error {
	if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
		return err
	}
	perm := os.FileMode(0o644)
	if name == configName {
		perm = 0o600
	}
	const tmp = ".incoming"
	if err := root.RemoveAll(tmp); err != nil {
		return err
	}
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, src)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = root.Remove(tmp)
		return err
	}
	return root.Rename(tmp, name)
}

func wipe(root *os.Root) error {
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	names, err := d.Readdirnames(-1)
	d.Close()
	if err != nil {
		return err
	}
	for _, n := range names {
		if n == "ctl" { // created by the installer with permissions of its own
			continue
		}
		if err := root.RemoveAll(n); err != nil {
			return err
		}
	}
	return nil
}
