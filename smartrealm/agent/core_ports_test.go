//go:build !windows

package main

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func stubCorePorts(t *testing.T, probe func(corePort) error, listening bool) {
	t.Helper()
	p, l, o := probeCorePort, corePortListening, corePortOwner
	probeCorePort = probe
	corePortListening = func(int) bool { return listening }
	corePortOwner = func(int) string { return "OtherProxy" }
	t.Cleanup(func() { probeCorePort, corePortListening, corePortOwner = p, l, o })
}

// 旧内核的连接还没过期时，更新要等端口空出来再换，不能报错，也不能怪到新内核头上。
func TestCoreUpdateWaitsForLingeringPorts(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v2", "", true), "geo1")
	// 从第一次检查端口算起：下载新内核要多久取决于电脑忙不忙，不能算在里面
	freeTime := sync.OnceValue(func() time.Time { return time.Now().Add(1200 * time.Millisecond) })
	var sawNote atomic.Bool
	stubCorePorts(t, func(corePort) error {
		if r.Status(false).Waiting != "" {
			sawNote.Store(true)
		}
		if time.Now().Before(freeTime()) {
			return syscall.EADDRINUSE
		}
		return nil
	}, false)
	if v, err := r.ApplyCoreUpdate(context.Background()); err != nil || v != "v2" || r.enginePID() == 0 {
		t.Fatalf("%q %v", v, err)
	}
	if time.Now().Before(freeTime()) || !sawNote.Load() || r.Status(false).Waiting != "" {
		t.Fatalf("没有等端口空出来，或提示不对：%q", r.Status(false).Waiting)
	}
	r.noLeftovers()
}

// 端口真的被别的软件占用时，要说出是谁；准备好的更新留到下次再用。
func TestPortTakenByAnotherProgram(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v2", "", true), "geo1")
	stubCorePorts(t, func(corePort) error { return syscall.EADDRINUSE }, true)
	_, err := r.ApplyCoreUpdate(context.Background())
	if err == nil || !strings.Contains(err.Error(), "OtherProxy") {
		t.Fatalf("报错没有说明是谁占用：%v", err)
	}
	if id, _ := r.preparedCoreUpdate(); id == "" || r.installed() != "v1" {
		t.Fatal("端口被占不是新内核的问题，更新应保留")
	}
	stubCorePorts(t, func(corePort) error { return nil }, false)
	r.mustStart()
}

func TestStopWhileWaitingForPorts(t *testing.T) {
	r := newCoreRig(t)
	stubCorePorts(t, func(corePort) error { return syscall.EADDRINUSE }, false)
	done := make(chan error, 1)
	go func() { done <- r.Start(context.Background()) }()
	for i := 0; r.Status(false).Waiting == "" && i < 200; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	r.Stop()
	select {
	case err := <-done:
		if !errors.Is(err, errCoreStopped) {
			t.Fatalf("得到 %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("停止后还在等端口")
	}
}

// 正在换内核时不做出口检测，否则没有内核可用会被当成出口断开而误报熔断。
func TestNoExitProbeWhileEngineRestarts(t *testing.T) {
	old := expectedExit
	expectedExit = "192.0.2.10"
	defer func() { expectedExit = old }()
	r := newCoreRig(t)
	r.mustStart()
	r.CoreManager.mu.Lock()
	r.reloadingTUN = true
	r.CoreManager.mu.Unlock()
	for range 3 {
		r.TriggerExitGuardProbe(context.Background())
	}
	r.CoreManager.mu.Lock()
	defer r.CoreManager.mu.Unlock()
	r.reloadingTUN = false
	if r.exitGuardBlocked || r.exitOutage.fails != 0 {
		t.Fatalf("误报熔断：%v %d", r.exitGuardBlocked, r.exitOutage.fails)
	}
}

func TestBindCorePort(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := bindCorePort(corePort{port: port}); !errors.Is(err, syscall.EADDRINUSE) || !tcpPortListening(port) {
		t.Fatalf("正在监听的端口应判为占用：%v", err)
	}
	ln.Close()
	for _, wildcard := range []bool{false, true} {
		if err := bindCorePort(corePort{port, wildcard}); err != nil || tcpPortListening(port) {
			t.Fatalf("空闲端口应可用（wildcard=%v）：%v", wildcard, err)
		}
	}
}
