package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"golang.org/x/crypto/bcrypt"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

func TestNodeRawURLIsMaskedButKeptIntact(t *testing.T) {
	repo := newProxyCompleteTestRepo(t)
	ctx := context.Background()
	const secretURL = "https://airport.example/sub?token=super-secret"
	node, err := repo.CreateNode(ctx, storage.Node{Username: "admin", NodeName: "HK", Protocol: "ss", RawURL: secretURL, Enabled: true, ParsedConfig: "{}",
		ClashConfig: `{"name":"HK","type":"ss","server":"1.2.3.4","port":443,"cipher":"aes-128-gcm","password":"a"}`})
	if err != nil {
		t.Fatal(err)
	}
	h := NewNodesHandler(repo, t.TempDir())
	do := func(method, path string, body any) *httptest.ResponseRecorder {
		t.Helper()
		raw, _ := json.Marshal(body)
		r := httptest.NewRequest(method, path, strings.NewReader(string(raw)))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r.WithContext(auth.ContextWithUsername(r.Context(), "admin")))
		if w.Code >= 300 {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "super-secret") {
			t.Fatalf("%s %s 泄露了订阅地址: %s", method, path, w.Body.String())
		}
		return w
	}
	var list struct {
		Nodes []struct {
			RawURL string `json:"raw_url"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(do(http.MethodGet, "/api/admin/nodes", nil).Body.Bytes(), &list); err != nil || len(list.Nodes) != 1 {
		t.Fatalf("节点列表: %v %+v", err, list)
	}
	masked := list.Nodes[0].RawURL
	if !strings.HasPrefix(masked, "https://airport.example/") {
		t.Fatalf("脱敏后应仍能看出机场: %s", masked)
	}

	payload := func(name string) map[string]any {
		return map[string]any{"raw_url": masked, "node_name": name, "protocol": "ss", "parsed_config": "{}", "enabled": true, "tag": "t",
			"clash_config": strings.Replace(node.ClashConfig, `"HK"`, `"`+name+`"`, 1)}
	}
	do(http.MethodPut, fmt.Sprintf("/api/admin/nodes/%d", node.ID), payload("HK-改名"))
	do(http.MethodPost, "/api/admin/nodes", payload("HK-副本"))
	do(http.MethodPost, "/api/admin/nodes/batch", map[string]any{"nodes": []any{payload("HK-批量副本")}})

	nodes, err := repo.ListNodes(ctx, "admin")
	if err != nil || len(nodes) != 3 {
		t.Fatalf("应有 3 个节点: %d %v", len(nodes), err)
	}
	for _, n := range nodes {
		if n.RawURL != secretURL {
			t.Errorf("%s 的来源地址 = %q", n.NodeName, n.RawURL)
		}
	}
}

func TestMaskNodeRawURLHidesShareLinks(t *testing.T) {
	for _, raw := range []string{"vmess://c3VwZXItc2VjcmV0", "trojan://super-secret@host:443#n", "https://h.example/super-secret"} {
		if got := maskNodeRawURL(storage.Node{ID: 7, RawURL: raw}); strings.Contains(got, "c3VwZXI") || strings.Contains(got, "super-secret") || !strings.HasSuffix(got, "#node-7") {
			t.Errorf("maskNodeRawURL(%s) = %s", raw, got)
		}
	}
}

func TestRedactURLError(t *testing.T) {
	cause := errors.New("connection refused")
	err := redactURLError(fmt.Errorf("fetch: %w", &url.Error{Op: "Get", URL: "https://airport.example/sub?token=super-secret", Err: cause}))
	if strings.Contains(err.Error(), "super-secret") || !strings.Contains(err.Error(), "airport.example") || !errors.Is(err, cause) {
		t.Fatalf("redactURLError = %v", err)
	}
	if redactURLError(cause) != cause {
		t.Fatal("其他错误应原样返回")
	}
}

// 修改密保与查看明文接受同样的口令,尝试次数必须合并计算,并发也不能绕过。
func TestVaultPasswordAttemptsAreLimited(t *testing.T) {
	repo := newProxyCompleteTestRepo(t)
	ctx := context.Background()
	hash, err := bcrypt.GenerateFromPassword([]byte("Login#12345"), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.UpdateUserPassword(ctx, "admin", string(hash)); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.CreateExternalSubscription(ctx, storage.ExternalSubscription{Username: "admin", Name: "a", URL: "https://airport.example/x"}); err != nil {
		t.Fatal(err)
	}
	tracker := NewVaultAttemptTracker()
	password, reveal := NewExternalSubVaultPasswordHandler(repo, tracker), NewExternalSubRevealHandler(repo, tracker)
	post := func(h http.Handler, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r.WithContext(auth.ContextWithUsername(r.Context(), "admin")))
		return w
	}
	if w := post(password, `{"login_password":"Login#12345","new_vault_password":"Vault#12345"}`); w.Code >= 300 {
		t.Fatalf("设置密保: %d %s", w.Code, w.Body.String())
	}

	codes := make(chan int, vaultMaxFailedAttempts*3)
	for i := 0; i < cap(codes); i++ {
		go func() {
			codes <- post(password, `{"login_password":"bad","current_vault_password":"bad","new_vault_password":"Hacked#123"}`).Code
		}()
	}
	checked := 0
	for i := 0; i < cap(codes); i++ {
		if code := <-codes; code != http.StatusTooManyRequests {
			checked++
		}
	}
	if checked != vaultMaxFailedAttempts {
		t.Fatalf("并发猜测实际校验了 %d 次, 上限 %d", checked, vaultMaxFailedAttempts)
	}
	w := post(reveal, `{"id":1,"vault_password":"Vault#12345"}`)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("查看明文应共用同一计数: %d %s", w.Code, w.Body.String())
	}
}
