//go:build darwin

// Command tunlauncher is the only setuid-root program CloudRealm installs. It does the few things that need
// root for TUN mode and nothing else:
//
//  1. create a utun interface with a fixed address and MTU,
//  2. route the internet into it, except for the prefixes given on the command line,
//  3. give up root for good and exec the engine as the calling user, with the interface on descriptor 3.
//
// The engine therefore never runs as root, so neither its configuration, its API nor a bug in it can. The
// interface and its routes disappear by themselves when the engine exits. Which program is started does not
// matter for security: it only gets the rights the caller already has.
//
// Usage: cloudrealm-tun-v2 <excluded prefixes, comma separated, may be empty> <engine> [arguments]
package main

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"go4.org/netipx"
)

const (
	engineFD    = 3 // "file-descriptor" in the agent's tun section
	tunMTU      = 9000
	maxExcludes = 256
)

var (
	tunAddr4 = netip.MustParsePrefix("198.18.0.1/30")
	tunAddr6 = netip.MustParsePrefix("fdfe:dcba:9876::1/126")
)

func main() {
	if err := run(os.Args); err != nil {
		fmt.Fprintln(os.Stderr, "cloudrealm-tun:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) < 3 || !filepath.IsAbs(args[2]) {
		return errors.New("usage: cloudrealm-tun <excluded prefixes> </path/to/engine> [arguments]")
	}
	excludes, err := parseExcludes(args[1])
	if err != nil {
		return err
	}
	routes, err := internetRoutes(excludes)
	if err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("not installed as setuid root")
	}
	fd, err := openTUN(routes)
	if err != nil {
		return err
	}
	if err := dropRoot(); err != nil {
		return err
	}
	if fd != engineFD {
		if err := syscall.Dup2(fd, engineFD); err != nil {
			return err
		}
	} else if _, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_SETFD, 0); errno != 0 {
		return errno
	}
	return syscall.Exec(args[2], args[2:], os.Environ())
}

// dropRoot sets the real, effective and saved ids to the caller's and proves that there is no way back.
func dropRoot() error {
	uid, gid := os.Getuid(), os.Getgid()
	if err := syscall.Setgid(gid); err != nil {
		return err
	}
	if err := syscall.Setuid(uid); err != nil {
		return err
	}
	if os.Geteuid() != uid || os.Getegid() != gid || (uid != 0 && syscall.Seteuid(0) == nil) {
		return errors.New("could not give up root")
	}
	return nil
}

func parseExcludes(list string) ([]netip.Prefix, error) {
	if list == "" {
		return nil, nil
	}
	parts := strings.Split(list, ",")
	if len(parts) > maxExcludes {
		return nil, errors.New("too many excluded prefixes")
	}
	out := make([]netip.Prefix, 0, len(parts))
	for _, p := range parts {
		prefix, err := netip.ParsePrefix(p)
		if err != nil {
			return nil, err
		}
		out = append(out, prefix.Masked())
	}
	return out, nil
}

// internetRoutes covers all of IPv4 and IPv6 without ever using a /0: the system's own default route has to stay
// in place because the engine reads the physical interface from it. 0.0.0.0/8 and ::/8 are left out.
func internetRoutes(excludes []netip.Prefix) ([]netip.Prefix, error) {
	var b netipx.IPSetBuilder
	b.AddPrefix(netip.MustParsePrefix("0.0.0.0/0"))
	b.AddPrefix(netip.MustParsePrefix("::/0"))
	b.RemovePrefix(netip.MustParsePrefix("0.0.0.0/8"))
	b.RemovePrefix(netip.MustParsePrefix("::/8"))
	for _, p := range excludes {
		b.RemovePrefix(p)
	}
	set, err := b.IPSet()
	if err != nil {
		return nil, err
	}
	return set.Prefixes(), nil
}

// retryBusy waits for the routes of an engine that was stopped a moment ago to disappear.
func retryBusy(limit time.Duration, f func() error) error {
	deadline := time.Now().Add(limit)
	for {
		err := f()
		if !errors.Is(err, syscall.EEXIST) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(50 * time.Millisecond)
	}
}
