package storage

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	testAirportURL = "https://airport.example/sub?token=PLAINTEXT-MARKER-1"
	testManualURL  = "vless://PLAINTEXT-MARKER-2@node.example:443#n"
)

func openURLRepo(t *testing.T, path string) *TrafficRepository {
	t.Helper()
	repo, err := NewTrafficRepository(path)
	if err != nil {
		t.Fatalf("open repo: %v", err)
	}
	t.Cleanup(func() { repo.Close() })
	return repo
}

func execSQL(t *testing.T, path string, stmts ...string) {
	t.Helper()
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, s := range stmts {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

func seedURLs(t *testing.T, repo *TrafficRepository) (subID int64, nodeID int64) {
	t.Helper()
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "boss", "", "", "x", RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	subID, err := repo.CreateExternalSubscription(ctx, ExternalSubscription{Username: "boss", Name: "Air", URL: testAirportURL})
	if err != nil {
		t.Fatal(err)
	}
	nodes, err := repo.BatchCreateNodes(ctx, []Node{{Username: "boss", RawURL: testAirportURL, NodeName: "a", Protocol: "ss", ClashConfig: "{}", ParsedConfig: "{}", Tag: "Air"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.CreateNode(ctx, Node{Username: "boss", RawURL: testManualURL, NodeName: "b", Protocol: "vless", ClashConfig: "{}", ParsedConfig: "{}"}); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.CreateSubscribeFile(ctx, SubscribeFile{Name: "f", URL: testAirportURL, Type: "import", Filename: "f.yaml"}); err != nil {
		t.Fatal(err)
	}
	return subID, nodes[0].ID
}

func assertNoPlaintextOnDisk(t *testing.T, path string) {
	t.Helper()
	files, _ := filepath.Glob(path + "*")
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(raw, []byte("PLAINTEXT-MARKER")) {
			t.Errorf("%s 仍含明文地址", filepath.Base(f))
		}
	}
}

func assertURLsReadable(t *testing.T, repo *TrafficRepository) {
	t.Helper()
	ctx := context.Background()
	sub, err := repo.GetExternalSubscriptionByURL(ctx, "boss", testAirportURL)
	if err != nil || sub.URL != testAirportURL {
		t.Fatalf("by url = %q, %v", sub.URL, err)
	}
	all, err := repo.ListAllExternalSubscriptions(ctx)
	if err != nil || len(all) != 1 || all[0].URL != testAirportURL {
		t.Fatalf("list = %+v, %v", all, err)
	}
	nodes, err := repo.ListNodes(ctx, "boss")
	if err != nil || len(nodes) != 2 {
		t.Fatalf("nodes = %+v, %v", nodes, err)
	}
	got := map[string]string{}
	for _, n := range nodes {
		got[n.NodeName] = n.RawURL
	}
	if got["a"] != testAirportURL || got["b"] != testManualURL {
		t.Fatalf("node urls = %v", got)
	}
	files, err := repo.ListSubscribeFiles(ctx)
	if err != nil || len(files) != 1 || files[0].URL != testAirportURL {
		t.Fatalf("files = %+v, %v", files, err)
	}
	// 采集端 sampler.py 的联表
	var joined int
	if err := repo.db.QueryRow(`select count(*) from nodes n join external_subscriptions e on n.raw_url=e.url and n.username=e.username`).Scan(&joined); err != nil || joined != 1 {
		t.Fatalf("join = %d, %v", joined, err)
	}
}

func TestStoredURLsAreEncrypted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db")
	repo := openURLRepo(t, path)
	subID, nodeID := seedURLs(t, repo)
	assertURLsReadable(t, repo)
	assertNoPlaintextOnDisk(t, path)

	info, err := os.Stat(filepath.Join(filepath.Dir(path), urlKeyFileName))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", info, err)
	}

	ctx := context.Background()
	if _, err := repo.CreateExternalSubscription(ctx, ExternalSubscription{Username: "boss", Name: "Again", URL: testAirportURL}); !errors.Is(err, ErrExternalSubscriptionExists) {
		t.Fatalf("duplicate url: %v", err)
	}

	// 换地址：订阅与节点一起改挂
	const next = "https://airport.example/sub?token=PLAINTEXT-MARKER-3"
	sub, _ := repo.GetExternalSubscription(ctx, subID, "boss")
	sub.URL = next
	if err := repo.UpdateExternalSubscription(ctx, sub); err != nil {
		t.Fatal(err)
	}
	if n, err := repo.RebindNodesRawURL(ctx, "boss", testAirportURL, next); err != nil || n != 1 {
		t.Fatalf("rebind = %d, %v", n, err)
	}
	node, err := repo.GetNodeByID(ctx, nodeID)
	if err != nil || node.RawURL != next {
		t.Fatalf("node = %q, %v", node.RawURL, err)
	}
	node.NodeName = "renamed"
	if node, err = repo.UpdateNode(ctx, node); err != nil || node.RawURL != next {
		t.Fatalf("update node = %q, %v", node.RawURL, err)
	}
	assertNoPlaintextOnDisk(t, path)

	// 删掉最后一个节点，对应订阅一并清理
	if err := repo.DeleteNode(ctx, nodeID, "boss"); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetExternalSubscription(ctx, subID, "boss"); !errors.Is(err, ErrExternalSubscriptionNotFound) {
		t.Fatalf("subscription should be gone: %v", err)
	}
}

// 旧版本留下的明文库升级后全部加密，文件里不再有残留；decrypt 可还原，再次启动又会加密。
func TestStoredURLsMigrateAndRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db")
	repo := openURLRepo(t, path)
	seedURLs(t, repo)
	repo.Close()

	if n, err := DecryptStoredURLs(path); err != nil || n != 4 {
		t.Fatalf("decrypt = %d, %v", n, err)
	}
	raw, _ := os.ReadFile(path)
	if !bytes.Contains(raw, []byte("PLAINTEXT-MARKER-1")) || !bytes.Contains(raw, []byte("PLAINTEXT-MARKER-2")) {
		t.Fatal("decrypt 后库内应为明文")
	}
	// 升级前的库没有密钥文件
	if err := os.Remove(urlKeyPath(path)); err != nil {
		t.Fatal(err)
	}

	repo = openURLRepo(t, path)
	assertURLsReadable(t, repo)
	assertNoPlaintextOnDisk(t, path)
	var pending int
	if err := repo.db.QueryRow(`SELECT COUNT(*) FROM system_settings WHERE key = ?`, urlScrubSetting).Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("scrub pending = %d, %v", pending, err)
	}
}

// 用旧版本跑过一阵后同一地址既有密文又有明文，升级不能因唯一约束起不来，也不能丢掉任何一条。
func TestStoredURLsMigrateKeepsDuplicates(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db")
	repo := openURLRepo(t, path)
	seedURLs(t, repo)
	repo.Close()
	execSQL(t, path, `INSERT INTO external_subscriptions (username, name, url) VALUES ('boss', 'Air2', '`+testAirportURL+`')`)

	repo = openURLRepo(t, path)
	subs, err := repo.ListExternalSubscriptions(context.Background(), "boss")
	if err != nil || len(subs) != 2 {
		t.Fatalf("subs = %+v, %v", subs, err)
	}
	for _, s := range subs {
		if base, _, _ := strings.Cut(s.URL, "#"); base != testAirportURL {
			t.Fatalf("url = %q", s.URL)
		}
	}
}

func TestStoredURLsRefuseWrongOrMissingKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db")
	repo := openURLRepo(t, path)
	seedURLs(t, repo)
	repo.Close()
	keyPath := urlKeyPath(path)
	key, _ := os.ReadFile(keyPath)

	os.Remove(keyPath)
	if _, err := NewTrafficRepository(path); err == nil || !strings.Contains(err.Error(), keyPath) {
		t.Fatalf("missing key: %v", err)
	}
	if _, err := os.Stat(keyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("密钥缺失时不能自动生成新的")
	}
	if _, err := createURLKey(keyPath); err != nil {
		t.Fatal(err)
	}
	if _, err := NewTrafficRepository(path); err == nil || !strings.Contains(err.Error(), "密钥不匹配") {
		t.Fatalf("wrong key: %v", err)
	}
	if _, err := DecryptStoredURLs(path); err == nil {
		t.Fatal("decrypt with wrong key should fail")
	}

	// 放回正确的密钥，数据完好
	os.WriteFile(keyPath, key, 0o600)
	repo = openURLRepo(t, path)
	assertURLsReadable(t, repo)
	repo.Close()

	// 密钥确实丢失：换成占位地址后可以启动，重填地址后节点仍归这个订阅
	os.Remove(keyPath)
	if n, err := ForgetStoredURLs(path); err != nil || n != 4 {
		t.Fatalf("forget = %d, %v", n, err)
	}
	repo = openURLRepo(t, path)
	ctx := context.Background()
	subs, err := repo.ListExternalSubscriptions(ctx, "boss")
	if err != nil || len(subs) != 1 || !strings.HasPrefix(subs[0].URL, "https://address-lost.invalid/") {
		t.Fatalf("subs = %+v, %v", subs, err)
	}
	if n, err := repo.RebindNodesRawURL(ctx, "boss", subs[0].URL, testAirportURL); err != nil || n != 1 {
		t.Fatalf("rebind = %d, %v", n, err)
	}
}

func TestURLKeyFileEnv(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "elsewhere", "k")
	t.Setenv(URLKeyFileEnv, keyPath)
	path := filepath.Join(t.TempDir(), "t.db")
	openURLRepo(t, path)
	if _, err := os.Stat(keyPath); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(path), urlKeyFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("数据目录里不应再有密钥")
	}
}
