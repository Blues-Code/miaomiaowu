package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestCompareGeoRelease(t *testing.T) {
	m := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{})
	dataFixture(t, m, false)
	site, ip := strings.Repeat("a", 64), strings.Repeat("b", 64)
	for i, a := range m.dataAssets() {
		if err := writeCoreRecord(a.installRecord(), coreRecord{Gz: "compressed", Raw: []string{site, ip}[i]}); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, site, ip string
		want           geoComparison
	}{
		{"相同", site, ip, geoComparison{"same", "same"}},
		{"只有 GeoIP 变化", site, site, geoComparison{"same", "different"}},
		{"只有 GeoSite 变化", ip, ip, geoComparison{"different", "same"}},
		{"缺少有效摘要", "123", "", geoComparison{"unknown", "unknown"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.URL.RequestURI() != "/latest" {
					t.Errorf("意外请求 %s %s", r.Method, r.URL)
				}
				fmt.Fprintf(w, `{"assets":[{"name":"country.mmdb","digest":"sha256:%s"},{"name":"geosite.dat","digest":"sha256:%s"}]}`, tc.ip, tc.site)
			}))
			defer srv.Close()
			got, err := m.compareGeoRelease(context.Background(), srv.Client(), srv.URL+"/latest")
			if err != nil || got != tc.want || m.dataStatus().Ready {
				t.Fatalf("got %+v err=%v, want %+v, 不应触发更新", got, err, tc.want)
			}
		})
	}
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	if _, err := m.compareGeoRelease(context.Background(), srv.Client(), srv.URL); err == nil {
		t.Fatal("上游不可达时不能报告已是最新")
	}
}
