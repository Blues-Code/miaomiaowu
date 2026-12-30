//go:build !windows

package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// useTUNHelper 让内核经由助手启动，助手在本进程里运行；其余流程和 Windows 上相同。
func useTUNHelper(t *testing.T, r *coreRig, needed func(tun bool) bool) {
	t.Helper()
	oldNeeds, oldRun, oldCmd := needsTUNHelper, runTUNHelperTask, tunEngineCommand
	needsTUNHelper = needed
	tunEngineCommand = func(m *CoreManager) (*exec.Cmd, error) { return m.coreCommand(false) }
	runTUNHelperTask = func() error {
		cfg := *r.cfg
		helper := &CoreManager{cfgPath: r.cfgPath, cfg: &cfg, helperHome: t.TempDir()}
		go func() { _ = helper.serveTUNHelper(context.Background()) }()
		return nil
	}
	t.Cleanup(func() {
		r.Stop()
		needsTUNHelper, runTUNHelperTask, tunEngineCommand = oldNeeds, oldRun, oldCmd
	})
}

func always(bool) bool { return true }

func eventually(t *testing.T, limit time.Duration, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(limit); !ok(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("没有等到：%s", what)
		}
	}
}

func TestTUNHelperStartsAndStopsEngine(t *testing.T) {
	r := newCoreRig(t)
	useTUNHelper(t, r, always)
	r.mustStart()
	pid := r.enginePID()
	if pid == 0 || r.readCorePIDFile() != pid {
		t.Fatalf("内核没有运行：%d %d", pid, r.readCorePIDFile())
	}
	r.Stop()
	if r.enginePID() != 0 {
		t.Fatal("内核没有停")
	}
	if _, err := os.Stat(r.tunRequestPath()); err == nil {
		t.Fatal("请求文件没有删掉")
	}
	r.mustStart() // 紧接着再开，不能和上一个助手互相影响
	if p := r.enginePID(); p == 0 || p == pid {
		t.Fatalf("没有重新启动：%d", p)
	}
}

func TestTUNHelperEngineCrashIsRecovered(t *testing.T) {
	r := newCoreRig(t)
	useTUNHelper(t, r, always)
	r.mustStart()
	pid := r.enginePID()
	p, _ := os.FindProcess(pid)
	_ = p.Kill()
	eventually(t, 10*time.Second, "自动拉起", func() bool { n := r.enginePID(); return n != 0 && n != pid && r.IsRunning() })
}

func TestTUNEngineSurvivesClientUpdate(t *testing.T) {
	r := newCoreRig(t)
	useTUNHelper(t, r, always)
	r.mustStart()
	pid := r.enginePID()
	r.DetachForHotUpgrade()

	cfg := *r.cfg
	next := newCoreManager(r.cfgPath, &cfg) // 更新后的新客户端
	next.ctrlURL = r.ctrlURL
	time.Sleep(2 * tunPollEvery)
	if !next.AdoptIfRunning(context.Background()) || r.enginePID() != pid || next.readCorePIDFile() != pid {
		t.Fatal("更新客户端时内核断了")
	}
	next.Stop()
	if r.enginePID() != 0 {
		t.Fatal("新客户端停不掉助手启动的内核")
	}
}

func TestTUNHelperReportsWhyItFailed(t *testing.T) {
	r := newCoreRig(t)
	r.publish(fakeEngine("v1", "", false), "geo1")
	useTUNHelper(t, r, always)
	if err := r.Start(context.Background()); err == nil || r.IsRunning() {
		t.Fatalf("err=%v", err)
	}

	raw, _ := json.Marshal(tunRequest{ID: "x", Op: "其他"})
	if err := os.WriteFile(r.tunRequestPath(), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := r.serveTUNHelper(context.Background()); err == nil {
		t.Fatal("执行了不认识的请求")
	}
	var st tunState
	if err := readTUNFile(r.tunStatePath(), &st); err != nil || st.ID != "x" || !st.Done || st.Error == "" {
		t.Fatalf("%+v %v", st, err)
	}
}

// 开 TUN 后内核起不来（驱动被拦、被安全软件结束等），要自动回到原来的方式，不能断网。
func TestFailedTUNFallsBackToSystemProxy(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	useTUNHelper(t, r, func(tun bool) bool { return tun })
	runTUNHelperTask = func() error { return os.ErrPermission }

	err := r.applyTUN(context.Background(), r.stopCount(), true)
	if err == nil || !strings.Contains(err.Error(), "已恢复原来的联网方式") {
		t.Fatalf("err=%v", err)
	}
	if r.enginePID() == 0 || !r.IsRunning() || r.tunOn || r.cfg.ManagedTUN {
		t.Fatalf("没有恢复：pid=%d running=%v tun=%v 设置=%v", r.enginePID(), r.IsRunning(), r.tunOn, r.cfg.ManagedTUN)
	}
}
