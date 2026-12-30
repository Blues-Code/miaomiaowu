package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestEmbeddedReleaseNotesContainCurrentVersion(t *testing.T) {
	list := getEmbeddedReleaseNotes()
	if len(list) == 0 {
		t.Fatal("expected embedded releases.json to contain at least one release")
	}
	wantVer := "v" + agentVersion
	found := false
	for _, r := range list {
		if r.Version == wantVer {
			found = true
			if r.Title == "" || len(r.Items) == 0 {
				t.Fatalf("release %s must have non-empty title and items", wantVer)
			}
		}
	}
	if !found {
		t.Fatalf("current agentVersion %s is missing from embedded releases.json", wantVer)
	}
}

func TestMergeReleaseNotesPrefersRemoteAndSortsDesc(t *testing.T) {
	local := []releaseNoteEntry{
		{Version: "v2.3.0", Date: "2026-12-27", Title: "local-230"},
		{Version: "v2.2.8", Date: "2026-12-27", Title: "local-228"},
	}
	remote := []releaseNoteEntry{
		{Version: "v2.4.0", Date: "2026-12-28", Title: "remote-240"},
		{Version: "v2.3.0", Date: "2026-12-27", Title: "remote-230-updated"},
	}
	merged := mergeReleaseNotes(remote, local)
	if len(merged) != 3 {
		t.Fatalf("expected 3 merged entries, got %d", len(merged))
	}
	if merged[0].Version != "v2.4.0" || merged[1].Version != "v2.3.0" || merged[2].Version != "v2.2.8" {
		t.Fatalf("unexpected sort order: %+v", merged)
	}
	if merged[1].Title != "remote-230-updated" {
		t.Fatalf("expected remote entry to override local, got %q", merged[1].Title)
	}
}

func TestFetchSignedReleaseNotesVerifiesEd25519(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	pubHex := hex.EncodeToString(pub)

	notesJSON := []byte(`{"schema":1,"releases":[{"version":"v9.9.9","date":"2026-12-31","title":"测试版","items":[{"type":"feat","text":"签名测试"}]}]}`)
	h := sha256.Sum256(notesJSON)
	sums := []byte(fmt.Sprintf("%x  release-notes.json\n", h))
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sums))

	tamper := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agent/SHA256SUMS.txt":
			_, _ = w.Write(sums)
		case "/agent/SHA256SUMS.txt.sig":
			_, _ = w.Write([]byte(sig))
		case "/agent/release-notes.json":
			if tamper {
				_, _ = w.Write([]byte(`{"schema":1,"releases":[{"version":"v9.9.9","date":"2026-12-31","title":"恶意篡改","items":[]}]}`))
				return
			}
			_, _ = w.Write(notesJSON)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	list, _, err := fetchSignedReleaseNotesFromOrigins(context.Background(), []string{srv.URL}, pubHex)
	if err != nil {
		t.Fatalf("expected valid signed notes, got err: %v", err)
	}
	if len(list) != 1 || list[0].Version != "v9.9.9" || list[0].Title != "测试版" {
		t.Fatalf("unexpected parsed notes: %+v", list)
	}

	tamper = true
	if _, _, err := fetchSignedReleaseNotesFromOrigins(context.Background(), []string{srv.URL}, pubHex); err == nil {
		t.Fatal("expected tampered release-notes.json to fail Ed25519/SHA256 verification")
	}
}

// 发布过程中各镜像可能不同步：清单签名有效但版本不对的来源要跳过，直接从下一个来源下载。
func TestUpgradeSkipsOriginWithAnotherVersion(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	oldKey := releaseVerifyPubKeyHex
	releaseVerifyPubKeyHex = hex.EncodeToString(pub)
	defer func() { releaseVerifyPubKeyHex = oldKey }()

	const asset = "smartrealm-agent-test"
	origin := func(version string, hits *int) *httptest.Server {
		notes := []byte(fmt.Sprintf(`{"schema":1,"releases":[{"version":%q,"title":"t","items":[]}]}`, version))
		bin := []byte("binary " + version)
		sums := []byte(fmt.Sprintf("%x  %s\n%x  release-notes.json\n", sha256.Sum256(bin), asset, sha256.Sum256(notes)))
		files := map[string][]byte{
			"/agent/SHA256SUMS.txt":     sums,
			"/agent/SHA256SUMS.txt.sig": []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sums))),
			"/agent/release-notes.json": notes,
			"/agent/" + asset:           bin,
		}
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/agent/"+asset {
				*hits++
			}
			_, _ = w.Write(files[r.URL.Path])
		}))
	}
	var staleHits, freshHits int
	stale, fresh := origin("v9.9.8", &staleHits), origin("v9.9.9", &freshHits)
	defer stale.Close()
	defer fresh.Close()

	got, err := downloadVerifiedReleaseAsset(context.Background(), []string{stale.URL, fresh.URL}, "v9.9.9", asset)
	if err != nil || string(got.Data) != "binary v9.9.9" {
		t.Fatalf("应改从第二个来源下载，得到 %q，err=%v", got.Data, err)
	}
	if staleHits != 0 || freshHits != 1 {
		t.Fatalf("旧来源的安装包不该下载：旧 %d 次，新 %d 次", staleHits, freshHits)
	}
	if _, err := downloadVerifiedReleaseAsset(context.Background(), []string{stale.URL}, "v9.9.9", asset); err == nil {
		t.Fatal("只有旧版本来源时应报错")
	}
}
