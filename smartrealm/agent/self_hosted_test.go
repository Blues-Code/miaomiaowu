package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// originRecorder 记录一台假服务器收到的请求。
type originRecorder struct {
	mu   sync.Mutex
	seen []string
}

func (o *originRecorder) add(r *http.Request) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.seen = append(o.seen, r.Method+" "+r.URL.Path)
}

func (o *originRecorder) take() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	out := o.seen
	o.seen = nil
	return out
}

// useOrigins 临时换掉编译期写入的地址。
func useOrigins(t *testing.T, cn, site, exit string) {
	t.Helper()
	oldCN, oldSite, oldExit := cnEntryOrigin, siteOrigin, expectedExit
	t.Cleanup(func() { cnEntryOrigin, siteOrigin, expectedExit = oldCN, oldSite, oldExit })
	cnEntryOrigin, siteOrigin, expectedExit = cn, site, exit
}

const enrollOK = `{"ok":true,"data":{"install":{"interval":15},"device":"0123456789abcdef0123456789abcdef","shortId":"01234567","fid":"7","label":"电脑"}}`

// 自建服务器：登记、登录和之后的每一种联网动作都只到用户自己的服务器。自建服务器一律先返回错误，
// 逼出所有“换一个地址再试”的代码；同样的动作在官方设备上跑一遍作对照，证明这些请求确实能被记到。
func TestSelfHostedNeverContactsOfficial(t *testing.T) {
	useTempDataDir(t)
	var official, own originRecorder
	officialSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		official.add(r)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer officialSrv.Close()
	healthy := true
	ownSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		own.add(r)
		if !healthy {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte(enrollOK))
	}))
	defer ownSrv.Close()
	// httptest 都在 127.0.0.1，只有端口不同；官方用 localhost 表示，才能按主机名区分开。
	officialURL := strings.Replace(officialSrv.URL, "127.0.0.1", "localhost", 1)

	useOrigins(t, officialURL, officialURL+"/", "203.0.113.1")
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	path := filepath.Join(t.TempDir(), "config.json")

	// 登记：自建服务器连不上时，激活码和设备信息不能转发给官方。
	dead := httptest.NewServer(http.NotFoundHandler())
	deadURL := dead.URL
	dead.Close()
	if _, err := enrollDevice(ctx, builtInOrigins(), deadURL, "SR-secret", "", path, nil); err == nil {
		t.Fatal("连不上时应报错")
	}
	if got := official.take(); len(got) != 0 {
		t.Fatalf("登记失败后转发给了官方: %v", got)
	}
	cfg, err := enrollDevice(ctx, builtInOrigins(), ownSrv.URL, "SR-secret", "电脑", path, nil)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := loadConfig(path)
	if err != nil || !saved.SelfHosted || saved.Server != ownSrv.URL {
		t.Fatalf("没有记住自建服务器: %v %+v", err, saved)
	}
	if got := own.take(); len(got) != 1 {
		t.Fatalf("登记请求: %v", got)
	}

	// 登录：账号密码发到自建服务器。
	l := newLoginEnroller(officialURL, func(string, string, string, ed25519.PrivateKey) error { return nil })
	_, _ = l.submit(ctx, loginEnrollRequest{Step: loginStepAccount, Username: "u", Password: "p", Server: ownSrv.URL})
	if got := own.take(); len(got) == 0 || got[0] != "POST /api/login" {
		t.Fatalf("登录没有发到自建服务器: %v", got)
	}

	healthy = false
	exercise := func(cfg *AgentConfig) {
		cfg.transport = &http.Transport{}
		cm := newCoreManager(path, cfg)
		for _, kind := range []string{"access", "meshKey", "peersRemote", "peerStartRemote", "securitySync", "networkBest", "wait", "status"} {
			_, _, _ = cfg.signedPost(ctx, map[string]any{"kind": kind}, 2*time.Second)
		}
		_ = cm.SyncSubscription(ctx, cfg.Server+"/sub/x")
		_, _ = fetchSignedCoreManifest(ctx, http.DefaultClient, cm.coreDownloadBases(), 0)
		_, _ = stageHotUpgrade(ctx, cfg, "v99.0.0")
		feed := &releaseFeed{origins: cfg.updateOrigins()}
		_, _, _ = feed.check(ctx)
		mm := newMeshManager(path, cfg)
		_, _, _ = mm.requestAuthKey(ctx)
	}
	cfg.detachOfficial()
	exercise(cfg)
	if got := official.take(); len(got) != 0 {
		t.Fatalf("自建设备访问了官方服务器: %v", got)
	}
	got := own.take()
	for _, want := range []string{"POST /api/smartrealm/overview", "GET /sub/x", "GET /agent/core/core-release.txt", "GET /agent/SHA256SUMS.txt"} {
		if !containsString(got, want) {
			t.Errorf("自建服务器没收到 %q，实际 %v", want, got)
		}
	}
	if base := newPublicRemoteManager("", cfg, nil).signalBaseURL; base != ownSrv.URL+"/remote-signal" {
		t.Errorf("远控信令地址 %q", base)
	}
	if cfg.effectiveExpectedExit() != "" {
		t.Error("官方出口 IP 不能用来判断自建订阅")
	}

	// 对照：没有自建标记的老配置行为不变，仍会改用官方地址重试。
	useOrigins(t, officialURL, officialURL, "203.0.113.1")
	old := *cfg
	old.SelfHosted = false
	old.detachOfficial()
	exercise(&old)
	seen := official.take()
	for _, want := range []string{"POST /api/smartrealm/overview", "GET /sub/x", "GET /agent/core/core-release.txt", "GET /agent/SHA256SUMS.txt"} {
		if !containsString(seen, want) {
			t.Errorf("对照组里官方服务器没收到 %q，实际 %v", want, seen)
		}
	}
}

func TestEnrollCandidates(t *testing.T) {
	o := officialOrigins{cnEntry: "https://cn.example", site: "https://site.example/"}
	for _, c := range []struct {
		in, want string
		own      bool
	}{
		{"", "https://cn.example", false},
		{"https://site.example", "https://site.example https://cn.example", false},
		{"sub.mine.example", "https://sub.mine.example", true},
		{" https://sub.mine.example:8443/ ", "https://sub.mine.example:8443", true},
		{"http://sub.mine.example", "", true},
		{"https://sub.mine.example/panel?x=1", "", true},
	} {
		got, own, err := o.enrollCandidates(c.in)
		if (err != nil) != (c.want == "") || (err == nil && strings.Join(got, " ") != c.want) || own != c.own {
			t.Errorf("%q: %v %v %v", c.in, got, own, err)
		}
	}
	if _, _, err := (officialOrigins{}).enrollCandidates(""); err == nil {
		t.Error("没有内置地址又没填时应报错")
	}
	// 老配置读进来没有自建标记。
	var c AgentConfig
	if err := json.Unmarshal([]byte(`{"server":"https://legacy.example"}`), &c); err != nil || c.SelfHosted {
		t.Error("老配置不能被当成自建")
	}
}
