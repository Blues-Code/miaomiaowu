package main

import (
	"strings"
	"testing"
)

func TestTUNSectionDescriptor(t *testing.T) {
	old := tunUsesDescriptor
	defer func() { tunUsesDescriptor = old }()
	build := func(descriptor, mesh bool, raw string) string {
		tunUsesDescriptor = func() bool { return descriptor }
		return buildManagedMihomoYAMLFull(raw, managedControllerAddr, "s", managedMixedPort, true, false, mesh, RoutingSplitConfig{}, false)
	}
	raw := "dns:\n  enable: true\n  fake-ip-range: 198.18.0.1/16\nproxies: []\nrules:\n  - MATCH,DIRECT\n"

	plain := build(false, false, raw)
	if !strings.Contains(plain, "\n  auto-route: true\n") || !strings.Contains(plain, "route-exclude-address:\n    - 10.0.0.0/8\n") ||
		strings.Contains(plain, "file-descriptor") || tunInterfaceKey(plain) != "" {
		t.Fatal(plain)
	}
	fd := build(true, false, raw)
	if !strings.Contains(fd, "file-descriptor: 3\n") || strings.Contains(fd, "auto-route: true") || strings.Contains(fd, "route-exclude-address") {
		t.Fatal(fd)
	}
	ex, ok := tunExcludes(fd)
	if !ok || !strings.HasPrefix(ex, "10.0.0.0/8,") || !strings.Contains(ex, "100.64.0.0/10") {
		t.Fatalf("%q %v", ex, ok)
	}
	// Rewriting an already rewritten file is what every toggle does.
	if again := build(true, false, fd); strings.Count(again, "file-descriptor") != 1 || strings.Count(again, tunExcludesComment) != 1 {
		t.Fatal(again)
	}
	if back := build(false, false, fd); strings.Contains(back, "file-descriptor") || strings.Contains(back, tunExcludesComment) {
		t.Fatal(back)
	}
	key := tunInterfaceKey(fd)
	if key == tunInterfaceKey(build(true, true, raw)) {
		t.Fatal("mesh routing changes the routes")
	}
	if key == tunInterfaceKey(build(true, false, strings.Replace(raw, "198.18.0.1", "28.0.0.1", 1))) {
		t.Fatal("the fake-IP range changes the interface")
	}
	if key != tunInterfaceKey(build(true, false, raw+"  - DOMAIN,a.b,DIRECT\n")) {
		t.Fatal("rules do not concern the interface")
	}

	tunUsesDescriptor = func() bool { return false }
	custom, err := buildUnmanagedCustomMihomoYAML("proxies: []\nrules: [MATCH,DIRECT]\n", managedControllerAddr, "s", 1, true, false)
	if err != nil || !strings.Contains(custom, "stack: system") {
		t.Fatal(custom, err)
	}
	tunUsesDescriptor = func() bool { return true }
	custom, _ = buildUnmanagedCustomMihomoYAML("proxies: []\nrules: [MATCH,DIRECT]\n", managedControllerAddr, "s", 1, true, false)
	if ex, ok := tunExcludes(custom); !ok || ex != "" || !strings.Contains(custom, "stack: gVisor") {
		t.Fatal(custom)
	}
}
