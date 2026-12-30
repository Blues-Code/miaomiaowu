package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Variables only so tests never change the proxy or DNS settings of the computer they run on.
var (
	osSetSystemProxy = setSystemProxy
	osSetTUNDNS      = setSystemTUNDNS
)

const (
	coreReadyTimeout = 15 * time.Second
	coreLogMaxBytes  = 8 << 20
	coreLogKeepBytes = 1 << 20
	// coreLogMarker is the first line of logs opened in append mode. Only those can be shortened while the
	// engine writes to them; an engine started by an older version would just continue at its old offset.
	coreLogMarker = "# cloudrealm append log\n"
)

// corePortError 表示内核还没启动，是端口没空出来。
type corePortError struct{ error }

func (e corePortError) Unwrap() error { return e.error }

var errCoreStopped = errors.New("内核启动已取消")

// lockStart serializes everything that starts or replaces the engine process (startMu). Several watchers notice a
// dead engine at the same moment; without this each of them killed the engine the other one was just starting.
//
// Lock order: startMu before yamlMu. Code holding yamlMu may only try startMu, see syncTUNInterface.
func (m *CoreManager) lockStart(ctx context.Context) error {
	for !m.startMu.TryLock() {
		select {
		case <-ctx.Done():
			return errors.New("内核正在由另一个操作启动，请稍候")
		case <-time.After(50 * time.Millisecond):
		}
	}
	return nil
}

// stopCount changes whenever the engine is stopped on purpose, so a start in progress notices it.
func (m *CoreManager) stopCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stopSeq
}

// spawnAndWait starts the engine and returns once its controller answers. Caller holds startMu.
func (m *CoreManager) spawnAndWait(ctx context.Context, stops int) error {
	if err := m.spawnProcess(stops); err != nil {
		return err
	}
	m.mu.Lock()
	exited := m.exited
	m.mu.Unlock()
	deadline := time.Now().Add(coreReadyTimeout)
	for {
		select {
		case <-exited:
			if m.stopCount() != stops {
				return errCoreStopped
			}
			if why := m.lastCoreLogError(); why != "" {
				return fmt.Errorf("内置代理内核启动失败：%s", why)
			}
			return errors.New("内置代理内核启动后立即退出")
		default:
		}
		if clashControllerAlive(ctx, m.controllerBaseURL(), m.secret) {
			return nil
		}
		if ctx.Err() != nil || time.Now().After(deadline) {
			if why := m.lastCoreLogError(); why != "" {
				return fmt.Errorf("内置代理内核启动超时：%s", why)
			}
			return errors.New("内置代理内核启动超时")
		}
		time.Sleep(150 * time.Millisecond)
	}
}

// launchEngine starts the engine, with update switching to a prepared newer one first. If that one does not come
// up, the previous engine is put back and started instead. Caller holds startMu.
func (m *CoreManager) launchEngine(ctx context.Context, stops int, update bool) error {
	m.undoInterruptedSwap()
	// Before anything is switched: a port that is not free says nothing about the new engine.
	m.stopLeftoverCores()
	if err := m.waitCorePorts(ctx, stops); err != nil {
		return corePortError{err}
	}
	var swaps []coreSwap
	if update {
		swaps = m.swapStagedCore()
	}
	err := m.spawnAndWait(ctx, stops)
	if len(swaps) == 0 {
		return err
	}
	defer m.refreshCoreVersion()
	if err == nil {
		commitCoreSwaps(swaps)
		m.setCoreUpdateError("")
		log.Printf("core: switched to the prepared engine files")
		return nil
	}
	m.stopProcessOnly()
	revertCoreSwaps(swaps)
	if ctx.Err() != nil || m.stopCount() != stops {
		return err // says nothing about the new engine: it stays prepared for the next start
	}
	log.Printf("core: updated engine did not start (%v), going back to the previous one", err)
	rCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreReadyTimeout+5*time.Second)
	defer cancel()
	if rerr := m.spawnAndWait(rCtx, stops); rerr != nil {
		return rerr // the previous one fails as well, so the update is not to blame
	}
	rejectCoreSwaps(swaps, err.Error())
	m.setCoreUpdateError("新内核没能启动，已自动换回原来的版本（" + err.Error() + "）")
	m.recordSecurityEvent("guard", "warn", "内核更新已自动撤回", "新内核没能启动，已换回原来的版本，网络不受影响。")
	return nil
}

var (
	coreLogLinePattern = regexp.MustCompile(`level=(fatal|error) msg=("(?:[^"\\]|\\.)*"|\S+)`)
	corePanicPattern   = regexp.MustCompile(`(?m)^(?:panic|fatal error): .*$`)
)

// coreErrorFrom returns the last fatal error in the engine's output, or else the last error, "" if there is none.
func coreErrorFrom(out []byte) string {
	var last, fatal []byte
	for _, l := range coreLogLinePattern.FindAllSubmatch(out, -1) {
		last = l[2]
		if string(l[1]) == "fatal" {
			fatal = l[2]
		}
	}
	if fatal != nil {
		last = fatal
	}
	if last == nil {
		last = corePanicPattern.Find(out)
	}
	msg := string(last)
	if u, err := strconv.Unquote(msg); err == nil {
		msg = u
	}
	return truncateRunes(strings.TrimSpace(msg), 200, true)
}

func (m *CoreManager) lastCoreLogError() string {
	path := m.logFilePath()
	if m.tunLog.Load() {
		path = filepath.Join(tunHelperHome(m), filepath.Base(path))
	}
	tail, err := readFileTail(path, 32<<10)
	if err != nil {
		return ""
	}
	return coreErrorFrom(tail)
}

func readFileTail(path string, n int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	return io.ReadAll(io.NewSectionReader(f, max(0, st.Size()-n), n))
}

func (m *CoreManager) prevLogFilePath() string {
	return filepath.Join(m.ownFilesDir(), "mihomo.prev.log")
}

// openCoreLog starts a new log and keeps the one before it: after a crash that is the interesting one.
func (m *CoreManager) openCoreLog() (*os.File, error) {
	path := m.logFilePath()
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if err := os.Rename(path, m.prevLogFilePath()); err != nil && !os.IsNotExist(err) {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return nil, err
	}
	_, _ = f.WriteString(coreLogMarker)
	return f, nil
}

// trimCoreLog shortens the running engine's log to its last part once it exceeds the limit.
func (m *CoreManager) trimCoreLog() {
	f, err := os.OpenFile(m.logFilePath(), os.O_RDWR, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() <= coreLogMaxBytes {
		return
	}
	head := make([]byte, len(coreLogMarker))
	if _, err := f.ReadAt(head, 0); err != nil || string(head) != coreLogMarker {
		return
	}
	tail := make([]byte, coreLogKeepBytes)
	n, _ := f.ReadAt(tail, st.Size()-coreLogKeepBytes)
	tail = tail[:n]
	if i := bytes.IndexByte(tail, '\n'); i >= 0 {
		tail = tail[i+1:]
	}
	if f.Truncate(0) == nil {
		_, _ = f.WriteAt(append(head, tail...), 0)
	}
}

// StartCoreLogLoop keeps the engine log from growing without limit.
func (m *CoreManager) StartCoreLogLoop(ctx context.Context) {
	go func() {
		tk := time.NewTicker(time.Minute)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				m.trimCoreLog()
			}
		}
	}()
}
