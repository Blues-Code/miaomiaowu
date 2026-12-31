//go:build windows

package main

import (
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// winCursor 记录「箭头由谁画」以及最近一次远程操作的落点。
// 开关和落点来自网络线程,用原子量或锁保护;originX/originY/screenW/local 只在抓屏线程读写。
type winCursor struct {
	mu      sync.Mutex
	enabled bool
	onState func(nativeCursorState)

	dirty atomic.Bool // 开关变过,需要重新通知一次控制端
	injX  atomic.Int64
	injY  atomic.Int64
	injAt atomic.Int64 // UnixNano,0 表示还没有远程操作过

	originX, originY int
	screenW          int
	local            bool // 最近一次通知控制端的结果
}

// SetLocalCursor 实现 nativeCursorDriver。
func (d *winRemoteDriver) SetLocalCursor(enabled bool, onState func(nativeCursorState)) {
	d.cursor.mu.Lock()
	d.cursor.enabled = enabled
	d.cursor.onState = onState
	d.cursor.mu.Unlock()
	d.cursor.dirty.Store(true)
}

func (c *winCursor) noteInjected(px, py float64) {
	c.injX.Store(int64(px))
	c.injY.Store(int64(py))
	c.injAt.Store(time.Now().UnixNano())
}

// publish 把当前指针图形发给控制端。dup 为 nil 表示正在用 GDI 抓屏,箭头只能画进视频。
func (c *winCursor) publish(dup *winDXGICapturer) {
	c.mu.Lock()
	enabled, onState := c.enabled, c.onState
	c.mu.Unlock()

	st := nativeCursorState{}
	if enabled && dup != nil && dup.hasPtrShape {
		st.Local = true
		if dup.ptrVisible {
			info := dup.ptrInfo
			st.Visible = true
			st.ScreenW = c.screenW
			st.HotX, st.HotY = int(info.HotSpot.X), int(info.HotSpot.Y)
			st.PNG = encodeCursorPNG(int(info.Type), int(info.Width), int(info.Height), int(info.Pitch), dup.ptrShape)
			if st.PNG == nil {
				st = nativeCursorState{} // 图形太大或无效:退回画进视频
			}
		}
	}
	changed := st.Local != c.local
	c.local = st.Local
	if onState != nil && (enabled || changed) {
		onState(st)
	}
}

// wantBake 决定这一帧要不要把箭头画进画面。
func (c *winCursor) wantBake(dup *winDXGICapturer) bool {
	if !c.local {
		return true
	}
	if !dup.ptrVisible {
		return false
	}
	at := c.injAt.Load()
	return cursorMovedByOthers(
		c.originX+int(dup.ptrPos.X+dup.ptrInfo.HotSpot.X),
		c.originY+int(dup.ptrPos.Y+dup.ptrInfo.HotSpot.Y),
		int(c.injX.Load()), int(c.injY.Load()),
		at != 0, time.Since(time.Unix(0, at)),
	)
}

// winCapturePerf 汇总抓屏到编码各步耗时,每 30 秒在有画面输出时记一行日志。
// 用户反馈「卡」时,靠它能直接看出是抓屏慢、编码慢还是网络慢。
type winCapturePerf struct {
	since           time.Time
	frames, packets int
	convert, encode time.Duration
	slowest         time.Duration
	// 下面几项把一帧剩余的时间拆开。updates 远大于 frames 说明是我们取慢了；
	// 两者接近则是屏幕内容本来就只更新这么快，不该去调采集。
	wait, copy, send, pace time.Duration
	updates                int
}

// capture 记录一次取帧；没有新画面的空等也计入 wait，这样各项相加约等于统计窗口。
func (p *winCapturePerf) capture(c *winDXGICapturer) {
	if p.since.IsZero() {
		return // 窗口从第一次编码开始，之前的静止等待不计
	}
	p.wait += c.lastWait
	p.copy += c.lastCopy
	p.updates += c.lastUpdates
}

func (p *winCapturePerf) add(convert, encode time.Duration, packets int) {
	if p.since.IsZero() {
		p.since = time.Now()
	}
	p.frames++
	p.packets += packets
	p.convert += convert
	p.encode += encode
	p.slowest = max(p.slowest, convert+encode)
}

func (p *winCapturePerf) report(enc *winMFH264Encoder, w, h int) {
	if p.frames == 0 || time.Since(p.since) < 30*time.Second {
		return
	}
	n := time.Duration(p.frames)
	log.Printf("native-remote: perf %dx%d hevc=%v hw=%v frames=%d packets=%d in %s convert=%s encode=%s slowest=%s | wait=%s copy=%s send=%s pace=%s updates=%d",
		w, h, enc.isHEVC, enc.isHardware, p.frames, p.packets, time.Since(p.since).Round(time.Second),
		(p.convert / n).Round(100*time.Microsecond), (p.encode / n).Round(100*time.Microsecond), p.slowest.Round(time.Millisecond),
		(p.wait / n).Round(100*time.Microsecond), (p.copy / n).Round(100*time.Microsecond),
		(p.send / n).Round(100*time.Microsecond), (p.pace / n).Round(100*time.Microsecond), p.updates)
	*p = winCapturePerf{}
}
