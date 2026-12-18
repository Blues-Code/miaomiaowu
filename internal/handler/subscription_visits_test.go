package handler

import (
	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSubscriptionVisits(t *testing.T) {
	f := newSubFetchFixture(t)
	r := subFetchReq("/api/clash/subscribe?filename=alice.yaml&token=" + f.token)
	r.RemoteAddr = "127.0.0.1:3222"
	r.Header.Set("X-Real-IP", "2001:db8::2")
	r.Header.Set("User-Agent", "Shadowrocket/2.0")
	w := httptest.NewRecorder()
	f.subEndpoint.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
	q := subFetchReq("/" + f.shortCode)
	q.Header.Set("X-Real-IP", "8.8.8.8")
	if !f.shortLink.TryServe(httptest.NewRecorder(), q) {
		t.Fatal("short")
	}
	f.subEndpoint.ServeHTTP(httptest.NewRecorder(), subFetchReq("/api/clash/subscribe?filename=alice.yaml&token=bad"))
	v, e := f.repo.SubscriptionVisits(t.Context())
	if e != nil || len(v) != 2 || v[0].FID != v[1].FID || v[0].Client != "clash" || v[0].IP != "192.0.2.1" || v[1].IP != "2001:db8::2" || v[1].Client != "shadowrocket" || v[1].Visited <= 0 || v[1].Username != "alice" {
		t.Fatal(v, e)
	}
	w = httptest.NewRecorder()
	auth.RequireAdmin(auth.NewTokenStore(0), auth.NewRepositoryAdapter(f.repo), SubscriptionVisits(f.repo)).ServeHTTP(w, q)
	if w.Code == 200 {
		t.Fatal("public")
	}
	w = httptest.NewRecorder()
	SubscriptionVisits(f.repo).ServeHTTP(w, q)
	if w.Code != 200 || strings.Contains(w.Body.String(), f.token) || !strings.Contains(w.Body.String(), "shadowrocket") {
		t.Fatal("response")
	}
	other, e := f.repo.CreateSubscribeFile(t.Context(), storage.SubscribeFile{Name: "second", Type: storage.SubscribeTypeCreate, Filename: "second.yaml"})
	if e != nil {
		t.Fatal(e)
	}
	for i := range 31 {
		if e := f.repo.AddSubscriptionVisit(t.Context(), storage.SubscriptionVisit{FID: other.ID, Visited: int64(i)}); e != nil {
			t.Fatal(e)
		}
	}
	v, e = f.repo.SubscriptionVisits(t.Context())
	if e != nil || len(v) != 32 || v[29].Visited != 1 || v[30].FID == other.ID {
		t.Fatal(len(v), e)
	}
}
