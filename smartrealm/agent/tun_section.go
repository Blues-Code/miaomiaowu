package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
)

// tunDescriptorSection is the start of a "tun:" section whose interface comes from the macOS launcher as
// descriptor 3 (engineFD in tunlauncher/main.go) instead of being created by the engine.
const (
	tunDescriptorSection = "tun:\n  enable: true\n  file-descriptor: 3\n"
	tunExcludesComment   = "  # launcher excludes: "
)

// writeTUNSection emits the "tun:" section. With a descriptor the engine never sees the excluded prefixes: the
// launcher needs them, and it reads them from the comment (see tunExcludes). The stack is always gVisor then: the
// others need the interface address to match the configuration's fake-IP range.
func writeTUNSection(b *strings.Builder, stack string, excludes []string, descriptor bool) {
	const common = "  auto-detect-interface: true\n  dns-hijack:\n    - any:53\n"
	if descriptor {
		b.WriteString(tunDescriptorSection + "  stack: gVisor\n  mtu: 9000\n  auto-route: false\n" + common)
		b.WriteString(tunExcludesComment + strings.Join(excludes, ",") + "\n")
		return
	}
	b.WriteString("tun:\n  enable: true\n  stack: " + stack + "\n  auto-route: true\n" + common)
	if len(excludes) > 0 {
		b.WriteString("  route-exclude-address:\n")
	}
	for _, e := range excludes {
		b.WriteString("    - " + e + "\n")
	}
}

// tunExcludes returns the prefixes the launcher has to leave alone; ok is false when the configuration does not
// use a descriptor.
func tunExcludes(yaml string) (excludes string, ok bool) {
	i := strings.Index("\n"+yaml, "\n"+tunDescriptorSection)
	if i < 0 {
		return "", false
	}
	_, rest, ok := strings.Cut(yaml[i:], "\n"+tunExcludesComment)
	excludes, _, _ = strings.Cut(rest, "\n")
	return excludes, ok
}

// tunInterfaceKey describes everything that is fixed while the engine holds the launcher's interface: its routes,
// and the fake-IP range, because the engine closes and reopens the interface when that changes, which only works
// for one it created itself. Empty when no descriptor is used.
func tunInterfaceKey(yaml string) string {
	excludes, ok := tunExcludes(yaml)
	if !ok {
		return ""
	}
	key := excludes
	for _, line := range strings.Split(yaml, "\n") {
		if t := strings.TrimSpace(line); strings.HasPrefix(t, "fake-ip-range") {
			key += "\n" + t
		}
	}
	return key
}

func (m *CoreManager) tunKeyPath() string { return filepath.Join(m.coreDir(), "tun-interface") }

// syncTUNInterface restarts the engine when the configuration on disk needs other routes than the running
// interface has. Call it after every hot reload; a reload alone cannot change them.
func (m *CoreManager) syncTUNInterface(ctx context.Context) {
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		return
	}
	want := tunInterfaceKey(string(raw))
	m.mu.Lock()
	active := m.running && m.tunOn && !m.reloadingTUN
	m.mu.Unlock()
	if !active || want == "" {
		return
	}
	if have, err := os.ReadFile(m.tunKeyPath()); err == nil && string(have) == want {
		return
	}
	log.Printf("core: TUN routes changed, restarting the engine")
	stops := m.stopCount()
	if !m.startMu.TryLock() {
		// Callers hold yamlMu and the start in progress may be waiting for that, so waiting here could block both.
		go func() {
			rCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreRestartTimeout)
			defer cancel()
			if m.lockStart(rCtx) != nil {
				return
			}
			m.startMu.Unlock()
			m.syncTUNInterface(rCtx)
		}()
		return
	}
	defer m.startMu.Unlock()
	if err := m.restartEngineLocked(ctx, stops, true, false); err != nil {
		log.Printf("core: restart for new TUN routes failed: %v", err)
	}
}
