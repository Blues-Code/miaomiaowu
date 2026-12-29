package main

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestSanitizeDropFileName(t *testing.T) {
	cases := map[string]string{
		"report.pdf":               "report.pdf",
		"../../etc/passwd":         "passwd",
		`C:\Users\wei\demo.zip`:    "demo.zip",
		"测试:文件*名称?.png":           "测试_文件_名称_.png",
		"  hello world.txt  ":      "hello world.txt",
	}
	for in, want := range cases {
		if got := sanitizeDropFileName(in); got != want {
			t.Errorf("sanitizeDropFileName(%q) = %q, want %q", in, got, want)
		}
	}
	if got := sanitizeDropFileName("../.."); got == "" || got == "." || got == ".." {
		t.Errorf("expected safe fallback name for traversal input, got %q", got)
	}
}

func TestSanitizeSharedPorts(t *testing.T) {
	in := []meshSharedPort{
		{Port: 3000, Label: "Frontend", Proto: "http"},
		{Port: 3000, Label: "Dup", Proto: "http"},
		{Port: 445, Label: "TooLow", Proto: "tcp"},
		{Port: managedCtrlPort, Label: "ReservedCtrl", Proto: "tcp"},
		{Port: managedMixedPort, Label: "ReservedProxy", Proto: "tcp"},
		{Port: meshServicePort, Label: "ReservedSvc", Proto: "http"},
		{Port: 11434, Label: "", Proto: "invalid"},
	}
	got := sanitizeSharedPorts(in)
	if len(got) != 2 {
		t.Fatalf("expected 2 valid ports, got %+v", got)
	}
	if got[0].Port != 3000 || got[0].Label != "Frontend" || got[0].Proto != "http" {
		t.Fatalf("unexpected first port: %+v", got[0])
	}
	if got[1].Port != 11434 || got[1].Label != "Ollama" || got[1].Proto != "http" {
		t.Fatalf("unexpected second port: %+v", got[1])
	}
}

func TestMeshServiceInfoAndDrop(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)

	cfg := &AgentConfig{
		MeshSharedPorts: []meshSharedPort{
			{Port: 11434, Label: "Ollama", Proto: "http"},
		},
	}
	fx := newMeshPeerFixture(t, tmpHome, cfg)
	mm, h := fx.mm, fx.h
	mm.selfName = "TestMac"

	// 1. /mesh/info
	req := httptest.NewRequest(http.MethodGet, "/mesh/info", nil)
	req.RemoteAddr = "100.64.0.9:54321"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /mesh/info, got %d: %s", rec.Code, rec.Body.String())
	}
	var info meshPeerInfoPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.Name != "TestMac" || !info.DropReady || len(info.SharedPorts) != 1 || info.SharedPorts[0].Port != 11434 {
		t.Fatalf("unexpected /mesh/info payload: %+v", info)
	}

	// Non-CGNAT remote IP must be rejected
	reqBad := httptest.NewRequest(http.MethodGet, "/mesh/info", nil)
	reqBad.RemoteAddr = "8.8.8.8:12345"
	recBad := httptest.NewRecorder()
	h.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for public IP, got %d", recBad.Code)
	}

	// 2. /mesh/drop streaming + dedup
	payload := []byte("hello smartrealm mesh drop!")
	drop1 := httptest.NewRequest(http.MethodPost, "/mesh/drop?name=notes.txt&from=MacBook", bytes.NewReader(payload))
	drop1.RemoteAddr = "100.64.0.9:54322"
	fx.authorize(t, drop1, meshActionDrop)
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, drop1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("expected 200 for first drop, got %d: %s", rec1.Code, rec1.Body.String())
	}
	p1 := filepath.Join(tmpHome, "Downloads", "SmartRealm", "notes.txt")
	b1, err := os.ReadFile(p1)
	if err != nil || !bytes.Equal(b1, payload) {
		t.Fatalf("dropped file mismatch: err=%v got=%q", err, string(b1))
	}

	// Second drop with same filename should dedup to "notes (1).txt"
	drop2 := httptest.NewRequest(http.MethodPost, "/mesh/drop?name=notes.txt&from=MacBook", bytes.NewReader([]byte("v2")))
	drop2.RemoteAddr = "100.64.0.9:54323"
	fx.authorize(t, drop2, meshActionDrop)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, drop2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 for second drop, got %d", rec2.Code)
	}
	p2 := filepath.Join(tmpHome, "Downloads", "SmartRealm", "notes (1).txt")
	if b2, err := os.ReadFile(p2); err != nil || string(b2) != "v2" {
		t.Fatalf("deduped file mismatch: err=%v got=%q", err, string(b2))
	}

	// 3. Custom receiver default drop dir + sender-specified dest (desktop / custom / blocked sys path)
	customInbox := filepath.Join(tmpHome, "MyInbox")
	savedDir, err := mm.SetDropDir(customInbox)
	if err != nil || savedDir != customInbox {
		t.Fatalf("SetDropDir failed: dir=%q err=%v", savedDir, err)
	}
	dropDefault := httptest.NewRequest(http.MethodPost, "/mesh/drop?name=inbox.txt&from=WinPC&dest=default", bytes.NewReader([]byte("in-custom")))
	dropDefault.RemoteAddr = "100.64.0.9:54324"
	fx.authorize(t, dropDefault, meshActionDrop)
	recDef := httptest.NewRecorder()
	h.ServeHTTP(recDef, dropDefault)
	if recDef.Code != http.StatusOK {
		t.Fatalf("expected 200 for custom inbox drop, got %d: %s", recDef.Code, recDef.Body.String())
	}
	if b, err := os.ReadFile(filepath.Join(customInbox, "inbox.txt")); err != nil || string(b) != "in-custom" {
		t.Fatalf("custom inbox drop mismatch: err=%v got=%q", err, string(b))
	}

	dropDesktop := httptest.NewRequest(http.MethodPost, "/mesh/drop?name=desk.txt&from=WinPC&dest=desktop", bytes.NewReader([]byte("on-desk")))
	dropDesktop.RemoteAddr = "100.64.0.9:54325"
	fx.authorize(t, dropDesktop, meshActionDrop)
	recDesk := httptest.NewRecorder()
	h.ServeHTTP(recDesk, dropDesktop)
	if recDesk.Code != http.StatusOK {
		t.Fatalf("expected 200 for desktop drop, got %d: %s", recDesk.Code, recDesk.Body.String())
	}
	if b, err := os.ReadFile(filepath.Join(tmpHome, "Desktop", "desk.txt")); err != nil || string(b) != "on-desk" {
		t.Fatalf("desktop drop mismatch: err=%v got=%q", err, string(b))
	}

	dropCustom := httptest.NewRequest(http.MethodPost, "/mesh/drop?name=sub.txt&from=WinPC&dest=custom:~/Desktop/WorkDrop", bytes.NewReader([]byte("in-work")))
	dropCustom.RemoteAddr = "100.64.0.9:54326"
	fx.authorize(t, dropCustom, meshActionDrop)
	recCust := httptest.NewRecorder()
	h.ServeHTTP(recCust, dropCustom)
	if recCust.Code != http.StatusOK {
		t.Fatalf("expected 200 for custom dest drop, got %d: %s", recCust.Code, recCust.Body.String())
	}
	if b, err := os.ReadFile(filepath.Join(tmpHome, "Desktop", "WorkDrop", "sub.txt")); err != nil || string(b) != "in-work" {
		t.Fatalf("custom dest drop mismatch: err=%v got=%q", err, string(b))
	}

	// System path must be refused with a clear reason, never silently redirected
	if got, err := mm.resolveDropTargetDir("custom:/etc/evil"); err == nil {
		t.Fatalf("expected blocked system path to be refused, got %q", got)
	}
}

func TestMeshBuiltinPasswordlessSSHAndSingleUseTicket(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)

	cfg := &AgentConfig{}
	fx := newMeshPeerFixture(t, tmpHome, cfg)
	mm, h := fx.mm, fx.h

	// Issue a one-time ticket via HTTP endpoint (loopback allowed in tests)
	req := httptest.NewRequest(http.MethodPost, "/mesh/term-ticket", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	fx.authorize(t, req, meshActionTerminal)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /mesh/term-ticket, got %d: %s", rec.Code, rec.Body.String())
	}
	var tk struct {
		OK     bool   `json:"ok"`
		Ticket string `json:"ticket"`
		Port   int    `json:"port"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &tk); err != nil || !tk.OK || len(tk.Ticket) < 16 {
		t.Fatalf("unexpected term-ticket response: %s", rec.Body.String())
	}

	signer, err := loadOrCreateMeshSSHHostKey()
	if err != nil {
		t.Fatalf("loadOrCreateMeshSSHHostKey: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	go mm.serveMeshSSH(ln, signer)

	// 1. Passwordless login with one-time sr-<ticket> succeeds and runs exec command
	clientCfg := &ssh.ClientConfig{
		User:            meshTermTicketPrefix + tk.Ticket,
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	}
	cli, err := ssh.Dial("tcp", ln.Addr().String(), clientCfg)
	if err != nil {
		t.Fatalf("expected passwordless mesh SSH dial to succeed, got: %v", err)
	}
	sess, err := cli.NewSession()
	if err != nil {
		_ = cli.Close()
		t.Fatalf("NewSession: %v", err)
	}
	out, err := sess.CombinedOutput("echo smartrealm-ssh-ok")
	_ = sess.Close()
	_ = cli.Close()
	if err != nil {
		t.Fatalf("exec failed: %v (out=%q)", err, string(out))
	}
	if !strings.Contains(string(out), "smartrealm-ssh-ok") {
		t.Fatalf("unexpected ssh exec output: %q", string(out))
	}

	// 2. Replaying the same one-time ticket MUST be rejected
	cli2, err := ssh.Dial("tcp", ln.Addr().String(), clientCfg)
	if err == nil {
		_ = cli2.Close()
		t.Fatalf("expected replayed ticket to be rejected, but dial succeeded")
	}
}
