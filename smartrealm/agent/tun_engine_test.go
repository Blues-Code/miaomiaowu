//go:build darwin

package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Set SR_TEST_MIHOMO to a mihomo binary to run the real engine, as a normal user, on a descriptor it did not open.
// A socket pair stands in for the utun interface, so nothing on this computer is changed.
func TestRealEngineUsesHandedOverDescriptor(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	old := tunUsesDescriptor
	tunUsesDescriptor = func() bool { return true }
	defer func() { tunUsesDescriptor = old }()

	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_DGRAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	engineEnd := os.NewFile(uintptr(pair[1]), "engine")
	_ = syscall.SetNonblock(pair[0], true)
	ours := os.NewFile(uintptr(pair[0]), "utun")
	defer ours.Close()

	freePort := func() int {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		return l.Addr().(*net.TCPAddr).Port
	}
	ctrl := fmt.Sprintf("127.0.0.1:%d", freePort())
	yaml := buildManagedMihomoYAMLFull("dns:\n  enable: true\n  enhanced-mode: fake-ip\n  fake-ip-range: 198.18.0.1/16\n  nameserver: [127.0.0.1:1]\nproxies: []\nrules:\n  - MATCH,REJECT\n",
		ctrl, "sec", freePort(), true, false, false, RoutingSplitConfig{}, false)
	yaml = strings.Replace(yaml, "  mtu: 9000\n", "  mtu: 9000\n  recvmsgx: false\n", 1) // needs a real utun socket
	home := t.TempDir()
	cfg := filepath.Join(home, "config.yaml")
	if err := os.WriteFile(cfg, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	logF, err := os.Create(filepath.Join(home, "log"))
	if err != nil {
		t.Fatal(err)
	}
	defer logF.Close()
	cmd := exec.Command(bin, "-d", home, "-f", cfg)
	cmd.Stdout, cmd.Stderr = logF, logF
	cmd.ExtraFiles = []*os.File{engineEnd}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	engineEnd.Close()
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if t.Failed() {
			raw, _ := os.ReadFile(logF.Name())
			t.Logf("engine log:\n%s", raw)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for !clashControllerAlive(ctx, "http://"+ctrl, "sec") {
		if ctx.Err() != nil {
			t.Fatal("engine did not start")
		}
		time.Sleep(50 * time.Millisecond)
	}
	expectDNSAnswer(t, ours, 1)
	if _, sc, err := clashRequest(ctx, "http://"+ctrl, "sec", http.MethodPut, "/configs?force=true", map[string]string{"payload": yaml}, 8*time.Second); err != nil || sc >= 300 {
		t.Fatalf("reload: %d %v", sc, err)
	}
	expectDNSAnswer(t, ours, 2)
}

// expectDNSAnswer sends one DNS query as an IP packet, the way the kernel would deliver it from an application.
func expectDNSAnswer(t *testing.T, tun *os.File, id uint16) {
	t.Helper()
	q := binary.BigEndian.AppendUint16(nil, id)
	q = append(q, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0)
	q = append(q, "\x07example\x03org\x00\x00\x01\x00\x01"...)
	udp := []byte{0xC0, 0x00 + byte(id), 0, 53, 0, byte(8 + len(q)), 0, 0} // checksum 0: not computed
	ip := []byte{0x45, 0, 0, byte(28 + len(q)), 0, byte(id), 0, 0, 64, 17, 0, 0, 198, 18, 0, 1, 198, 18, 0, 2}
	sum := uint32(0)
	for i := 0; i < len(ip); i += 2 {
		sum += uint32(ip[i])<<8 | uint32(ip[i+1])
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	binary.BigEndian.PutUint16(ip[10:], ^uint16(sum))
	pkt := append(append(append([]byte{0, 0, 0, syscall.AF_INET}, ip...), udp...), q...)

	deadline := time.Now().Add(8 * time.Second)
	buf := make([]byte, 9100)
	for time.Now().Before(deadline) {
		if _, err := tun.Write(pkt); err != nil {
			t.Fatalf("the engine closed the interface: %v", err)
		}
		_ = tun.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		for {
			n, err := tun.Read(buf)
			if err != nil {
				break
			}
			if n > 4+28+12 && buf[4] == 0x45 && buf[4+9] == 17 && binary.BigEndian.Uint16(buf[4+28:]) == id {
				if answers := binary.BigEndian.Uint16(buf[4+28+6:]); answers != 1 {
					t.Fatalf("%d answers", answers)
				}
				return
			}
		}
	}
	t.Fatal("no answer through the interface")
}
