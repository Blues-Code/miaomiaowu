package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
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
		{Port: 22, Label: "TooLow", Proto: "tcp"},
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
	mm := newMeshManager(filepath.Join(tmpHome, "config.json"), cfg)
	mm.selfName = "TestMac"
	h := mm.newMeshServiceHTTPHandler()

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
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, drop2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 for second drop, got %d", rec2.Code)
	}
	p2 := filepath.Join(tmpHome, "Downloads", "SmartRealm", "notes (1).txt")
	if b2, err := os.ReadFile(p2); err != nil || string(b2) != "v2" {
		t.Fatalf("deduped file mismatch: err=%v got=%q", err, string(b2))
	}
}
