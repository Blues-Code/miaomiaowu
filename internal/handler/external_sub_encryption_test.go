package handler

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

// 地址加密后，从接口添加、手动更新、更换地址、再更新，机场收到的都是原始地址。
func TestEncryptedSubscriptionStillUpdates(t *testing.T) {
	SetSSRFAllowList("127.0.0.1")
	t.Cleanup(func() { SetSSRFAllowList("") })
	var hits [2]atomic.Int32
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("token") {
		case "SECRET-OLD":
			hits[0].Add(1)
			fmt.Fprintf(w, "proxies:\n  - %s\n", proxyJSON("香港", "1.1.1.1", 443))
		case "SECRET-NEW":
			hits[1].Add(1)
			fmt.Fprintf(w, "proxies:\n  - %s\n", proxyJSON("香港", "2.2.2.2", 443))
		default:
			http.Error(w, "bad token", http.StatusForbidden)
		}
	}))
	t.Cleanup(feed.Close)

	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "t.db")
	repo, err := storage.NewTrafficRepository(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repo.Close() })
	if err := repo.CreateUser(ctx, "boss", "", "", "x", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	if err := repo.UpsertUserSettings(ctx, storage.UserSettings{Username: "boss", MatchRule: "node_name", SyncScope: "all"}); err != nil {
		t.Fatal(err)
	}
	subID, err := repo.CreateExternalSubscription(ctx, storage.ExternalSubscription{Username: "boss", Name: "机场", URL: feed.URL + "/sub?token=SECRET-OLD"})
	if err != nil {
		t.Fatal(err)
	}
	mustNode(t, repo, storage.Node{Username: "boss", RawURL: feed.URL + "/sub?token=SECRET-OLD", NodeName: "香港", Protocol: "ss", ClashConfig: proxyJSON("香港", "9.9.9.9", 443), ParsedConfig: proxyJSON("香港", "9.9.9.9", 443), Enabled: true, Tag: "机场"})

	call := func(h http.Handler, method, target, body string) {
		t.Helper()
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req.WithContext(auth.ContextWithUsername(req.Context(), "boss")))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s = %d %s", method, target, rec.Code, rec.Body)
		}
	}
	serverOf := func() string {
		t.Helper()
		nodes := listUserNodes(t, repo, "boss")
		if len(nodes) != 1 {
			t.Fatalf("nodes = %v", sortedNames(nodes))
		}
		server, _ := clashOf(t, nodes[0])["server"].(string)
		return server
	}
	sync := NewSyncSingleExternalSubscriptionHandler(repo, t.TempDir())
	syncURL := fmt.Sprintf("/sync?id=%d", subID)

	call(sync, http.MethodPost, syncURL, "")
	if got := serverOf(); got != "1.1.1.1" || hits[0].Load() == 0 {
		t.Fatalf("first sync: server=%s hits=%d", got, hits[0].Load())
	}
	subs := NewExternalSubscriptionsHandler(repo, t.TempDir())
	call(subs, http.MethodPut, fmt.Sprintf("/x?id=%d", subID), `{"name":"机场","url":"`+feed.URL+`/sub?token=SECRET-NEW","traffic_mode":"both"}`)
	call(sync, http.MethodPost, syncURL, "")
	if got := serverOf(); got != "2.2.2.2" || hits[1].Load() == 0 {
		t.Fatalf("sync after url change: server=%s hits=%d", got, hits[1].Load())
	}

	files, _ := filepath.Glob(dbPath + "*")
	for _, f := range files {
		if raw, _ := os.ReadFile(f); bytes.Contains(raw, []byte("SECRET-")) {
			t.Errorf("%s 含明文地址", filepath.Base(f))
		}
	}
}

// 恢复另一台服务器的备份：库和密钥一起换，不重启也能读出地址；旧库未落盘的写入不能混进来。
func TestBackupRestoreSwitchesKeyWithDatabase(t *testing.T) {
	ctx := context.Background()
	const url = "https://airport.example/sub?token=FROM-BACKUP"

	t.Chdir(t.TempDir())
	source, err := storage.NewTrafficRepository(filepath.Join("data", "traffic.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := source.CreateUser(ctx, "boss", "", "", "x", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := source.CreateExternalSubscription(ctx, storage.ExternalSubscription{Username: "boss", Name: "机场", URL: url}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll("subscribes", 0o755); err != nil {
		t.Fatal(err)
	}
	archive, err := BuildBackupArchive(ctx, source)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	backup, err := io.ReadAll(archive.File)
	if err != nil {
		t.Fatal(err)
	}
	source.Close()

	t.Chdir(t.TempDir())
	target, err := storage.NewTrafficRepository(filepath.Join("data", "traffic.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { target.Close() }()
	for i := range 50 {
		name := fmt.Sprintf("old%d", i)
		if err := target.CreateUser(ctx, name, "", "", "x", storage.RoleUser, ""); err != nil {
			t.Fatal(err)
		}
	}

	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	part, _ := form.CreateFormFile("backup", "b.zip")
	_, _ = part.Write(backup)
	form.Close()
	req := httptest.NewRequest(http.MethodPost, "/restore", &body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	rec := httptest.NewRecorder()
	NewBackupRestoreHandler(target).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("restore = %d %s", rec.Code, rec.Body)
	}

	check := func(repo *storage.TrafficRepository) {
		t.Helper()
		subs, err := repo.ListAllExternalSubscriptions(ctx)
		if err != nil || len(subs) != 1 || subs[0].URL != url {
			t.Fatalf("subs = %+v, %v", subs, err)
		}
		users, err := repo.ListUsers(ctx, 100)
		if err != nil || len(users) != 1 {
			t.Fatalf("users = %d, %v", len(users), err)
		}
	}
	check(target)
	target.Close()
	if target, err = storage.NewTrafficRepository(filepath.Join("data", "traffic.db")); err != nil {
		t.Fatal(err)
	}
	check(target)
}
