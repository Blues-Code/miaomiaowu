package main

import (
	"bytes"
	"context"
	"image/color"
	"image/png"
	"testing"
	"time"
)

func TestCursorMovedByOthers(t *testing.T) {
	for _, c := range []struct {
		name       string
		curX, injX int
		injected   bool
		idle       time.Duration
		want       bool
	}{
		{"还没远程操作过", 100, 0, false, 0, true},
		{"远程正在移动,位置暂时没跟上", 100, 400, true, 20 * time.Millisecond, false},
		{"停在远程放的位置", 402, 400, true, time.Second, false},
		{"被本机用户挪走", 700, 400, true, time.Second, true},
	} {
		if got := cursorMovedByOthers(c.curX, 50, c.injX, 50, c.injected, c.idle); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

func TestEncodeCursorPNG(t *testing.T) {
	at := func(b []byte, x, y int) color.NRGBA {
		t.Helper()
		img, err := png.Decode(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
	}
	// 彩色:BGRA 要换成 RGBA
	if got := at(encodeCursorPNG(cursorShapeColor, 1, 1, 4, []byte{1, 2, 3, 255}), 0, 0); got != (color.NRGBA{R: 3, G: 2, B: 1, A: 255}) {
		t.Errorf("彩色指针颜色不对: %v", got)
	}
	// 单色 3x1:中间一格反色,应变成黑色加白边
	mono := encodeCursorPNG(cursorShapeMono, 3, 2, 1, []byte{0xE0, 0x40})
	if got := at(mono, 1, 0); got != (color.NRGBA{A: 255}) {
		t.Errorf("反色格应为黑色: %v", got)
	}
	if got := at(mono, 0, 0); got != (color.NRGBA{R: 255, G: 255, B: 255, A: 255}) {
		t.Errorf("反色格旁边应有白边: %v", got)
	}
	// 掩码彩色:掩码非 0 且颜色为 0 是透明
	if got := at(encodeCursorPNG(cursorShapeMasked, 1, 1, 4, []byte{0, 0, 0, 255}), 0, 0); got.A != 0 {
		t.Errorf("应为透明: %v", got)
	}
	// 尺寸过大、数据不够、类型未知都不能崩
	for _, bad := range [][]byte{
		encodeCursorPNG(cursorShapeColor, 200, 10, 800, make([]byte, 8000)),
		encodeCursorPNG(cursorShapeColor, 8, 8, 32, make([]byte, 10)),
		encodeCursorPNG(cursorShapeMono, 8, 16, 1, make([]byte, 8)),
		encodeCursorPNG(9, 1, 1, 4, make([]byte, 4)),
	} {
		if bad != nil {
			t.Error("无效图形应返回 nil")
		}
	}
}

type cursorTestDriver struct {
	nativeRemoteDriver
	enabled bool
	emit    func(nativeCursorState)
}

func (d *cursorTestDriver) SetLocalCursor(on bool, f func(nativeCursorState)) {
	d.enabled, d.emit = on, f
}

func TestCursorModeNeedsEveryViewer(t *testing.T) {
	h := newNativeRemoteHost()
	drv := &cursorTestDriver{nativeRemoteDriver: h.driver}
	h.driver = drv
	got := make(chan map[string]any, 4)
	add := func(id string, local bool) {
		s := &nativeViewerSession{id: id, ctx: context.Background(), extSendJSON: func(v any) { got <- v.(map[string]any) }}
		s.localCursor.Store(local)
		h.mu.Lock()
		h.sessions[id] = s
		h.mu.Unlock()
		h.reconcileCursorMode()
	}
	add("new", true)
	if !drv.enabled {
		t.Fatal("只有新版控制端时应由控制端画箭头")
	}
	drv.emit(nativeCursorState{Local: true, Visible: true, PNG: []byte("x"), HotX: 3})
	select {
	case m := <-got:
		if m["mode"] != "local" || m["hx"] != 3 {
			t.Fatalf("消息不对: %v", m)
		}
	case <-time.After(time.Second):
		t.Fatal("没有收到光标消息")
	}
	add("old", false)
	if drv.enabled {
		t.Fatal("有旧版控制端加入时应退回画进视频")
	}
	drv.emit(nativeCursorState{})
	if m := <-got; m["mode"] != "video" {
		t.Fatalf("应通知新版控制端改用视频光标: %v", m)
	}
	select {
	case m := <-got:
		t.Fatalf("旧版控制端不该收到光标消息: %v", m)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestRTPAdvanceMatchesRealGap(t *testing.T) {
	base := time.Now()
	for _, c := range []struct {
		last time.Time
		gap  time.Duration
		want time.Duration
	}{
		{time.Time{}, 0, 0},
		{base, 16 * time.Millisecond, 16 * time.Millisecond},
		{base, 75 * time.Millisecond, 75 * time.Millisecond},
		{base, 2 * time.Second, 2 * time.Second},
		{base, 0, time.Millisecond},
		{base, time.Minute, 10 * time.Second},
	} {
		if got := rtpAdvance(c.last, base.Add(c.gap)); got != c.want {
			t.Errorf("gap=%v got=%v want=%v", c.gap, got, c.want)
		}
	}
}
