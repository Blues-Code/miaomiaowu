package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 生成的配置里 geox-url 一律指向本机，订阅自带的 geo 设置被替换，重写多少次都只有一份。
func TestManagedConfigPointsGeoDataAtLocalClient(t *testing.T) {
	raw := strings.Replace(meshInfraSample, "mode: rule\n",
		"mode: rule\ngeo-auto-update: true\ngeo-update-interval: 24\ngeox-url:\n  geosite: \"https://example.com/geosite.dat\"\n  mmdb: \"https://example.com/country.mmdb\"\n", 1)
	build := func(in string) string {
		return buildManagedMihomoYAMLFull(in, managedControllerAddr, "sec", managedMixedPort, false, false, true, RoutingSplitConfig{Mode: "smart"}, false)
	}
	out := build(build(raw))
	want := geoDataPathPrefix + geoDataToken("sec") + "/GeoSite.dat"
	if strings.Count(out, want) != 1 || strings.Count(out, "geox-url:") != 1 || strings.Count(out, "geo-auto-update: false") != 1 {
		t.Fatalf("geox-url should appear once and point at the local client:\n%s", out)
	}
	if strings.Contains(out, "example.com") || strings.Contains(out, "geo-update-interval") || strings.Contains(out, "geo-auto-update: true") {
		t.Fatalf("upstream geo settings must be dropped:\n%s", out)
	}
	// 内核经自己的规则下载数据，本机地址必须在任何代理规则之前直连。
	rules := rulesOf(t, out)
	loop := indexOfRule(rules, "IP-CIDR,127.0.0.1/32,DIRECT,no-resolve")
	if loop < 0 || loop > indexOfRule(rules, "DOMAIN-SUFFIX,openai.com,"+exitGuardGroupName) || strings.Count(out, "IP-CIDR,127.0.0.1/32,DIRECT") != 1 {
		t.Fatalf("loopback direct rule missing or misplaced:\n%s", strings.Join(rules, "\n"))
	}
	if geoxURLSection("") != "" {
		t.Fatal("without a controller secret no geox-url is written")
	}
}

// dataFixture 装好一份数据文件，并可选准备一份新的（附签名校验通过后写下的记录）。
func dataFixture(t *testing.T, cm *CoreManager, prepare bool) (installed, fresh []byte) {
	t.Helper()
	if err := os.MkdirAll(cm.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	installed, fresh = []byte("old-geosite"), []byte("new-geosite")
	for _, a := range cm.coreAssets() {
		if err := os.WriteFile(a.path, append([]byte(filepath.Base(a.path)+":"), installed...), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if prepare {
		for _, a := range cm.dataAssets() {
			body := append([]byte(filepath.Base(a.path)+":"), fresh...)
			if err := os.WriteFile(a.newPath(), body, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := writeCoreRecord(a.newRecord(), coreRecord{Gz: "abcdef0123456789", Raw: sha256Hex(body), At: 1}); err != nil {
				t.Fatal(err)
			}
		}
	}
	return installed, fresh
}

func TestServeGeoDataOnlyWithTokenAndVerifiedFiles(t *testing.T) {
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{ManagedSecret: "sec"})
	_, fresh := dataFixture(t, cm, true)
	get := func(path string) (int, string) {
		rec := httptest.NewRecorder()
		cm.serveGeoData(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec.Code, rec.Body.String()
	}
	tok := geoDataToken("sec")
	if code, body := get(geoDataPathPrefix + tok + "/GeoSite.dat"); code != 200 || !strings.HasSuffix(body, string(fresh)) {
		t.Fatalf("prepared data should be served: %d %q", code, body)
	}
	for _, p := range []string{geoDataPathPrefix + "wrong/GeoSite.dat", geoDataPathPrefix + tok + "/config.yaml", geoDataPathPrefix + tok + "/../config.json", geoDataPathPrefix + tok + "/GeoIP.dat"} {
		if code, _ := get(p); code != http.StatusNotFound {
			t.Fatalf("%s should be refused, got %d", p, code)
		}
	}
	// 新文件被改动后校验不通过，就退回正在用的那份。
	a := cm.dataAssets()[0]
	if err := os.WriteFile(a.newPath(), []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if code, body := get(geoDataPathPrefix + tok + "/GeoSite.dat"); code != 200 || strings.Contains(body, "tampered") {
		t.Fatalf("unverified file must not be served: %d %q", code, body)
	}
}

// 内核没在运行：直接换文件、记账，内核文件不动。
func TestApplyDataUpdateWhileStopped(t *testing.T) {
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{ManagedSecret: "sec"})
	_, fresh := dataFixture(t, cm, true)
	engineBefore := fileSHA256(cm.enginePath())
	start := time.Now().Unix()
	res, err := cm.ApplyDataUpdate(context.Background())
	if err != nil || !strings.Contains(res, "下次启动") {
		t.Fatalf("res=%q err=%v", res, err)
	}
	for _, a := range cm.dataAssets() {
		got, _ := os.ReadFile(a.path)
		if !strings.HasSuffix(string(got), string(fresh)) {
			t.Fatalf("%s not swapped: %q", a.path, got)
		}
		if _, ok := a.prepared(); ok {
			t.Fatalf("%s still prepared after swap", a.path)
		}
		// 准备好的记录带的是下载时间（夹具里是 1），换上后要记换上的时间。
		if r, ok := readCoreRecord(a.installRecord()); !ok || r.At < start {
			t.Fatalf("install record must carry the swap time: %+v", r)
		}
	}
	if fileSHA256(cm.enginePath()) != engineBefore {
		t.Fatal("engine must not change")
	}
	if st := cm.Status(false).Update.Data; st.Version != "abcdef01" || st.UpdatedAt < start || st.Ready || st.Busy || st.Error != "" {
		t.Fatalf("data status = %+v", st)
	}
}

// 内核在运行：经它的热更新接口加载，不重启；接口失败时什么都不换。
func TestApplyDataUpdateHotLoadsRunningEngine(t *testing.T) {
	for _, tc := range []struct {
		name string
		code int
		ok   bool
	}{{"accepted", http.StatusNoContent, true}, {"refused", http.StatusInternalServerError, false}} {
		t.Run(tc.name, func(t *testing.T) {
			var geoCalls, puts atomic.Int32
			ctrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/configs/geo":
					geoCalls.Add(1)
					if r.Header.Get("Authorization") != "Bearer sec" {
						w.WriteHeader(http.StatusUnauthorized)
						return
					}
					w.WriteHeader(tc.code)
				case r.Method == http.MethodPut:
					puts.Add(1)
					_, _ = io.Copy(io.Discard, r.Body)
					w.WriteHeader(http.StatusNoContent)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer ctrl.Close()
			cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{ManagedSecret: "sec"})
			installed, fresh := dataFixture(t, cm, true)
			cm.ctrlURL, cm.running = ctrl.URL, true
			// 配置里已经指向本机，不需要先重写配置。
			if err := os.WriteFile(cm.configYAMLPath(), []byte("mixed-port: 1\n"+geoxURLSection("sec")), 0o600); err != nil {
				t.Fatal(err)
			}
			res, err := cm.ApplyDataUpdate(context.Background())
			if (err == nil) != tc.ok || geoCalls.Load() != 1 || puts.Load() != 0 {
				t.Fatalf("res=%q err=%v geo=%d puts=%d", res, err, geoCalls.Load(), puts.Load())
			}
			a := cm.dataAssets()[0]
			got, _ := os.ReadFile(a.path)
			want := fresh
			if !tc.ok {
				want = installed
			}
			if !strings.HasSuffix(string(got), string(want)) {
				t.Fatalf("data file = %q, want suffix %q", got, want)
			}
			if tc.ok && !strings.Contains(res, "未重启") {
				t.Fatalf("res=%q", res)
			}
			st := cm.Status(false).Update.Data
			if st.Busy {
				t.Fatal("busy must be cleared on every exit path")
			}
			if tc.ok && (st.Ready || st.Error != "") {
				t.Fatalf("data status after hot load = %+v", st)
			}
			if !tc.ok && (st.Error == "" || !st.Ready) {
				t.Fatalf("a refused hot load keeps the new data ready and shows why: %+v", st)
			}
		})
	}
}

// 内核正在检查或更换时：直接告诉调用方在忙，状态不能被标成「正在更新」，否则界面会一直转圈。
func TestApplyDataUpdateBusyLeavesStatusAlone(t *testing.T) {
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{ManagedSecret: "sec"})
	dataFixture(t, cm, true)
	cm.updMu.Lock()
	_, err := cm.ApplyDataUpdate(context.Background())
	cm.updMu.Unlock()
	if !errors.Is(err, errCoreUpdateBusy) {
		t.Fatalf("err = %v", err)
	}
	if st := cm.Status(false).Update.Data; st.Busy || st.Error != "" {
		t.Fatalf("data status = %+v", st)
	}
}
