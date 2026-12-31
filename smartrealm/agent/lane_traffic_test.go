package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testLaneConn(id, process string, up, down int64, chains ...string) laneConnection {
	c := laneConnection{mihomoConnItem: mihomoConnItem{ID: id, Upload: up, Download: down, Chains: chains}}
	c.Metadata.Process = process
	return c
}

func TestLaneTrafficDeltas(t *testing.T) {
	var s laneSampler
	src := laneSource{profile: smartRealmProfileID, builtin: true, managed: true}
	now := time.Unix(100, 0)
	conns := []laneConnection{
		testLaneConn("a", "Browser", 12345678, 9999999, exitGuardGroupName),
		testLaneConn("b", "Browser", 0, 0, "SSFP"),
		testLaneConn("c", "", 0, 0, exitGuardGroupName),
		testLaneConn("d", "", 0, 0, exitGuardGroupName),
		testLaneConn("e", "Tiny", 0, 0, exitGuardGroupName),
		testLaneConn("f", "Busy", 0, 0, fastTrackGroupName),
		testLaneConn("g", "Idle", 0, 1<<32, "DIRECT"),
		testLaneConn("h", "reject", 0, 0, "REJECT", exitGuardGroupName),
		testLaneConn("i", "probe", 0, 0, exitProbeGroupName),
		testLaneConn("j", "mesh", 0, 0, meshSocksProxyName),
		testLaneConn("k", "inner", 0, 0, "Hop · fast"),
	}
	conns[2].Metadata.ProcessPath = `C:\Private\Code.exe`
	conns[3].Metadata.Host = "NEWS.example"
	conns[10].Metadata.Type = "Inner"
	if s.sample(src, now, conns, true) != nil {
		t.Fatal("首帧不能产生速度")
	}
	for n, d := range []int64{1000, 600, 0, 200, 10, 20000, 0, 6666, 6666, 6666, 6666} {
		conns[n].Download += d
	}
	conns[2].Upload = 800
	conns[1].Upload = 200
	r := s.sample(src, now.Add(2*time.Second), append(conns, conns[0]), true)
	guard := r.Lanes["guard"]
	if guard.Up != 500 || guard.Down != 905 || guard.Connections != 5 || len(guard.Sources) != 3 {
		t.Fatalf("家宽：%+v", guard)
	}
	if guard.Sources[0] != (laneContributor{"Browser", laneRate{100, 800}}) || guard.Sources[1].Name != "Code.exe" || guard.Sources[2].Name != "news.example" {
		t.Fatal(guard.Sources)
	}
	if f := r.Lanes["fast"]; f.Down != 10000 || f.Connections != 1 {
		t.Fatal(f)
	}
	if d := r.Lanes["direct"]; d.Down != 0 || d.Connections != 1 || len(d.Sources) != 0 {
		t.Fatal(d)
	}
	conns[0].Download = 0
	conns[0].Upload += 42
	r = s.sample(src, now.Add(3*time.Second), conns, false)
	data, _ := json.Marshal(r)
	if r.ShowSources || r.Lanes["guard"].Down != 0 || r.Lanes["guard"].Up != 42 || strings.Contains(string(data), "Browser") {
		t.Fatalf("重置或暂停监控：%s", data)
	}
}

func TestLaneTrafficFreshness(t *testing.T) {
	var s laneSampler
	src := laneSource{profile: "demo"}
	now := time.Unix(100, 0)
	s.sample(src, now, nil, true)
	conns := []laneConnection{testLaneConn("a", "", 80, 200, "HK", "自选"), testLaneConn("b", "", 0, 100, "DIRECT", "自动"), testLaneConn("old", "", 0, 123456, "US"), testLaneConn("unknown", "", 0, 987654, "US")}
	conns[0].Start = now.Add(time.Millisecond).Format(time.RFC3339Nano)
	conns[0].Metadata.Host = "private.example"
	conns[1].Start = conns[0].Start
	conns[2].Start = now.Add(-time.Minute).Format(time.RFC3339Nano)
	r := s.sample(src, now.Add(time.Second), conns, true)
	if len(r.Lanes) != 2 || r.Lanes["direct"].Down != 100 || r.Lanes["guard"].Down != 200 || r.Lanes["guard"].Sources[0].Name != "未识别应用" {
		t.Fatal(r.Lanes)
	}
	src.profile = "other"
	if s.sample(src, now.Add(2*time.Second), conns, true) != nil {
		t.Fatal("不能跨订阅")
	}
	src.started = now
	if s.sample(src, now.Add(3*time.Second), conns, true) != nil {
		t.Fatal("不能跨内核重启")
	}
	if s.sample(src, now.Add(7*time.Second), conns, true) != nil {
		t.Fatal("长时间中断需要重新预热")
	}
	if f := s.sample(src, now.Add(8*time.Second), nil, true).Lanes["guard"]; f.Connections != 0 || f.Up+f.Down != 0 || len(f.Sources) != 0 {
		t.Fatal(f)
	}
}

func TestLaneTrafficController(t *testing.T) {
	feed := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/connections" || r.Method != "GET" {
			t.Error("非连接查询")
		}
		_, _ = w.Write([]byte(<-feed))
	}))
	defer server.Close()
	cm := &CoreManager{running: true, ctrlURL: server.URL, cfg: &AgentConfig{}, monitor: newTrafficMonitor()}
	var s laneSampler
	read := func(data string) *laneSnapshot {
		feed <- data
		return cm.sampleLanes(context.Background(), &s)
	}
	const empty = `{"connections":null,"uploadTotal":0,"downloadTotal":0}`
	if read(empty) != nil || s.at.IsZero() {
		t.Fatal("空闲时应建立基线")
	}
	s.at = s.at.Add(-time.Second)
	if f := read(empty); f == nil || !f.Builtin || !f.ShowSources || f.Profile != smartRealmProfileID {
		t.Fatal(f)
	}
	for _, bad := range []string{"{}", "invalid"} {
		if read(bad) != nil || !s.at.IsZero() || read(empty) != nil {
			t.Fatal("断流后应清空基线")
		}
	}
}
