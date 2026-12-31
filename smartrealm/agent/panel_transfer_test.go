//go:build darwin || windows

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPanelLocalTransfer(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	remoteDeskMu.Lock()
	previous := remoteDeskList
	remoteDeskList = []remoteDeskSession{{ID: "active", EmbedURL: "https://viewer.invalid"}}
	remoteDeskMu.Unlock()
	defer func() { remoteDeskMu.Lock(); remoteDeskList = previous; remoteDeskMu.Unlock() }()
	handler := localTransferHandler(func(r *http.Request) bool { return r.URL.Query().Get("t") == "test" })
	request := func(path, session, origin, body string, cancel bool) *httptest.ResponseRecorder {
		method := "GET"
		if strings.HasPrefix(path, "upload") {
			method = "POST"
		}
		r := httptest.NewRequest(method, "http://localhost/api/local-files/"+path, strings.NewReader(body))
		r.Header.Set("X-SR-Transfer-Session", session)
		r.Header.Set("Origin", origin)
		if cancel {
			ctx, stop := context.WithCancel(r.Context())
			stop()
			r = r.WithContext(ctx)
		}
		w := httptest.NewRecorder()
		handler(w, r)
		return w
	}
	for _, tt := range [][3]string{{"list?t=bad", "active", ""}, {"list?t=test", "", ""}, {"list?t=test", "closed", ""}, {"list?t=test", "active", "https://viewer.invalid"}, {"download?t=test&path=.private", "active", ""}} {
		if w := request(tt[0], tt[1], tt[2], "", false); w.Code != 403 {
			t.Fatalf("%v: %d", tt, w.Code)
		}
	}
	const dest = "upload?t=test&dir=home&name=sample.txt"
	request(dest, "active", "", "incomplete", true)
	if entries, err := os.ReadDir(home); err != nil || len(entries) != 0 {
		t.Fatalf("cancel left files %v: %v", entries, err)
	}
	for _, content := range []string{"first", "next"} {
		w := request(dest, "active", "http://localhost", content, false)
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	var list struct{ Entries []remoteFileEntry }
	w := request("list?t=test&dir=home", "active", "", "", false)
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list.Entries) != 2 {
		t.Fatal(w.Body.String())
	}
	for _, entry := range list.Entries {
		w := request("download?t=test&path="+url.QueryEscape(entry.Path), "active", "", "", false)
		expected := "next"
		if filepath.Base(entry.Path) == "sample.txt" {
			expected = "first"
		}
		if w.Code != 200 || w.Body.String() != expected {
			t.Fatalf("%s: %d %s", entry.Path, w.Code, w.Body)
		}
	}
}

func TestTransferSessionsAreBoundToDevicesNotNames(t *testing.T) {
	remoteDeskMu.Lock()
	list, active, seq := remoteDeskList, remoteDeskActiveID, remoteDeskSeq
	remoteDeskList = nil
	remoteDeskMu.Unlock()
	defer func() {
		remoteDeskMu.Lock()
		remoteDeskList, remoteDeskActiveID, remoteDeskSeq = list, active, seq
		remoteDeskMu.Unlock()
	}()
	a := upsertRemoteDeskSession("aaaa1111", "100.64.0.1", "Windows", "http://a")
	b := upsertRemoteDeskSession("bbbb2222", "100.64.0.1", "Windows", "http://b")
	if a.ID == b.ID {
		t.Fatal("reused a different device's session")
	}
	again := upsertRemoteDeskSession("AAAA 1111", "100.64.0.2", "Windows", "http://a2")
	if again.ID != a.ID || again.IP != "100.64.0.2" {
		t.Fatalf("lost identity on reconnect: %+v", again)
	}
	_, _, current := getRemoteDeskSnapshot()
	if len(current) != 2 || current[1].EmbedURL != "http://b" {
		t.Fatal(current)
	}
}
