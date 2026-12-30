package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// Windows 上只有管理员才能建 TUN 网卡。客户端平时以普通用户身份运行，所以开 TUN 时由一个有管理员权限的
// 小助手（计划任务运行 "SmartRealm.exe tun-engine"，见 tun_helper_windows.go）代为启动内核：
//
//	用户目录\core\tun-run.json      客户端写：要助手做什么。文件被删或换了编号，助手就停掉内核并退出
//	受保护目录\run\tun-state.json   助手写：内核进程号、是否结束、出错原因。普通用户只能读
//
// 普通用户杀不掉管理员进程，所以停止也只能通过前一个文件。前一个文件任何本用户的程序都能改，助手不信任它：
// 它只能让助手启动或停止受保护目录里的内核，或下载带发布签名的内核。

const (
	tunOpRun     = "run"     // 启动内核并看护到停止
	tunOpPrepare = "prepare" // 把受保护目录里的内核换成用户已同意的版本

	tunPollEvery    = 250 * time.Millisecond
	tunStartTimeout = 20 * time.Second
	tunStopTimeout  = 5 * time.Second
	// 首次下载内核约 15 MB，慢网也要等得到
	tunPrepareTimeout = 150 * time.Second
)

type tunRequest struct {
	ID string `json:"id"`
	Op string `json:"op"`
	Gz string `json:"gz,omitempty"` // prepare：用户那份内核的版本标识
}

type tunState struct {
	ID    string `json:"id"`
	PID   int    `json:"pid,omitempty"`
	Done  bool   `json:"done,omitempty"`
	Error string `json:"error,omitempty"`
}

func (m *CoreManager) tunRequestPath() string { return filepath.Join(m.coreDir(), "tun-run.json") }
func (m *CoreManager) tunStatePath() string   { return filepath.Join(tunHelperHome(m), "tun-state.json") }

// retryFile 重试文件操作：Windows 上另一方正在读这个文件时，改名和删除会短暂失败。
func retryFile(do func() error) (err error) {
	for range 20 {
		if err = do(); err == nil || errors.Is(err, os.ErrNotExist) {
			return err
		}
		time.Sleep(25 * time.Millisecond)
	}
	return err
}

func writeTUNFile(path string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return retryFile(func() error { return writeCoreFileAtomic(path, raw, 0o600) })
}

func readTUNFile(path string, v any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, v)
}

// ---- 客户端一侧 ----

// askTUNHelper 写下请求并启动助手，等到 ready 满意为止。
func (m *CoreManager) askTUNHelper(ctx context.Context, req tunRequest, limit time.Duration, ready func(tunState) bool) (tunState, error) {
	var b [8]byte
	_, _ = rand.Read(b[:])
	req.ID = hex.EncodeToString(b[:])
	if err := writeTUNFile(m.tunRequestPath(), req); err != nil {
		return tunState{}, err
	}
	if err := runTUNHelperTask(); err != nil {
		m.dropTUNRequest()
		return tunState{}, fmt.Errorf("管理员助手没有启动: %w", err)
	}
	for deadline := time.Now().Add(limit); time.Now().Before(deadline) && ctx.Err() == nil; time.Sleep(tunPollEvery) {
		var st tunState
		if readTUNFile(m.tunStatePath(), &st) != nil || st.ID != req.ID {
			continue
		}
		if st.Error != "" {
			m.dropTUNRequest()
			return st, errors.New(st.Error)
		}
		if ready(st) {
			return st, nil
		}
	}
	m.dropTUNRequest()
	return tunState{}, errors.Join(errors.New("管理员助手没有回应"), ctx.Err())
}

func (m *CoreManager) dropTUNRequest() {
	if err := retryFile(func() error { return os.Remove(m.tunRequestPath()) }); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("core: %v", err)
	}
}

// spawnThroughTUNHelper 是 spawnProcess 在 TUN 需要管理员权限时的做法。调用方持有 startMu。
func (m *CoreManager) spawnThroughTUNHelper(stops int) error {
	if m.stopCount() != stops {
		return errCoreStopped
	}
	m.tunLog.Store(true)
	st, err := m.askTUNHelper(context.Background(), tunRequest{Op: tunOpRun}, tunStartTimeout, func(st tunState) bool { return st.PID > 0 })
	if err != nil {
		return err
	}
	m.mu.Lock()
	if m.stopSeq != stops { // 启动期间用户点了停止
		m.mu.Unlock()
		m.stopTUNEngine()
		return errCoreStopped
	}
	stopCh, exited := make(chan struct{}), make(chan struct{})
	m.exited = exited
	m.detached = false
	m.cmd = nil
	m.tunRun = st.ID
	m.running = true
	m.engineInUse = true
	m.lastStartAt = time.Now()
	m.stopCh = stopCh
	m.mu.Unlock()
	_ = os.WriteFile(m.pidFilePath(), []byte(fmt.Sprint(st.PID)), 0o600)

	state := m.tunStatePath()
	go func() {
		err := waitTUNEngine(state, st, stopCh)
		if err == nil { // 主动停止由 stopTUNEngine 等它结束；更新客户端时内核要留给新客户端
			close(exited)
			return
		}
		m.forgetCorePID(st.PID)
		m.engineExited(err, stopCh, exited, func() bool {
			if m.tunRun != st.ID {
				return false
			}
			m.tunRun = ""
			return true
		})
	}()
	return nil
}

// waitTUNEngine 等内核意外结束；stopCh 关闭说明是主动停止或交接，返回 nil。
// 助手被强行结束时来不及写状态，所以也看进程还在不在。
func waitTUNEngine(statePath string, run tunState, stopCh <-chan struct{}) error {
	for n := 1; ; n++ {
		select {
		case <-stopCh:
			return nil
		case <-time.After(tunPollEvery):
		}
		var st tunState
		if readTUNFile(statePath, &st) == nil && st.ID == run.ID && st.Done {
			return errors.New("内核已退出")
		}
		if n%8 == 0 && !tunProcessAlive(run.PID) {
			return errors.New("内核和管理员助手已被结束")
		}
	}
}

// stopTUNEngine 让助手停掉它启动的内核，等端口空出来。没有用助手时什么都不做。
func (m *CoreManager) stopTUNEngine() {
	var req tunRequest
	if err := readTUNFile(m.tunRequestPath(), &req); errors.Is(err, os.ErrNotExist) {
		return
	}
	m.dropTUNRequest()
	for deadline := time.Now().Add(tunStopTimeout); time.Now().Before(deadline); time.Sleep(tunPollEvery / 2) {
		var st tunState
		err := readTUNFile(m.tunStatePath(), &st)
		if err != nil && !errors.Is(err, os.ErrNotExist) { // 助手正在写
			continue
		}
		if err != nil || st.ID != req.ID || st.PID == 0 || st.Done || !tunProcessAlive(st.PID) {
			return
		}
	}
	log.Printf("core: TUN engine did not stop in time")
}

// ---- 助手一侧 ----

// serveTUNHelper 是助手的主体，执行一个请求后返回。
func (m *CoreManager) serveTUNHelper(ctx context.Context) error {
	var req tunRequest
	if err := readTUNFile(m.tunRequestPath(), &req); err != nil {
		return err
	}
	report := func(st tunState) error {
		st.ID = req.ID
		return writeTUNFile(m.tunStatePath(), st)
	}
	done := func(err error) error {
		st := tunState{Done: true}
		if err != nil {
			st.Error = err.Error()
		}
		return errors.Join(err, report(st))
	}
	switch req.Op {
	case tunOpRun:
		return m.runTUNEngine(req.ID, report, done)
	case tunOpPrepare:
		pctx, cancel := context.WithTimeout(ctx, tunPrepareTimeout)
		defer cancel()
		return done(m.installProtectedEngine(pctx, req.Gz))
	}
	return done(fmt.Errorf("未知请求 %q", req.Op))
}

// tunEngineCommand 只为测试写成变量。
var tunEngineCommand = func(m *CoreManager) (*exec.Cmd, error) { return m.coreCommand(true) }

func (m *CoreManager) runTUNEngine(id string, report func(tunState) error, done func(error) error) error {
	m.stopLeftoverCores()
	cmd, err := tunEngineCommand(m)
	if err != nil {
		cleanTUNHome()
		return done(err)
	}
	logF, err := m.openCoreLog()
	if err != nil {
		cleanTUNHome()
		return done(err)
	}
	cmd.Stdout, cmd.Stderr = logF, logF
	detachSubprocess(cmd, false)
	if err := cmd.Start(); err != nil {
		cleanTUNHome()
		return done(fmt.Errorf("启动内核失败: %w", err))
	}
	if err := bindToThisProcess(cmd); err != nil {
		log.Printf("tun-engine: %v", err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	// 收尾要在报告结束之前做完：客户端一看到结束就可能马上启动下一个。
	finish := func() error {
		_ = cmd.Process.Kill()
		<-exited
		logF.Close()
		cleanTUNHome()
		return report(tunState{PID: cmd.Process.Pid, Done: true})
	}
	if err := report(tunState{PID: cmd.Process.Pid}); err != nil { // 客户端永远等不到，留着内核没有意义
		return errors.Join(err, finish())
	}
	unreadable, trimmed := 0, time.Now()
	for {
		select {
		case <-exited:
			return finish()
		case <-time.After(tunPollEvery):
		}
		var req tunRequest
		switch err := readTUNFile(m.tunRequestPath(), &req); {
		case err == nil && req.ID == id:
			unreadable = 0
		case err == nil, errors.Is(err, os.ErrNotExist), unreadable >= 20:
			return finish()
		default: // 客户端可能正在写
			unreadable++
		}
		m.refreshTUNProviders()
		if time.Since(trimmed) > time.Minute {
			trimmed = time.Now()
			m.trimCoreLog()
		}
	}
}

// startFailedWithTUN 判断这次失败是否值得去掉 TUN 再试：宁可退回系统代理，也不能让整台电脑断网。
func startFailedWithTUN(ctx context.Context, err error) bool {
	var port corePortError // 端口被占用和 TUN 无关，换成系统代理一样起不来
	return err != nil && !errors.Is(err, errCoreStopped) && !errors.As(err, &port) && ctx.Err() == nil
}

func bindError(step string, err error) error {
	return fmt.Errorf("助手被强行结束时，内核可能不会跟着退出（%s: %w）", step, err)
}
