//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework CoreImage -framework CoreGraphics -framework CoreMedia -framework CoreVideo -framework VideoToolbox -framework AudioToolbox -framework CoreAudio -framework ImageIO -framework ApplicationServices -framework ScreenCaptureKit -framework UniformTypeIdentifiers
#include <stdint.h>
#include <stdlib.h>

int sr_mac_supports_hevc(void);
int sr_mac_check_screen_perm(void);
int sr_mac_check_access_perm(void);
void sr_mac_request_screen_perm(void);
void sr_mac_request_access_perm(void);
char *sr_mac_list_displays_json(void);
char *sr_mac_list_modes_json(uint32_t displayID);
int sr_mac_set_display_mode(uint32_t displayID, int width, int height, int refreshHz, int hiDPI);
uint32_t sr_mac_create_virtual_display(int logW, int logH, int refreshHz, int hiDPI, int mirror, uint32_t origDispID);
void sr_mac_destroy_virtual_display(void);
int sr_mac_capture_start(uint32_t displayID, int fps, int maxMbps, int codec, int jpegQuality, int maxW, int maxH);
void sr_mac_capture_update(int fps, int maxMbps, int codec, int jpegQuality, int maxW, int maxH);
void sr_mac_capture_set_bitrate(int kbps);
void sr_mac_set_encoder_policy(int startMbpsCap, int keyIntervalSec);
void sr_mac_capture_force_keyframe(void);
void sr_mac_audio_set_enabled(int enabled);
void sr_mac_capture_stop(void);
void sr_mac_inject_mouse(uint32_t displayID, int kind, double nx, double ny, int button);
void sr_mac_inject_wheel(uint32_t displayID, double nx, double ny, int dx, int dy);
void sr_mac_inject_key(int keyCode, int isDown, uint64_t flags);
void sr_mac_inject_unicode(const char *utf8);
void sr_mac_release_all_inputs(void);
char *sr_mac_get_clipboard(void);
void sr_mac_set_clipboard(const char *utf8);
int sr_mac_can_lock(void);
int sr_mac_lock_screen(void);
int sr_mac_set_host_muted(int muted, int restoreSaved);
*/
import "C"
import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"unsafe"
)

var (
	macCapCbMu   sync.RWMutex
	macCapCb     func(nativeFrame)
	macAudioMu   sync.RWMutex
	macAudioEnc  *nativeOpusAudioEncoder
)

//export srMacOnAudioPCM
func srMacOnAudioPCM(sampleRate C.int, channels C.int, samples *C.float, totalFloats C.int) {
	if samples == nil || totalFloats <= 0 {
		return
	}
	macAudioMu.RLock()
	enc := macAudioEnc
	macAudioMu.RUnlock()
	if enc == nil {
		return
	}
	slice := unsafe.Slice((*float32)(unsafe.Pointer(samples)), int(totalFloats))
	enc.PushFloat32(int(sampleRate), int(channels), false, slice)
}

//export srMacOnEncodedFrame
func srMacOnEncodedFrame(codec C.int, isKey C.int, width C.int, height C.int, ptsUs C.uint64_t, data unsafe.Pointer, dataLen C.int) {
	if data == nil || dataLen <= 0 {
		return
	}
	macCapCbMu.RLock()
	cb := macCapCb
	macCapCbMu.RUnlock()
	if cb == nil {
		return
	}
	buf := C.GoBytes(data, dataLen)
	cb(nativeFrame{
		Codec:       uint8(codec),
		IsKey:       isKey != 0,
		Width:       int(width),
		Height:      int(height),
		TimestampUs: uint64(ptsUs),
		Data:        buf,
	})
}

type darwinRemoteDriver struct {
	mu      sync.Mutex
	curDisp uint32
	running bool
}

func newNativeRemoteDriver() nativeRemoteDriver {
	return &darwinRemoteDriver{}
}

func (d *darwinRemoteDriver) Platform() string   { return "macos" }
func (d *darwinRemoteDriver) SupportsH264() bool { return true }
func (d *darwinRemoteDriver) SupportsH265() bool { return C.sr_mac_supports_hevc() != 0 }

func (d *darwinRemoteDriver) StartAudio(onAudio func(nativeAudioFrame)) error {
	enc, err := newNativeOpusAudioEncoder(onAudio)
	if err != nil {
		return err
	}
	macAudioMu.Lock()
	macAudioEnc = enc
	macAudioMu.Unlock()
	C.sr_mac_audio_set_enabled(1)
	return nil
}

func (d *darwinRemoteDriver) StopAudio() {
	C.sr_mac_audio_set_enabled(0)
	macAudioMu.Lock()
	macAudioEnc = nil
	macAudioMu.Unlock()
}

func (d *darwinRemoteDriver) CheckPermissions() nativePermStatus {
	return nativePermStatus{
		ScreenRecording: C.sr_mac_check_screen_perm() != 0,
		Accessibility:   C.sr_mac_check_access_perm() != 0,
	}
}

func (d *darwinRemoteDriver) RequestPermission(kind string) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "accessibility", "access":
		C.sr_mac_request_access_perm()
	default:
		C.sr_mac_request_screen_perm()
	}
}

func parseMacDisplayID(id string) uint32 {
	id = strings.TrimSpace(id)
	if id == "" {
		return 0
	}
	v, err := strconv.ParseUint(id, 10, 32)
	if err != nil {
		return 0
	}
	return uint32(v)
}

func (d *darwinRemoteDriver) ListDisplays() []nativeDisplay {
	cStr := C.sr_mac_list_displays_json()
	if cStr == nil {
		return nil
	}
	defer C.free(unsafe.Pointer(cStr))
	var out []nativeDisplay
	_ = json.Unmarshal([]byte(C.GoString(cStr)), &out)
	return out
}

func (d *darwinRemoteDriver) ListDisplayModes(displayID string) []nativeDisplayMode {
	cStr := C.sr_mac_list_modes_json(C.uint32_t(parseMacDisplayID(displayID)))
	if cStr == nil {
		return nil
	}
	defer C.free(unsafe.Pointer(cStr))
	var out []nativeDisplayMode
	_ = json.Unmarshal([]byte(C.GoString(cStr)), &out)
	return out
}

func (d *darwinRemoteDriver) SetDisplayMode(displayID string, width, height, refreshHz int, hiDPI bool) error {
	hi := 0
	if hiDPI {
		hi = 1
	}
	rc := C.sr_mac_set_display_mode(C.uint32_t(parseMacDisplayID(displayID)), C.int(width), C.int(height), C.int(refreshHz), C.int(hi))
	if rc != 0 {
		return fmt.Errorf("切换显示器分辨率失败 (code=%d)", int(rc))
	}
	return nil
}

func (d *darwinRemoteDriver) CreateVirtualDisplay(logW, logH, refreshHz int, hiDPI, mirror bool, origDispID string) (string, error) {
	hi := 0
	if hiDPI {
		hi = 1
	}
	mir := 0
	if mirror {
		mir = 1
	}
	orig := parseMacDisplayID(origDispID)
	vid := uint32(C.sr_mac_create_virtual_display(C.int(logW), C.int(logH), C.int(refreshHz), C.int(hi), C.int(mir), C.uint32_t(orig)))
	if vid == 0 {
		return "", fmt.Errorf("当前 macOS 系统未能创建原生 Retina 虚拟屏")
	}
	return strconv.FormatUint(uint64(vid), 10), nil
}

func (d *darwinRemoteDriver) DestroyVirtualDisplay() error {
	C.sr_mac_destroy_virtual_display()
	return nil
}

func (d *darwinRemoteDriver) StartCapture(cfg nativeCaptureConfig, onFrame func(nativeFrame)) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	did := parseMacDisplayID(cfg.DisplayID)
	codec := 1
	if strings.EqualFold(cfg.Codec, "jpeg") {
		codec = 2
	} else if strings.EqualFold(cfg.Codec, "h265") || strings.EqualFold(cfg.Codec, "hevc") {
		codec = 4
	}
	fps := cfg.FPS
	if fps <= 0 {
		fps = 60
	}
	mbps := cfg.MaxMbps
	if mbps <= 0 {
		mbps = 28
	}
	q := cfg.Quality
	if q <= 0 {
		q = 84
	}
	maxW, maxH := cfg.MaxWidth, cfg.MaxHeight
	if maxW <= 0 {
		maxW = 3840
	}
	if maxH <= 0 {
		maxH = 2160
	}

	macCapCbMu.Lock()
	macCapCb = onFrame
	macCapCbMu.Unlock()

	// 起步码率上限与关键帧间隔以 Go 侧常量为唯一来源，每次开始采集前下发给 VideoToolbox 编码器。
	C.sr_mac_set_encoder_policy(C.int(remoteStartMbpsCap), C.int(remoteKeyFrameIntervalSec))
	rc := C.sr_mac_capture_start(C.uint32_t(did), C.int(fps), C.int(mbps), C.int(codec), C.int(q), C.int(maxW), C.int(maxH))
	if rc != 0 {
		macCapCbMu.Lock()
		macCapCb = nil
		macCapCbMu.Unlock()
		if C.sr_mac_check_screen_perm() == 0 {
			return fmt.Errorf("对方 Mac 未授予「灵域」屏幕录制权限 (code=%d)，请在对方「系统设置 → 隐私与安全性 → 屏幕与系统录音」中勾选「灵域」", int(rc))
		}
		if rc == -4 {
			return fmt.Errorf("对方 Mac 屏幕采集服务响应超时 (code=%d)，可能处于锁屏、显示器休眠或系统繁忙，请稍后重试", int(rc))
		}
		return fmt.Errorf("对方 Mac 屏幕采集启动失败 (code=%d)，权限正常，可能处于锁屏或显示器休眠，请唤醒对方屏幕后重试", int(rc))
	}
	d.curDisp = did
	d.running = true
	return nil
}

func (d *darwinRemoteDriver) UpdateCapture(cfg nativeCaptureConfig) error {
	d.mu.Lock()
	wasRunning := d.running
	oldDisp := d.curDisp
	d.mu.Unlock()
	if !wasRunning {
		return nil
	}
	newDisp := parseMacDisplayID(cfg.DisplayID)
	if newDisp != 0 && newDisp != oldDisp {
		macCapCbMu.RLock()
		cb := macCapCb
		macCapCbMu.RUnlock()
		return d.StartCapture(cfg, cb)
	}
	codec := 1
	if strings.EqualFold(cfg.Codec, "jpeg") {
		codec = 2
	} else if strings.EqualFold(cfg.Codec, "h265") || strings.EqualFold(cfg.Codec, "hevc") {
		codec = 4
	}
	C.sr_mac_capture_update(C.int(cfg.FPS), C.int(cfg.MaxMbps), C.int(codec), C.int(cfg.Quality), C.int(cfg.MaxWidth), C.int(cfg.MaxHeight))
	return nil
}

func (d *darwinRemoteDriver) SetBitrateKbps(kbps int) {
	d.mu.Lock()
	running := d.running
	d.mu.Unlock()
	if !running {
		return
	}
	C.sr_mac_capture_set_bitrate(C.int(kbps))
}

func (d *darwinRemoteDriver) ForceKeyFrame() {
	C.sr_mac_capture_force_keyframe()
}

func (d *darwinRemoteDriver) StopCapture() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.running {
		return
	}
	d.running = false
	C.sr_mac_capture_stop()
	macCapCbMu.Lock()
	macCapCb = nil
	macCapCbMu.Unlock()
}

func (d *darwinRemoteDriver) InjectMouse(displayID string, ev nativeMouseEvent) {
	kind := 0
	switch ev.Kind {
	case "down":
		kind = 1
	case "up":
		kind = 2
	}
	C.sr_mac_inject_mouse(C.uint32_t(parseMacDisplayID(displayID)), C.int(kind), C.double(ev.NX), C.double(ev.NY), C.int(ev.Button))
}

func (d *darwinRemoteDriver) InjectWheel(displayID string, ev nativeWheelEvent) {
	C.sr_mac_inject_wheel(C.uint32_t(parseMacDisplayID(displayID)), C.double(ev.NX), C.double(ev.NY), C.int(ev.DX), C.int(ev.DY))
}

// W3C KeyboardEvent.code -> macOS Carbon virtual keycode (HIToolbox/Events.h)
var macKeyCodeMap = map[string]int{
	"KeyA": 0x00, "KeyS": 0x01, "KeyD": 0x02, "KeyF": 0x03, "KeyH": 0x04, "KeyG": 0x05,
	"KeyZ": 0x06, "KeyX": 0x07, "KeyC": 0x08, "KeyV": 0x09, "KeyB": 0x0B, "KeyQ": 0x0C,
	"KeyW": 0x0D, "KeyE": 0x0E, "KeyR": 0x0F, "KeyY": 0x10, "KeyT": 0x11,
	"Digit1": 0x12, "Digit2": 0x13, "Digit3": 0x14, "Digit4": 0x15, "Digit6": 0x16,
	"Digit5": 0x17, "Equal": 0x18, "Digit9": 0x19, "Digit7": 0x1A, "Minus": 0x1B,
	"Digit8": 0x1C, "Digit0": 0x1D, "BracketRight": 0x1E, "KeyO": 0x1F, "KeyU": 0x20,
	"BracketLeft": 0x21, "KeyI": 0x22, "KeyP": 0x23, "Enter": 0x24, "KeyL": 0x25,
	"KeyJ": 0x26, "Quote": 0x27, "KeyK": 0x28, "Semicolon": 0x29, "Backslash": 0x2A,
	"Comma": 0x2B, "Slash": 0x2C, "KeyN": 0x2D, "KeyM": 0x2E, "Period": 0x2F,
	"Tab": 0x30, "Space": 0x31, "Backquote": 0x32, "Backspace": 0x33, "Escape": 0x35,
	"MetaRight": 0x36, "MetaLeft": 0x37, "ShiftLeft": 0x38, "CapsLock": 0x39,
	"AltLeft": 0x3A, "ControlLeft": 0x3B, "ShiftRight": 0x3C, "AltRight": 0x3D, "ControlRight": 0x3E,
	"F1": 0x7A, "F2": 0x78, "F3": 0x63, "F4": 0x76, "F5": 0x60, "F6": 0x61,
	"F7": 0x62, "F8": 0x64, "F9": 0x65, "F10": 0x6D, "F11": 0x67, "F12": 0x6F,
	"Home": 0x73, "PageUp": 0x74, "Delete": 0x75, "End": 0x77, "PageDown": 0x79,
	"ArrowLeft": 0x7B, "ArrowRight": 0x7C, "ArrowDown": 0x7D, "ArrowUp": 0x7E,
	"Numpad0": 0x52, "Numpad1": 0x53, "Numpad2": 0x54, "Numpad3": 0x55, "Numpad4": 0x56,
	"Numpad5": 0x57, "Numpad6": 0x58, "Numpad7": 0x59, "Numpad8": 0x5B, "Numpad9": 0x5C,
	"NumpadEnter": 0x4C, "NumpadDecimal": 0x41, "NumpadAdd": 0x45, "NumpadSubtract": 0x4E,
	"NumpadMultiply": 0x43, "NumpadDivide": 0x4B,
}

func (d *darwinRemoteDriver) InjectKey(ev nativeKeyEvent) {
	kc, ok := macKeyCodeMap[ev.Code]
	if !ok {
		if ev.Kind == "down" && len([]rune(ev.Key)) == 1 {
			d.InjectText(ev.Key)
		}
		return
	}
	var flags uint64
	if ev.Shift {
		flags |= 0x20000 // kCGEventFlagMaskShift
	}
	if ev.Ctrl {
		flags |= 0x40000 // kCGEventFlagMaskControl
	}
	if ev.Alt {
		flags |= 0x80000 // kCGEventFlagMaskAlternate
	}
	if ev.Meta {
		flags |= 0x100000 // kCGEventFlagMaskCommand
	}
	down := 0
	if ev.Kind == "down" {
		down = 1
	}
	C.sr_mac_inject_key(C.int(kc), C.int(down), C.uint64_t(flags))
}

func (d *darwinRemoteDriver) InjectText(text string) {
	if text == "" {
		return
	}
	cStr := C.CString(text)
	defer C.free(unsafe.Pointer(cStr))
	C.sr_mac_inject_unicode(cStr)
}

func (d *darwinRemoteDriver) ReleaseAllInputs() {
	C.sr_mac_release_all_inputs()
}

var darwinClipMu sync.Mutex

func readLocalSystemClipboard() string {
	darwinClipMu.Lock()
	defer darwinClipMu.Unlock()
	cStr := C.sr_mac_get_clipboard()
	if cStr == nil {
		return ""
	}
	defer C.free(unsafe.Pointer(cStr))
	return C.GoString(cStr)
}

func writeLocalSystemClipboard(text string) {
	darwinClipMu.Lock()
	defer darwinClipMu.Unlock()
	cStr := C.CString(text)
	defer C.free(unsafe.Pointer(cStr))
	C.sr_mac_set_clipboard(cStr)
}

func (d *darwinRemoteDriver) GetClipboard() string {
	return readLocalSystemClipboard()
}

func (d *darwinRemoteDriver) SetClipboard(text string) {
	writeLocalSystemClipboard(text)
}

func (d *darwinRemoteDriver) CanLockScreen() bool { return C.sr_mac_can_lock() != 0 }

func (d *darwinRemoteDriver) LockScreen() error {
	if rc := C.sr_mac_lock_screen(); rc != 0 {
		return fmt.Errorf("macOS 锁屏失败 (code=%d)", int(rc))
	}
	return nil
}

func (d *darwinRemoteDriver) SetHostMuted(muted bool) error {
	v := 0
	if muted {
		v = 1
	}
	if rc := C.sr_mac_set_host_muted(C.int(v), 0); rc != 0 {
		return fmt.Errorf("macOS 外放静音控制失败 (code=%d)", int(rc))
	}
	return nil
}

func (d *darwinRemoteDriver) RestoreHostMute() error {
	if rc := C.sr_mac_set_host_muted(0, 1); rc != 0 {
		return fmt.Errorf("macOS 外放静音恢复失败 (code=%d)", int(rc))
	}
	return nil
}
