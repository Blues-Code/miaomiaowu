//go:build darwin

package main

import (
	"errors"
	"net/netip"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/net/route"
	"golang.org/x/sys/unix"
)

func TestInternetRoutes(t *testing.T) {
	all, err := internetRoutes(nil)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, r := range all {
		if r.Addr().Is4() {
			got = append(got, r.String())
		}
	}
	// The same ranges mihomo itself uses on macOS.
	if s := strings.Join(got, " "); s != "1.0.0.0/8 2.0.0.0/7 4.0.0.0/6 8.0.0.0/5 16.0.0.0/4 32.0.0.0/3 64.0.0.0/2 128.0.0.0/1" {
		t.Fatal(s)
	}
	if len(all) != 16 {
		t.Fatalf("IPv6 is not covered: %v", all)
	}

	excludes, err := parseExcludes("10.0.0.0/8,192.168.7.1/16,fc00::/7")
	if err != nil {
		t.Fatal(err)
	}
	routes, err := internetRoutes(excludes)
	if err != nil {
		t.Fatal(err)
	}
	covered := func(ip string) bool {
		for _, r := range routes {
			if r.Contains(netip.MustParseAddr(ip)) {
				return true
			}
		}
		return false
	}
	for ip, want := range map[string]bool{
		"1.1.1.1": true, "11.0.0.1": true, "198.18.0.2": true, "2606:4700::1": true,
		"10.1.2.3": false, "192.168.1.1": false, "fd00::1": false, "0.1.2.3": false,
	} {
		if covered(ip) != want {
			t.Errorf("%s routed=%v, want %v", ip, !want, want)
		}
	}
	for _, r := range routes {
		if r.Bits() == 0 {
			t.Fatal("the system default route must stay visible to the engine")
		}
	}
}

func TestRejectsBadCommandLines(t *testing.T) {
	for _, args := range [][]string{
		{"x"}, {"x", ""}, {"x", "", "mihomo"}, {"x", "nonsense", "/bin/ls"}, {"x", "10.0.0.0/8,", "/bin/ls"},
		{"x", strings.Repeat("10.0.0.0/8,", maxExcludes) + "10.0.0.0/8", "/bin/ls"},
	} {
		if err := run(args); err == nil || strings.Contains(err.Error(), "setuid") {
			t.Errorf("%.40q: %v", args, err)
		}
	}
	if os.Geteuid() != 0 {
		if err := run([]string{"x", "", "/bin/ls"}); err == nil || !strings.Contains(err.Error(), "setuid") {
			t.Errorf("started without root: %v", err)
		}
	}
}

// Sizes from the SDK headers (net/if.h, netinet6/in6_var.h); the kernel derives the ioctl numbers from them.
func TestKernelStructLayout(t *testing.T) {
	var r6 ifAliasReq6
	if unsafe.Sizeof(ifAliasReq{}) != 64 || unsafe.Sizeof(r6) != 128 ||
		unsafe.Offsetof(r6.flags) != 100 || unsafe.Offsetof(r6.expire) != 104 || unsafe.Offsetof(r6.validLife) != 120 {
		t.Fatal("ioctl structs do not match the system headers")
	}
}

func TestRouteRequest(t *testing.T) {
	for _, want := range []string{"64.0.0.0/2", "2000::/3"} {
		raw, err := routeRequest(netip.MustParsePrefix(want))
		if err != nil {
			t.Fatal(err)
		}
		msgs, err := route.ParseRIB(route.RIBTypeRoute, raw)
		if err != nil || len(msgs) != 1 {
			t.Fatalf("%v %v", msgs, err)
		}
		m := msgs[0].(*route.RouteMessage)
		var dst, gw, gwWant netip.Addr
		switch a := m.Addrs[unix.RTAX_DST].(type) {
		case *route.Inet4Addr:
			dst, gw, gwWant = netip.AddrFrom4(a.IP), netip.AddrFrom4(m.Addrs[unix.RTAX_GATEWAY].(*route.Inet4Addr).IP), tunAddr4.Addr()
		case *route.Inet6Addr:
			dst, gw, gwWant = netip.AddrFrom16(a.IP), netip.AddrFrom16(m.Addrs[unix.RTAX_GATEWAY].(*route.Inet6Addr).IP), tunAddr6.Addr()
		}
		if m.Type != unix.RTM_ADD || dst != netip.MustParsePrefix(want).Addr() || gw != gwWant {
			t.Fatalf("%s: dst=%v gw=%v", want, dst, gw)
		}
	}
}

func TestRetryBusy(t *testing.T) {
	n := 0
	if err := retryBusy(time.Second, func() error {
		if n++; n < 3 {
			return syscall.EEXIST
		}
		return nil
	}); err != nil || n != 3 {
		t.Fatalf("n=%d err=%v", n, err)
	}
	if err := retryBusy(0, func() error { return syscall.EEXIST }); !errors.Is(err, syscall.EEXIST) {
		t.Fatal(err)
	}
	if err := retryBusy(time.Hour, func() error { return syscall.EPERM }); !errors.Is(err, syscall.EPERM) {
		t.Fatal(err)
	}
}
