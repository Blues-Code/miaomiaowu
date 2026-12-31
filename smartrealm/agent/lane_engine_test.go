//go:build !windows

package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"testing"
	"time"
)

// 用独立内核和回环 echo 在同一个长连接上验证双向传输和空闲，不改系统代理。
func TestLaneTrafficRealMihomo(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	echo, _ := startEcho(t)
	ctrl, mixed := testFreePort(t), testFreePort(t)
	startRealEngine(t, bin, t.TempDir(), fmt.Sprintf(`log-level: warning
mixed-port: %d
external-controller: 127.0.0.1:%d
find-process-mode: always
rules:
  - MATCH,DIRECT
`, mixed, ctrl))
	c, err := socksDial(mixed, "127.0.0.1", echo)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	cm := &CoreManager{running: true, ctrlURL: fmt.Sprintf("http://127.0.0.1:%d", ctrl), cfg: &AgentConfig{}, monitor: newTrafficMonitor()}
	var s laneSampler
	read := func() *laneTraffic {
		time.Sleep(350 * time.Millisecond)
		f := cm.sampleLanes(context.Background(), &s)
		if f == nil {
			t.Fatal("未取得内核快照")
		}
		return f.Lanes["direct"]
	}
	cm.sampleLanes(context.Background(), &s)
	buf := make([]byte, 24*1024)
	if _, err = c.Write(buf); err != nil {
		t.Fatal(err)
	}
	if _, err = io.ReadFull(c, buf); err != nil {
		t.Fatal(err)
	}
	if d := read(); d.Up == 0 || d.Down == 0 || len(d.Sources) != 1 || d.Connections != 1 {
		t.Fatalf("传输：%+v", d)
	} else {
		t.Logf("传输：%+v", d)
	}
	if d := read(); d.Up+d.Down != 0 || len(d.Sources) != 0 || d.Connections != 1 {
		t.Fatalf("空闲：%+v", d)
	}
}
