package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

func TestMeshUserHandler_PermissionIsolation(t *testing.T) {
	// Mock Headscale server with 2 users (wei, lei) and 2 nodes (node 1 owned by wei, node 2 owned by lei)
	var lastPreAuthUser string
	var deletedNodeID string
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/user":
			_, _ = w.Write([]byte(`{"users":[{"id":"1","name":"wei"},{"id":"2","name":"lei"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node":
			// Deliberately return BOTH nodes even when ?user= is passed to verify Go-side double filtering!
			_, _ = w.Write([]byte(`{"nodes":[{"id":"1","givenName":"wei-mac","user":{"id":"1","name":"wei"}},{"id":"2","givenName":"lei-mac","user":{"id":"2","name":"lei"}}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node/1":
			_, _ = w.Write([]byte(`{"node":{"id":"1","givenName":"wei-mac","user":{"id":"1","name":"wei"}}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node/2":
			_, _ = w.Write([]byte(`{"node":{"id":"2","givenName":"lei-mac","user":{"id":"2","name":"lei"}}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/routes":
			_, _ = w.Write([]byte(`{"routes":[{"id":"r1","prefix":"10.0.0.0/24","enabled":true,"node":{"id":"1"}},{"id":"r2","prefix":"192.168.1.0/24","enabled":true,"node":{"id":"2"}}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/preauthkey":
			u := r.URL.Query().Get("user")
			_, _ = w.Write([]byte(`{"preAuthKeys":[{"id":"pk1","user":"` + u + `","key":"secret-key","reusable":true}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/preauthkey":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			lastPreAuthUser, _ = body["user"].(string)
			_, _ = w.Write([]byte(`{"preAuthKey":{"key":"generated-key","expiration":"2027-01-01T00:00:00Z","reusable":true}}`))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/v1/node/"):
			deletedNodeID = strings.TrimPrefix(r.URL.Path, "/api/v1/node/")
			_, _ = w.Write([]byte(`{}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer hs.Close()

	t.Setenv("SMARTREALM_MESH_URL", hs.URL)
	t.Setenv("SMARTREALM_MESH_API_KEY", "test-key")

	h := NewMeshUserHandler(newMeshRepo(t, "wei", "lei"))
	withUser := func(req *http.Request, user string) *http.Request {
		return req.WithContext(auth.ContextWithUsername(context.Background(), user))
	}

	// 1. Unauthenticated -> 401
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/mesh/overview", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth, got %d", rec.Code)
	}

	// 2. lei overview -> only sees lei's node & lei's route, no policy/api_keys
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, withUser(httptest.NewRequest(http.MethodGet, "/api/mesh/overview", nil), "lei"))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 overview, got %d: %s", rec.Code, rec.Body.String())
	}
	var ov struct {
		SelfUser string `json:"self_user"`
		Nodes    []struct {
			ID string `json:"id"`
		} `json:"nodes"`
		Routes []struct {
			ID string `json:"id"`
		} `json:"routes"`
		Policy  string `json:"policy"`
		APIKeys []any  `json:"api_keys"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ov); err != nil {
		t.Fatalf("unmarshal overview: %v", err)
	}
	if ov.SelfUser != "lei" || len(ov.Nodes) != 1 || ov.Nodes[0].ID != "2" || len(ov.Routes) != 1 || ov.Routes[0].ID != "r2" || ov.Policy != "" || len(ov.APIKeys) != 0 {
		t.Fatalf("unexpected scoped overview: %+v", ov)
	}

	// 3. lei tries to create preauth for wei -> must force user=lei
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/mesh/preauth", strings.NewReader(`{"user":"wei","reusable":true,"expiration_days":30}`))
	h.ServeHTTP(rec, withUser(req, "lei"))
	if rec.Code != http.StatusOK || lastPreAuthUser != "lei" {
		t.Fatalf("expected forced user=lei, got code=%d user=%q", rec.Code, lastPreAuthUser)
	}

	// 4. lei tries to delete wei's node (id=1) -> 403 Forbidden
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, withUser(httptest.NewRequest(http.MethodDelete, "/api/mesh/nodes/1", nil), "lei"))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 deleting other user's node, got %d", rec.Code)
	}

	// 5. lei deletes own node (id=2) -> 200 OK
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, withUser(httptest.NewRequest(http.MethodDelete, "/api/mesh/nodes/2", nil), "lei"))
	if rec.Code != http.StatusOK || deletedNodeID != "2" {
		t.Fatalf("expected 200 deleting own node, got code=%d deleted=%q", rec.Code, deletedNodeID)
	}

	// 6. lei tries admin-only operations (policy, users, apikeys, tags, move user) -> 403
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPut, "/api/mesh/policy"},
		{http.MethodPost, "/api/mesh/users"},
		{http.MethodPost, "/api/mesh/apikeys"},
		{http.MethodPost, "/api/mesh/nodes/2/tags"},
		{http.MethodPost, "/api/mesh/nodes/2/user"},
	} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, withUser(httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{}`)), "lei"))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for %s %s, got %d", tc.method, tc.path, rec.Code)
		}
	}
}

func newMeshRepo(t *testing.T, users ...string) *storage.TrafficRepository {
	t.Helper()
	repo, err := storage.NewTrafficRepository(filepath.Join(t.TempDir(), "mesh.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = repo.Close() })
	for _, u := range users {
		if err := repo.CreateUser(context.Background(), u, "", "", "hash", storage.RoleUser, ""); err != nil {
			t.Fatal(err)
		}
	}
	return repo
}
