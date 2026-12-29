package handler

import (
	"bytes"
	"context"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"miaomiaowu/internal/backupstore"
	"miaomiaowu/internal/storage"
)

// 自动备份上传的是密文；从网盘取回后，口令错误不动现有数据，口令正确能恢复。
func TestEncryptedBackupUploadAndRestore(t *testing.T) {
	ctx := context.Background()
	const pass = "correct horse battery"
	t.Chdir(t.TempDir())
	if err := os.MkdirAll("subscribes", 0o755); err != nil {
		t.Fatal(err)
	}
	repo, err := storage.NewTrafficRepository(filepath.Join("data", "traffic.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repo.Close() })
	if err := repo.CreateUser(ctx, "before", "", "", "x", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}

	uploads := map[string][]byte{}
	dav := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			uploads[filepath.Base(r.URL.Path)], _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusCreated)
		}
	}))
	defer dav.Close()
	auto := NewAutoBackupHandler(repo, bytes.Repeat([]byte{1}, 32))
	cfg := backupstore.Config{Kind: "webdav", Encrypt: true, Passphrase: pass, WebDAV: backupstore.WebDAVConfig{URL: dav.URL}}
	if err := auto.RunOnce(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Passphrase = ""
	if err := auto.RunOnce(ctx, cfg); err == nil || len(uploads) != 1 {
		t.Fatalf("must not upload without a passphrase: err=%v uploads=%d", err, len(uploads))
	}
	var backup []byte
	for name, body := range uploads {
		if !strings.HasSuffix(name, ".zip.age") || !bytes.HasPrefix(body, []byte("age-encryption.org/v1")) {
			t.Fatalf("upload %s is not encrypted", name)
		}
		backup = body
	}

	if err := repo.CreateUser(ctx, "after", "", "", "x", storage.RoleUser, ""); err != nil {
		t.Fatal(err)
	}
	restore := func(pass string) int {
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		part, _ := form.CreateFormFile("backup", "b.zip.age")
		_, _ = part.Write(backup)
		_ = form.WriteField("passphrase", pass)
		form.Close()
		req := httptest.NewRequest(http.MethodPost, "/restore", &body)
		req.Header.Set("Content-Type", form.FormDataContentType())
		rec := httptest.NewRecorder()
		NewBackupRestoreHandler(repo).ServeHTTP(rec, req)
		return rec.Code
	}
	users := func() int {
		list, err := repo.ListUsers(ctx, 10)
		if err != nil {
			t.Fatal(err)
		}
		return len(list)
	}
	if code := restore("wrong passphrase!"); code != http.StatusBadRequest || users() != 2 {
		t.Fatalf("wrong passphrase: code=%d users=%d", code, users())
	}
	if code := restore(pass); code != http.StatusOK || users() != 1 {
		t.Fatalf("restore: code=%d users=%d", code, users())
	}
}

func TestBackupDownloadRequiresStrongPassphrase(t *testing.T) {
	t.Chdir(t.TempDir())
	_ = os.MkdirAll("subscribes", 0o755)
	repo, err := storage.NewTrafficRepository(filepath.Join("data", "traffic.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repo.Close() })
	for body, want := range map[string]int{
		`{"passphrase":""}`:                      http.StatusBadRequest,
		`{"passphrase":"short"}`:                 http.StatusBadRequest,
		`{"passphrase":"correct horse battery"}`: http.StatusOK,
	} {
		rec := httptest.NewRecorder()
		NewBackupDownloadHandler(repo).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/d", strings.NewReader(body)))
		if rec.Code != want || (want == http.StatusOK) != strings.HasPrefix(rec.Body.String(), "age-encryption.org/v1") {
			t.Errorf("%s: code=%d", body, rec.Code)
		}
	}
}
