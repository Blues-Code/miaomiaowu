//go:build !windows

package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSubscriptionReloadLeavesConnectionsAlone(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	var reloads, closed atomic.Int32
	ctrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch {
		case req.Method == http.MethodDelete:
			closed.Add(1)
		case req.Method == http.MethodPut && req.URL.Path == "/configs":
			reloads.Add(1)
		case req.URL.Path == "/connections":
			_, _ = w.Write([]byte(`{"connections":[{"id":"a","chains":["a","SmartRealm","` + exitGuardGroupName + `"]},{"id":"b","chains":["a","` + fastTrackGroupName + `"]}]}`))
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(ctrl.Close)
	r.ctrlURL = ctrl.URL

	r.setSub(fmt.Sprintf(rigSubscription, "v2"))
	if err := r.ReloadSubscription(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	if reloads.Load() != 1 || closed.Load() != 0 {
		t.Fatalf("%d reloads, %d connections closed", reloads.Load(), closed.Load())
	}
	if n := r.SeverGuardConnections(context.Background()); n != 2 || closed.Load() != 2 { // the user's own button still works
		t.Fatalf("%d connections closed on request", n)
	}
}

// Set SR_TEST_MIHOMO to a mihomo binary to check with the real engine that connections survive a subscription which
// drops their node. GeoSite.dat and Country.mmdb are taken from the same directory. Only loopback ports are used.
func TestRealEngineKeepsConnectionsOnSubscriptionReload(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	cert, key := testCertPEM(t)
	indent := func(s string) string { return "      " + strings.ReplaceAll(strings.TrimSpace(s), "\n", "\n      ") }
	tls := "    certificate: |\n" + indent(cert) + "\n    private-key: |\n" + indent(key) + "\n"
	const uuid = "b831381d-6324-4d53-ad4f-8cda48b30811"
	protocols := []string{"ss", "trojan", "vless", "hysteria2", "anytls"}
	ports := map[string]int{}
	for _, p := range protocols {
		ports[p] = testFreePort(t)
	}

	tcpEcho, udpEcho := startEcho(t)
	server := fmt.Sprintf("log-level: warning\nexternal-controller: 127.0.0.1:%d\nhosts: {'*.test': 127.0.0.1}\ndns: {enable: true, use-hosts: true, nameserver: ['127.0.0.1:1']}\nlisteners:\n", testFreePort(t)) +
		fmt.Sprintf("  - {name: ss, type: shadowsocks, listen: 127.0.0.1, port: %d, cipher: aes-128-gcm, password: pw, udp: true}\n", ports["ss"]) +
		fmt.Sprintf("  - name: trojan\n    type: trojan\n    listen: 127.0.0.1\n    port: %d\n    users: [{username: u, password: pw}]\n%s", ports["trojan"], tls) +
		fmt.Sprintf("  - name: vless\n    type: vless\n    listen: 127.0.0.1\n    port: %d\n    users: [{username: u, uuid: %s}]\n%s", ports["vless"], uuid, tls) +
		fmt.Sprintf("  - name: hysteria2\n    type: hysteria2\n    listen: 127.0.0.1\n    port: %d\n    users: {u: pw}\n%s", ports["hysteria2"], tls) +
		fmt.Sprintf("  - name: anytls\n    type: anytls\n    listen: 127.0.0.1\n    port: %d\n    users: {u: pw}\n%s", ports["anytls"], tls) +
		"rules: ['MATCH,DIRECT']\n"
	startRealEngine(t, bin, t.TempDir(), server)

	subscription := func(names []string, suffix string) string {
		var proxies, group, rules strings.Builder
		for _, p := range names {
			extra := map[string]string{
				"ss":        "cipher: aes-128-gcm, password: pw, udp: true",
				"trojan":    "password: pw, skip-cert-verify: true, sni: a.test",
				"vless":     "uuid: " + uuid + ", tls: true, skip-cert-verify: true, servername: a.test",
				"hysteria2": "password: pw, skip-cert-verify: true, sni: a.test",
				"anytls":    "password: pw, skip-cert-verify: true, sni: a.test",
			}[p]
			fmt.Fprintf(&proxies, "  - {name: %s%s, type: %s, server: 127.0.0.1, port: %d, %s}\n", p, suffix, p, ports[p], extra)
			fmt.Fprintf(&group, ", %s%s", p, suffix)
			fmt.Fprintf(&rules, "  - DOMAIN,%s.test,%s%s\n", p, p, suffix)
		}
		fmt.Fprintf(&rules, "  - DST-PORT,%d,ss%s\n", udpEcho, suffix)
		for i := range 1500 { // about the size of a real one
			fmt.Fprintf(&rules, "  - DOMAIN-SUFFIX,site%d.example,SmartRealm\n", i)
		}
		return "proxies:\n" + proxies.String() + "proxy-groups:\n  - {name: SmartRealm, type: select, proxies: [" + group.String()[2:] + "]}\nrules:\n" + rules.String() + "  - MATCH,SmartRealm\n"
	}

	var sub atomic.Value
	sub.Store(subscription(protocols, ""))
	subSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, sub.Load().(string)) }))
	defer subSrv.Close()
	home := useTempDataDir(t)
	m := newCoreManager(filepath.Join(home, "config.json"), &AgentConfig{Server: subSrv.URL, SubURL: subSrv.URL + "/sub", MeshMode: "off"})
	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	for from, to := range map[string]string{bin: m.enginePath(), filepath.Join(filepath.Dir(bin), "GeoSite.dat"): filepath.Join(m.coreDir(), "GeoSite.dat"), filepath.Join(filepath.Dir(bin), "Country.mmdb"): filepath.Join(m.coreDir(), "Country.mmdb")} {
		raw, err := os.ReadFile(from)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(to, raw, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.SyncSubscription(context.Background(), ""); err != nil {
		t.Fatal(err)
	}

	// The agent's fixed ports may belong to an agent in use on this computer: move the test engine to others.
	mixed, ctrlPort := testFreePort(t), testFreePort(t)
	udpRule := fmt.Sprintf("  - DST-PORT,%d,", udpEcho)
	move := func(yaml string) string {
		// The UDP target is on loopback, which would go direct: let its rule come first.
		if before, rest, ok := strings.Cut(yaml, udpRule); ok {
			node, after, _ := strings.Cut(rest, "\n")
			yaml = strings.Replace(before+after, "\nrules:\n", "\nrules:\n"+udpRule+node+"\n", 1)
		}
		yaml = strings.Replace(yaml, fmt.Sprintf("mixed-port: %d\n", managedMixedPort), fmt.Sprintf("mixed-port: %d\n", mixed), 1)
		return strings.Replace(yaml, managedControllerAddr, fmt.Sprintf("127.0.0.1:%d", ctrlPort), 1)
	}
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), exitGuardGroupName) {
		t.Fatal("not a managed configuration")
	}
	startRealEngine(t, bin, m.coreDir(), move(string(raw)))
	target, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", ctrlPort))
	proxy := httputil.NewSingleHostReverseProxy(target)
	ctrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodPut && req.URL.Path == "/configs" {
			var body map[string]string
			_ = json.NewDecoder(req.Body).Decode(&body)
			body["payload"] = move(body["payload"])
			moved, _ := json.Marshal(body)
			req.Body, req.ContentLength = io.NopCloser(bytes.NewReader(moved)), int64(len(moved))
			t0 := time.Now()
			defer func() { t.Logf("engine reload took %v", time.Since(t0).Round(time.Millisecond)) }()
		}
		proxy.ServeHTTP(w, req)
	}))
	defer ctrl.Close()
	m.ctrlURL, m.running = ctrl.URL, true
	if err := m.reapplyExitGroups(context.Background()); err != nil {
		t.Fatal(err)
	}
	udpNodes := func() (nodes []string) { // of the UDP session in use
		raw, _, err := clashRequest(context.Background(), ctrl.URL, m.secret, http.MethodGet, "/connections", nil, 3*time.Second)
		var list struct {
			Connections []struct {
				ID       string
				Chains   []string
				Metadata struct{ Network string }
			}
		}
		if err != nil || json.Unmarshal(raw, &list) != nil {
			t.Fatalf("connections: %v", err)
		}
		for _, c := range list.Connections {
			if c.Metadata.Network == "udp" {
				nodes = append(nodes, c.ID+" "+strings.Join(c.Chains, ","))
			}
		}
		return nodes
	}

	// One connection per protocol exchanges data all the time.
	stop := make(chan struct{})
	var wg sync.WaitGroup
	rounds := map[string]*atomic.Int64{}
	for _, p := range protocols {
		c, err := socksDial(mixed, p+".test", tcpEcho)
		if err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		defer c.Close()
		n := &atomic.Int64{}
		rounds[p] = n
		wg.Add(1)
		go func() {
			defer wg.Done()
			var slowest time.Duration
			buf := make([]byte, 8)
			for i := uint64(1); ; i++ {
				select {
				case <-stop:
					t.Logf("%s: %d round trips, slowest %v", p, n.Load(), slowest.Round(time.Millisecond))
					return
				case <-time.After(5 * time.Millisecond):
				}
				t0 := time.Now()
				_ = c.SetDeadline(t0.Add(5 * time.Second))
				binary.BigEndian.PutUint64(buf, i)
				if _, err := c.Write(buf); err != nil {
					t.Errorf("%s was cut: %v", p, err)
					return
				}
				if _, err := io.ReadFull(c, buf); err != nil || binary.BigEndian.Uint64(buf) != i {
					t.Errorf("%s was cut: %v", p, err)
					return
				}
				slowest = max(slowest, time.Since(t0))
				n.Add(1)
			}
		}()
	}
	// So does a UDP session, as used by calls and games.
	udp, udpDst := socksUDP(t, mixed, udpEcho)
	var udpSent, udpGot atomic.Int64
	wg.Add(2)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				time.Sleep(200 * time.Millisecond)
				udp.Close()
				return
			case <-time.After(5 * time.Millisecond):
				if _, err := udp.Write(append(append([]byte{}, udpDst...), "ping"...)); err == nil {
					udpSent.Add(1)
				}
			}
		}
	}()
	go func() {
		defer wg.Done()
		buf := make([]byte, 1500)
		for {
			if _, err := udp.Read(buf); err != nil {
				return
			}
			udpGot.Add(1)
		}
	}()
	// And new connections are opened the whole time.
	var opened, refused atomic.Int64
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				case <-time.After(5 * time.Millisecond):
				}
				if err := socksRoundTrip(mixed, "new.test", tcpEcho); err != nil {
					refused.Add(1)
				} else {
					opened.Add(1)
				}
			}
		}()
	}

	time.Sleep(time.Second)
	t.Logf("before: %d opened, %d failed; UDP %d/%d", opened.Load(), refused.Load(), udpGot.Load(), udpSent.Load())
	udpBefore := udpNodes()
	if len(udpBefore) != 1 || !strings.HasSuffix(udpBefore[0], " ss") {
		t.Errorf("UDP does not use the node: %v", udpBefore)
	}
	if refused.Load() > 0 {
		t.Error("new connections fail without any reload")
	}
	// 有活动连接时给订阅规则做备注。接下来每次更新都会更换它的去向。
	const note = "测试长连接"
	if list, err := m.GetSubscriptionRules(); err != nil || len(list.Rules) == 0 || list.Rules[0].Value != "ss.test" {
		t.Errorf("未读到原始订阅规则: %v", err)
	} else if err := m.SetRuleNote(list.ProfileID, list.Rules[0].ID, note); err != nil {
		t.Error(err)
	}
	for i := range 4 { // every node changes its name, so none of the old ones is left
		sub.Store(subscription(protocols, fmt.Sprintf("-%d", i)))
		before := refused.Load()
		if err := m.ReloadSubscription(context.Background(), ""); err != nil {
			t.Fatal(err)
		}
		time.Sleep(1500 * time.Millisecond) // leaves time for the engine's garbage collection
		t.Logf("reload %d: %d new connections failed", i+1, refused.Load()-before)
	}
	sub.Store(subscription([]string{"ss"}, "-only"))
	if err := m.ReloadSubscription(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * time.Second)
	at := map[string]int64{}
	for p, n := range rounds {
		at[p] = n.Load()
	}
	time.Sleep(200 * time.Millisecond)
	for p, n := range rounds {
		if n.Load() == at[p] {
			t.Errorf("%s no longer transfers data", p)
		}
	}
	if now := udpNodes(); fmt.Sprint(now) != fmt.Sprint(udpBefore) {
		t.Errorf("UDP session replaced: %v, now %v", udpBefore, now)
	}
	close(stop)
	wg.Wait()
	if list, err := m.GetSubscriptionRules(); err != nil || len(list.Rules) == 0 || list.Rules[0].Target != "ss-only" || list.Rules[0].Note != note {
		t.Errorf("多次更新后应看到新去向和原备注: %v", err)
	}
	t.Logf("new connections: %d opened, %d failed; UDP: %d of %d answered", opened.Load(), refused.Load(), udpGot.Load(), udpSent.Load())
	if udpGot.Load() < udpSent.Load()*9/10 {
		t.Error("the UDP session was cut")
	}
}

func testFreePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func testCertPEM(t *testing.T) (cert, key string) {
	t.Helper()
	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{"a.test"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := x509.MarshalPKCS8PrivateKey(priv)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: raw}))
}

func startRealEngine(t *testing.T, bin, home, yaml string) {
	t.Helper()
	cfg := filepath.Join(home, "test-engine.yaml")
	if err := os.WriteFile(cfg, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	logF, err := os.Create(filepath.Join(home, "test-engine.log"))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-d", home, "-f", cfg)
	cmd.Stdout, cmd.Stderr = logF, logF
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		logF.Close()
		if t.Failed() {
			raw, _ := os.ReadFile(logF.Name())
			t.Logf("engine log:\n%s", raw[max(0, len(raw)-4000):])
		}
	})
	_, rest, _ := strings.Cut(yaml, "external-controller: ")
	addr, _, _ := strings.Cut(rest, "\n")
	for range 200 {
		if c, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
			c.Close()
			time.Sleep(300 * time.Millisecond)
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("engine did not start")
}

func startEcho(t *testing.T) (tcpPort, udpPort int) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close(); u.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := u.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = u.WriteTo(buf[:n], from)
		}
	}()
	return l.Addr().(*net.TCPAddr).Port, u.LocalAddr().(*net.UDPAddr).Port
}

func socksAddr(host string, port int) []byte {
	return binary.BigEndian.AppendUint16(append([]byte{3, byte(len(host))}, host...), uint16(port))
}

func socksRequest(proxyPort int, cmd byte, addr []byte) (net.Conn, []byte, error) {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", proxyPort), 3*time.Second)
	if err != nil {
		return nil, nil, err
	}
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	reply := make([]byte, 12) // method selection, then an IPv4 reply
	_, err = c.Write([]byte{5, 1, 0})
	if err == nil {
		_, err = io.ReadFull(c, reply[:2])
	}
	if err == nil {
		_, err = c.Write(append([]byte{5, cmd, 0}, addr...))
	}
	if err == nil {
		_, err = io.ReadFull(c, reply[2:])
	}
	if err == nil && reply[3] != 0 {
		err = fmt.Errorf("SOCKS error %d", reply[3])
	}
	if err != nil {
		c.Close()
		return nil, nil, err
	}
	return c, reply[6:], nil
}

func socksDial(proxyPort int, host string, port int) (net.Conn, error) {
	c, _, err := socksRequest(proxyPort, 1, socksAddr(host, port))
	return c, err
}

func socksRoundTrip(proxyPort int, host string, port int) error {
	c, err := socksDial(proxyPort, host, port)
	if err != nil {
		return err
	}
	defer c.Close()
	if _, err := c.Write([]byte("hello")); err != nil {
		return err
	}
	_, err = io.ReadFull(c, make([]byte, 5))
	return err
}

func socksUDP(t *testing.T, proxyPort, port int) (net.Conn, []byte) {
	t.Helper()
	ctl, relay, err := socksRequest(proxyPort, 3, []byte{1, 0, 0, 0, 0, 0, 0})
	if err != nil {
		t.Fatal(err)
	}
	_ = ctl.SetDeadline(time.Time{})
	t.Cleanup(func() { ctl.Close() })
	c, err := net.Dial("udp", fmt.Sprintf("127.0.0.1:%d", binary.BigEndian.Uint16(relay[4:])))
	if err != nil {
		t.Fatal(err)
	}
	return c, binary.BigEndian.AppendUint16([]byte{0, 0, 0, 1, 127, 0, 0, 1}, uint16(port))
}
