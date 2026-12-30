package main

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"time"
)

// 远程桌面的鼠标箭头有两种画法:
//   - 画进视频(旧做法):箭头跟着视频帧走,视频一掉帧箭头就瞬移;
//   - 控制端本地画(本文件):被控端只把箭头的「样子」发过去,控制端直接用它当系统光标,
//     移动完全不等视频,画面再卡箭头也跟手。
//
// 旧版控制端和手机网页不会声明 localCursor,仍走旧做法;多人同时控制时,只要有一方不支持就整体退回旧做法。

const (
	// 浏览器不接受超过 128px 的自定义光标,超过时退回「画进视频」
	maxLocalCursorPx = 128

	// 判断「箭头是不是被别人挪走的」:离最近一次远程操作够久,且位置差得够远
	cursorForeignIdle   = 300 * time.Millisecond
	cursorForeignDistPx = 8
)

// 指针图形的编码方式,取值与 DXGI_OUTDUPL_POINTER_SHAPE_TYPE 一致
const (
	cursorShapeMono   = 1
	cursorShapeColor  = 2
	cursorShapeMasked = 4
)

// nativeCursorState 是发给控制端的光标状态。Local=false 表示箭头仍在视频画面里。
type nativeCursorState struct {
	Local   bool
	Visible bool
	PNG     []byte
	HotX    int // 热点,单位为图片像素
	HotY    int
	ScreenW int // 被控屏幕的像素宽度,控制端据此把箭头缩放到和画面一致
}

// nativeCursorDriver 由能把箭头从视频里拿掉的平台实现;没实现的平台一律走旧做法。
type nativeCursorDriver interface {
	SetLocalCursor(enabled bool, onState func(nativeCursorState))
}

func (s nativeCursorState) message() map[string]any {
	if !s.Local {
		return map[string]any{"type": "cursor", "mode": "video"}
	}
	msg := map[string]any{"type": "cursor", "mode": "local", "visible": s.Visible}
	if s.Visible {
		msg["png"] = base64.StdEncoding.EncodeToString(s.PNG)
		msg["hx"], msg["hy"], msg["screenW"] = s.HotX, s.HotY, s.ScreenW
	}
	return msg
}

// reconcileCursorMode 在会话加入、离开时重新决定箭头由谁画。
func (h *nativeRemoteHost) reconcileCursorMode() {
	drv, ok := h.driver.(nativeCursorDriver)
	if !ok {
		return
	}
	// 串行执行,避免两个会话同时进出时先后颠倒
	h.cursorModeMu.Lock()
	defer h.cursorModeMu.Unlock()

	h.mu.Lock()
	live, local := 0, 0
	for _, s := range h.sessions {
		if s.closed.Load() {
			continue
		}
		live++
		if s.localCursor.Load() {
			local++
		}
	}
	h.mu.Unlock()
	drv.SetLocalCursor(live > 0 && live == local, h.broadcastCursor)
}

// broadcastCursor 把光标状态发给所有声明支持的控制端。调用方是抓屏线程,发送放到后台,网络慢时不拖慢抓屏;
// 每次只发最新一份,中间的旧状态直接跳过。
func (h *nativeRemoteHost) broadcastCursor(st nativeCursorState) {
	h.cursorMu.Lock()
	h.cursorPending = &st
	if h.cursorSending {
		h.cursorMu.Unlock()
		return
	}
	h.cursorSending = true
	h.cursorMu.Unlock()

	go func() {
		for {
			h.cursorMu.Lock()
			next := h.cursorPending
			h.cursorPending = nil
			if next == nil {
				h.cursorSending = false
				h.cursorMu.Unlock()
				return
			}
			h.cursorMu.Unlock()

			h.mu.Lock()
			targets := make([]*nativeViewerSession, 0, len(h.sessions))
			for _, s := range h.sessions {
				if !s.closed.Load() && s.localCursor.Load() {
					targets = append(targets, s)
				}
			}
			h.mu.Unlock()
			msg := next.message()
			for _, s := range targets {
				ctx := s.ctx
				if ctx == nil {
					continue
				}
				h.sendSessionJSON(ctx, s, msg)
			}
		}
	}()
}

// cursorMovedByOthers 判断箭头是否被本机用户或程序挪动过(而不是远程控制方)。
// 是的话要把箭头画回视频,否则控制端看不到对方在指哪里。
func cursorMovedByOthers(curX, curY, injX, injY int, injected bool, sinceInject time.Duration) bool {
	if !injected {
		return true
	}
	if sinceInject < cursorForeignIdle {
		return false
	}
	dx, dy := curX-injX, curY-injY
	return dx > cursorForeignDistPx || dx < -cursorForeignDistPx || dy > cursorForeignDistPx || dy < -cursorForeignDistPx
}

// encodeCursorPNG 把系统给的指针图形转成 PNG。返回 nil 表示图形无效或太大。
func encodeCursorPNG(kind, w, h, pitch int, shape []byte) []byte {
	if kind == cursorShapeMono {
		h /= 2 // 单色指针上半是 AND 掩码,下半是 XOR 掩码
	}
	if w <= 0 || h <= 0 || pitch <= 0 || w > maxLocalCursorPx || h > maxLocalCursorPx {
		return nil
	}
	decode, need := map[int]func(*image.NRGBA, int, int, int, []byte){
		cursorShapeMono:   decodeMonoCursor,
		cursorShapeColor:  decodeColorCursor,
		cursorShapeMasked: decodeMaskedCursor,
	}[kind], pitch*h
	rowBytes := w * 4
	if kind == cursorShapeMono {
		need = pitch * h * 2
		rowBytes = (w + 7) / 8
	}
	if decode == nil || pitch < rowBytes || len(shape) < need {
		return nil
	}
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	decode(img, w, h, pitch, shape)
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil
	}
	return buf.Bytes()
}

func decodeColorCursor(img *image.NRGBA, w, h, pitch int, shape []byte) {
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			o := y*pitch + x*4
			img.SetNRGBA(x, y, color.NRGBA{R: shape[o+2], G: shape[o+1], B: shape[o], A: shape[o+3]})
		}
	}
}

// decodeMonoCursor 处理单色指针(典型是输入框里的「I」形)。
func decodeMonoCursor(img *image.NRGBA, w, h, pitch int, shape []byte) {
	inverted := make([]bool, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			bit := byte(0x80 >> uint(x&7))
			and := shape[y*pitch+x>>3]&bit != 0
			xor := shape[(y+h)*pitch+x>>3]&bit != 0
			switch {
			case and && xor:
				inverted[y*w+x] = true
			case !and && xor:
				img.SetNRGBA(x, y, color.NRGBA{R: 255, G: 255, B: 255, A: 255})
			case !and:
				img.SetNRGBA(x, y, color.NRGBA{A: 255})
			}
		}
	}
	outlineInverted(img, w, h, inverted)
}

// decodeMaskedCursor 处理带反色掩码的彩色指针:掩码为 0 直接取色,否则与屏幕反色。
func decodeMaskedCursor(img *image.NRGBA, w, h, pitch int, shape []byte) {
	inverted := make([]bool, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			o := y*pitch + x*4
			b, g, r, mask := shape[o], shape[o+1], shape[o+2], shape[o+3]
			if mask == 0 {
				img.SetNRGBA(x, y, color.NRGBA{R: r, G: g, B: b, A: 255})
			} else if r|g|b != 0 { // 与 0 反色等于透明
				inverted[y*w+x] = true
			}
		}
	}
	outlineInverted(img, w, h, inverted)
}

// outlineInverted 网页光标做不到「与底色反色」,改成黑色加白边,深浅背景上都看得见。
func outlineInverted(img *image.NRGBA, w, h int, inverted []bool) {
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if !inverted[y*w+x] {
				continue
			}
			img.SetNRGBA(x, y, color.NRGBA{A: 255})
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					nx, ny := x+dx, y+dy
					if nx < 0 || ny < 0 || nx >= w || ny >= h || inverted[ny*w+nx] || img.NRGBAAt(nx, ny).A != 0 {
						continue
					}
					img.SetNRGBA(nx, ny, color.NRGBA{R: 255, G: 255, B: 255, A: 255})
				}
			}
		}
	}
}
