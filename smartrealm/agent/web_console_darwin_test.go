package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 测到 macOS open 收到的实际参数，不启动 Finder 或用户的浏览器。
func TestPanelWebConsole(t *testing.T) {
	useTempDataDir(t)
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "open"), []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$SR_OPEN_RESULT\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	useOrigins(t, "https://entry.example", "https://console.example/", "")
	cfg := AgentConfig{LocalOnly: true}
	official := cfg.detachOfficial()
	if cfg.Server != "" || builtInOrigins().webOrigin() != "" {
		t.Fatal("本地模式不能恢复后台连接地址")
	}
	for _, tt := range []struct{ name, server, local, path, want string }{
		{"local", cfg.Server, official.webOrigin(), "/", "https://console.example/"},
		{"deep-link", "", official.webOrigin(), "/checkup", "https://console.example/checkup"},
		{"entry-only", "", officialOrigins{cnEntry: "https://entry.example/"}.webOrigin(), "/mesh", "https://entry.example/mesh"},
		{"own-server", "https://own.example:8443/", "", "/subscription", "https://own.example:8443/subscription"},
		{"unconfigured", "", "", "/", ""},
		{"local-path", "/Applications", "", "/", ""},
		{"file-url", "file:///Volumes", "", "/", ""},
		{"no-host", "https://", "", "/", ""},
		{"bad-path", "https://own.example", "", "//other.example", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			result := filepath.Join(t.TempDir(), "opened")
			t.Setenv("SR_OPEN_RESULT", result)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			login := tt.name == "local"
			panel, stop := startLocalPanelServer(ctx, cancel, tt.server, trayCallbacks{LocalWebOrigin: tt.local, DefaultLoginAvailable: login})
			defer stop()
			u, err := url.Parse(panel)
			if err != nil {
				t.Fatal(err)
			}
			u.Path = "/api/state"
			stateResp, err := http.Get(u.String())
			if err != nil {
				t.Fatal(err)
			}
			var st trayState
			err = json.NewDecoder(stateResp.Body).Decode(&st)
			stateResp.Body.Close()
			if err != nil || st.DefaultLoginAvailable != login || st.WebConsoleAvailable != (tt.want != "" || tt.name == "bad-path") {
				t.Fatalf("unexpected entry points: login=%v web=%v err=%v", st.DefaultLoginAvailable, st.WebConsoleAvailable, err)
			}
			u.Path = "/api/action"
			payload, _ := json.Marshal(map[string]string{"action": "open", "path": tt.path})
			resp, err := http.Post(u.String(), "application/json", strings.NewReader(string(payload)))
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			var reply struct {
				OK    bool
				Error string
			}
			if err := json.NewDecoder(resp.Body).Decode(&reply); err != nil {
				t.Fatal(err)
			}
			if tt.want == "" {
				if resp.StatusCode != 400 || reply.OK || reply.Error == "" {
					t.Fatalf("invalid target accepted: %+v", reply)
				}
				if _, err := os.Stat(result); !os.IsNotExist(err) {
					t.Fatal("unexpected open")
				}
				return
			}
			if resp.StatusCode != 200 || !reply.OK {
				t.Fatal(reply.Error)
			}
			deadline := time.Now().Add(2 * time.Second)
			for {
				got, _ := os.ReadFile(result)
				if len(got) > 0 || time.Now().After(deadline) {
					if string(got) != tt.want+"\n" {
						t.Fatalf("open got %q, want %s", got, tt.want)
					}
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}
