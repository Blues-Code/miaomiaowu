package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"miaomiaowu/internal/storage"
)

func TestProviderGroupsCRUD(t *testing.T) {
	repo, err := storage.NewTrafficRepository(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("new repo: %v", err)
	}
	defer repo.Close()

	colH := NewProviderGroupsHandler(repo)
	itemH := NewProviderGroupItemHandler(repo)

	// 1. Create
	body := bytes.NewBufferString(`{"id":"grp-main","name":"主力双线","providers":["WgetCloud","JMS"]}`)
	req := httptest.NewRequest(http.MethodPost, "/api/admin/provider-groups", body)
	rec := httptest.NewRecorder()
	colH.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 2. List
	rec = httptest.NewRecorder()
	colH.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/admin/provider-groups", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list status=%d", rec.Code)
	}
	var listRes struct {
		Groups []storage.ProviderPresetGroup `json:"groups"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listRes); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listRes.Groups) != 1 || listRes.Groups[0].Name != "主力双线" || len(listRes.Groups[0].Providers) != 2 {
		t.Fatalf("unexpected groups: %+v", listRes.Groups)
	}

	// 3. Update
	rec = httptest.NewRecorder()
	itemH.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/admin/provider-groups/grp-main", bytes.NewBufferString(`{"name":"旗舰三线","providers":["WgetCloud","JMS","DMIT"]}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("update status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Delete
	rec = httptest.NewRecorder()
	itemH.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/admin/provider-groups/grp-main", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status=%d", rec.Code)
	}

	rec = httptest.NewRecorder()
	colH.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/admin/provider-groups", nil))
	_ = json.Unmarshal(rec.Body.Bytes(), &listRes)
	if len(listRes.Groups) != 0 {
		t.Fatalf("expected 0 groups after delete, got %d", len(listRes.Groups))
	}
}
