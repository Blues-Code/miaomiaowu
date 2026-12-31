//go:build windows

package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/jpeg"
	"log"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

var (
	modUser32Rem   = syscall.NewLazyDLL("user32.dll")
	modGdi32Rem    = syscall.NewLazyDLL("gdi32.dll")
	modKernel32Rem = syscall.NewLazyDLL("kernel32.dll")
	modWinmmRem    = syscall.NewLazyDLL("winmm.dll")

	procTimeBeginPeriod = modWinmmRem.NewProc("timeBeginPeriod")
	procTimeEndPeriod   = modWinmmRem.NewProc("timeEndPeriod")

	procSetProcessDpiAwarenessCtx = modUser32Rem.NewProc("SetProcessDpiAwarenessContext")
	procEnumDisplayMonitors       = modUser32Rem.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoWRem        = modUser32Rem.NewProc("GetMonitorInfoW")
	procEnumDisplaySettingsW      = modUser32Rem.NewProc("EnumDisplaySettingsW")
	procChangeDisplaySettingsExW  = modUser32Rem.NewProc("ChangeDisplaySettingsExW")
	procGetDC                     = modUser32Rem.NewProc("GetDC")
	procReleaseDC                 = modUser32Rem.NewProc("ReleaseDC")
	procGetSystemMetrics          = modUser32Rem.NewProc("GetSystemMetrics")
	procSendInput                 = modUser32Rem.NewProc("SendInput")
	procMapVirtualKeyW            = modUser32Rem.NewProc("MapVirtualKeyW")
	procGetCursorInfo             = modUser32Rem.NewProc("GetCursorInfo")
	procDrawIconEx                = modUser32Rem.NewProc("DrawIconEx")
	procGetIconInfo               = modUser32Rem.NewProc("GetIconInfo")
	procOpenClipboard             = modUser32Rem.NewProc("OpenClipboard")
	procCloseClipboard            = modUser32Rem.NewProc("CloseClipboard")
	procEmptyClipboard            = modUser32Rem.NewProc("EmptyClipboard")
	procGetClipboardData          = modUser32Rem.NewProc("GetClipboardData")
	procSetClipboardData          = modUser32Rem.NewProc("SetClipboardData")
	procLockWorkStation           = modUser32Rem.NewProc("LockWorkStation")

	procCreateCompatibleDC = modGdi32Rem.NewProc("CreateCompatibleDC")
	procDeleteDC           = modGdi32Rem.NewProc("DeleteDC")
	procSelectObject       = modGdi32Rem.NewProc("SelectObject")
	procDeleteObject       = modGdi32Rem.NewProc("DeleteObject")
	procCreateDIBSection   = modGdi32Rem.NewProc("CreateDIBSection")
	procBitBlt             = modGdi32Rem.NewProc("BitBlt")

	procGlobalAlloc  = modKernel32Rem.NewProc("GlobalAlloc")
	procGlobalFree   = modKernel32Rem.NewProc("GlobalFree")
	procGlobalSize   = modKernel32Rem.NewProc("GlobalSize")
	procGlobalLock   = modKernel32Rem.NewProc("GlobalLock")
	procGlobalUnlock = modKernel32Rem.NewProc("GlobalUnlock")

	winDpiOnce sync.Once
)

func ensureWinDPIAwareness() {
	winDpiOnce.Do(func() {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
		_ = procSetProcessDpiAwarenessCtx.Find()
		if procSetProcessDpiAwarenessCtx.Find() == nil {
			procSetProcessDpiAwarenessCtx.Call(^uintptr(3))
		}
	})
}

type winRECT struct {
	Left, Top, Right, Bottom int32
}

type winMONITORINFOEXW struct {
	CbSize    uint32
	RcMonitor winRECT
	RcWork    winRECT
	DwFlags   uint32
	SzDevice  [32]uint16
}

type winDEVMODEW struct {
	DmDeviceName       [32]uint16
	DmSpecVersion      uint16
	DmDriverVersion    uint16
	DmSize             uint16
	DmDriverExtra      uint16
	DmFields           uint32
	DmPositionX        int32
	DmPositionY        int32
	DmDisplayOrientation uint32
	DmDisplayFixedOutput uint32
	DmColor            int16
	DmDuplex           int16
	DmYResolution      int16
	DmTTOption         int16
	DmCollate          int16
	DmFormName         [32]uint16
	DmLogPixels        uint16
	DmBitsPerPel       uint32
	DmPelsWidth        uint32
	DmPelsHeight       uint32
	DmDisplayFlags     uint32
	DmDisplayFrequency uint32
	DmICMMethod        uint32
	DmICMIntent        uint32
	DmMediaType        uint32
	DmDitherType       uint32
	DmReserved1        uint32
	DmReserved2        uint32
	DmPanningWidth     uint32
	DmPanningHeight    uint32
}

type winBITMAPINFOHEADER struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type winBITMAPINFO struct {
	BmiHeader winBITMAPINFOHEADER
	BmiColors [1]uint32
}

type winPOINT struct {
	X, Y int32
}

type winCURSORINFO struct {
	CbSize      uint32
	Flags       uint32
	HCursor     uintptr
	PtScreenPos winPOINT
}

type winICONINFO struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

// Win32 INPUT struct on amd64: 4 bytes type + 4 bytes padding + 32 bytes union = 40 bytes
type winMouseInput struct {
	Type        uint32
	_           uint32
	Dx          int32
	Dy          int32
	MouseData   uint32
	DwFlags     uint32
	Time        uint32
	_           uint32
	DwExtraInfo uintptr
}

type winKeyInput struct {
	Type        uint32
	_           uint32
	WVk         uint16
	WScan       uint16
	DwFlags     uint32
	Time        uint32
	_           uint32
	DwExtraInfo uintptr
	_pad        [8]byte
}

type winRemoteDriver struct {
	mu                sync.Mutex
	stopCh            chan struct{}
	doneCh            chan struct{}
	forceKeyCh        chan struct{}
	cfg               nativeCaptureConfig
	targetBitrateKbps int
	onFrame           func(nativeFrame)
	running           bool
	h264Unavailable   atomic.Bool
	h265ProbeOnce     sync.Once
	h265Supported     bool
	h265Unavailable   atomic.Bool
	audio             winWASAPILoopback
	monitorsMu        sync.RWMutex
	monDevNames       map[string]string // displayID -> \\.\DISPLAY1
	cachedDisplays    []nativeDisplay
	inputMu           sync.Mutex
	mouseDownMask     uint32
	heldKeys          map[string]struct{}
	cursor            winCursor
}

func newNativeRemoteDriver() nativeRemoteDriver {
	ensureWinDPIAwareness()
	return &winRemoteDriver{
		monDevNames: map[string]string{},
		heldKeys:    map[string]struct{}{},
	}
}

func (d *winRemoteDriver) Platform() string   { return "windows" }
func (d *winRemoteDriver) SupportsH264() bool { return !d.h264Unavailable.Load() }
func (d *winRemoteDriver) SupportsH265() bool {
	if d.h265Unavailable.Load() {
		return false
	}
	d.h265ProbeOnce.Do(func() {
		d.h265Supported = probeWinMFHardwareHEVC()
	})
	return d.h265Supported
}

func (d *winRemoteDriver) CanLockScreen() bool { return procLockWorkStation.Find() == nil }

func (d *winRemoteDriver) LockScreen() error {
	if err := procLockWorkStation.Find(); err != nil {
		return fmt.Errorf("LockWorkStation 不可用: %w", err)
	}
	r, _, _ := procLockWorkStation.Call()
	if r == 0 {
		return fmt.Errorf("Windows 锁屏调用失败")
	}
	return nil
}

func (d *winRemoteDriver) SetHostMuted(muted bool) error {
	return winSetSystemMute(muted, false)
}

func (d *winRemoteDriver) RestoreHostMute() error {
	return winSetSystemMute(false, true)
}

func (d *winRemoteDriver) StartAudio(onAudio func(nativeAudioFrame)) error {
	return d.audio.Start(onAudio)
}

func (d *winRemoteDriver) StopAudio() {
	d.audio.Stop()
}

func (d *winRemoteDriver) CheckPermissions() nativePermStatus {
	return nativePermStatus{ScreenRecording: true, Accessibility: true}
}

func (d *winRemoteDriver) RequestPermission(string) {}

// Single package-level callback prevents exhausting Go's permanent 2,000-slot syscall.NewCallback table!
var (
	winEnumMonMu     sync.Mutex
	winEnumMonList   []nativeDisplay
	winEnumMonDevMap map[string]string
	winEnumMonIdx    int
	winEnumMonCB     = syscall.NewCallback(winEnumMonitorsProc)
)

func winEnumMonitorsProc(hMon uintptr, _ uintptr, _ uintptr, _ uintptr) uintptr {
	winEnumMonIdx++
	var mi winMONITORINFOEXW
	mi.CbSize = uint32(unsafe.Sizeof(mi))
	ret, _, _ := procGetMonitorInfoWRem.Call(hMon, uintptr(unsafe.Pointer(&mi)))
	if ret == 0 {
		return 1
	}
	devName := syscall.UTF16ToString(mi.SzDevice[:])
	id := strconv.Itoa(winEnumMonIdx)
	winEnumMonDevMap[id] = devName

	w := int(mi.RcMonitor.Right - mi.RcMonitor.Left)
	h := int(mi.RcMonitor.Bottom - mi.RcMonitor.Top)
	hz := 60
	var dm winDEVMODEW
	dm.DmSize = uint16(unsafe.Sizeof(dm))
	const enumCurrentSettings = ^uintptr(0) // (DWORD)-1
	if r2, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(&mi.SzDevice[0])), enumCurrentSettings, uintptr(unsafe.Pointer(&dm))); r2 != 0 {
		if dm.DmPelsWidth > 0 && dm.DmPelsHeight > 0 {
			w = int(dm.DmPelsWidth)
			h = int(dm.DmPelsHeight)
		}
		if dm.DmDisplayFrequency >= 24 && dm.DmDisplayFrequency <= 360 {
			hz = int(dm.DmDisplayFrequency)
		}
	}
	isPrimary := (mi.DwFlags & 1) != 0
	label := fmt.Sprintf("显示器 %d", winEnumMonIdx)
	if isPrimary {
		label = fmt.Sprintf("主显示器 (%d)", winEnumMonIdx)
	}
	winEnumMonList = append(winEnumMonList, nativeDisplay{
		ID:        id,
		Name:      label,
		Width:     w,
		Height:    h,
		LogWidth:  int(mi.RcMonitor.Right - mi.RcMonitor.Left),
		LogHeight: int(mi.RcMonitor.Bottom - mi.RcMonitor.Top),
		Scale:     1.0,
		RefreshHz: hz,
		IsPrimary: isPrimary,
		IsVirtual: false,
		X:         int(mi.RcMonitor.Left),
		Y:         int(mi.RcMonitor.Top),
	})
	return 1
}

func (d *winRemoteDriver) ListDisplays() []nativeDisplay {
	ensureWinDPIAwareness()
	winEnumMonMu.Lock()
	winEnumMonList = nil
	winEnumMonDevMap = map[string]string{}
	winEnumMonIdx = 0
	procEnumDisplayMonitors.Call(0, 0, winEnumMonCB, 0)
	list := append([]nativeDisplay(nil), winEnumMonList...)
	devMap := winEnumMonDevMap
	winEnumMonList = nil
	winEnumMonDevMap = nil
	winEnumMonMu.Unlock()

	d.monitorsMu.Lock()
	d.monDevNames = devMap
	d.cachedDisplays = list
	d.monitorsMu.Unlock()
	return list
}

func (d *winRemoteDriver) resolveCachedDisplay(displayID string) nativeDisplay {
	d.monitorsMu.RLock()
	list := d.cachedDisplays
	d.monitorsMu.RUnlock()
	if len(list) == 0 {
		list = d.ListDisplays()
	}
	for _, disp := range list {
		if disp.ID == displayID {
			return disp
		}
	}
	for _, disp := range list {
		if disp.IsPrimary {
			return disp
		}
	}
	if len(list) > 0 {
		return list[0]
	}
	return nativeDisplay{ID: "1", Width: 1920, Height: 1080, LogWidth: 1920, LogHeight: 1080}
}

func (d *winRemoteDriver) deviceNameForID(displayID string) string {
	d.monitorsMu.RLock()
	name := d.monDevNames[displayID]
	d.monitorsMu.RUnlock()
	if name == "" {
		d.ListDisplays()
		d.monitorsMu.RLock()
		name = d.monDevNames[displayID]
		if name == "" {
			name = d.monDevNames["1"]
		}
		d.monitorsMu.RUnlock()
	}
	return name
}

func (d *winRemoteDriver) ListDisplayModes(displayID string) []nativeDisplayMode {
	devName := d.deviceNameForID(displayID)
	if devName == "" {
		return nil
	}
	devUTF16, _ := syscall.UTF16PtrFromString(devName)
	seen := map[string]bool{}
	var modes []nativeDisplayMode
	for i := uintptr(0); i < 512; i++ {
		var dm winDEVMODEW
		dm.DmSize = uint16(unsafe.Sizeof(dm))
		ret, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(devUTF16)), i, uintptr(unsafe.Pointer(&dm)))
		if ret == 0 {
			break
		}
		if dm.DmBitsPerPel != 32 || dm.DmPelsWidth < 800 || dm.DmPelsHeight < 600 {
			continue
		}
		hz := int(dm.DmDisplayFrequency)
		if hz < 24 {
			hz = 60
		}
		key := fmt.Sprintf("%dx%d@%d", dm.DmPelsWidth, dm.DmPelsHeight, hz)
		if seen[key] {
			continue
		}
		seen[key] = true
		modes = append(modes, nativeDisplayMode{
			Width:     int(dm.DmPelsWidth),
			Height:    int(dm.DmPelsHeight),
			RefreshHz: hz,
			HiDPI:     false,
		})
	}
	return modes
}

func (d *winRemoteDriver) SetDisplayMode(displayID string, width, height, refreshHz int, _ bool) error {
	devName := d.deviceNameForID(displayID)
	if devName == "" {
		return fmt.Errorf("未找到显示器 %s", displayID)
	}
	devUTF16, _ := syscall.UTF16PtrFromString(devName)
	var dm winDEVMODEW
	dm.DmSize = uint16(unsafe.Sizeof(dm))
	const (
		dmPelsWidth        = 0x00080000
		dmPelsHeight       = 0x00100000
		dmDisplayFrequency = 0x00400000
	)
	dm.DmPelsWidth = uint32(width)
	dm.DmPelsHeight = uint32(height)
	dm.DmFields = dmPelsWidth | dmPelsHeight
	if refreshHz >= 24 && refreshHz <= 360 {
		dm.DmDisplayFrequency = uint32(refreshHz)
		dm.DmFields |= dmDisplayFrequency
	}
	// Use flags=0 (dynamic temporary mode change) so a crash/reboot never strands the host
	// at a temporary remote viewer resolution.
	rc, _, _ := procChangeDisplaySettingsExW.Call(
		uintptr(unsafe.Pointer(devUTF16)),
		uintptr(unsafe.Pointer(&dm)),
		0,
		0,
		0,
	)
	if rc != 0 && (dm.DmFields&dmDisplayFrequency) != 0 {
		// Retry without exact refresh rate in case the monitor reports fractional Hz (e.g. 59 vs 60)
		dm.DmFields &^= dmDisplayFrequency
		dm.DmDisplayFrequency = 0
		rc, _, _ = procChangeDisplaySettingsExW.Call(
			uintptr(unsafe.Pointer(devUTF16)),
			uintptr(unsafe.Pointer(&dm)),
			0,
			0,
			0,
		)
	}
	if rc != 0 {
		return fmt.Errorf("切换 Windows 显示器分辨率失败 (code=%d)", int(rc))
	}
	// Refresh cached display bounds immediately so mouse mapping reflects the new resolution
	d.ListDisplays()
	return nil
}

func (d *winRemoteDriver) CreateVirtualDisplay(int, int, int, bool, bool, string) (string, error) {
	return "", fmt.Errorf("Windows 端当前优先支持物理分辨率切换，虚拟扩展屏需安装 IDD 驱动")
}

func (d *winRemoteDriver) DestroyVirtualDisplay() error { return nil }

func (d *winRemoteDriver) StartCapture(cfg nativeCaptureConfig, onFrame func(nativeFrame)) error {
	d.StopCapture()
	d.mu.Lock()
	if cfg.FPS <= 0 {
		cfg.FPS = 60
	}
	if cfg.MaxMbps <= 0 {
		cfg.MaxMbps = 24
	}
	if cfg.Quality <= 0 {
		cfg.Quality = 84
	}
	if cfg.Codec == "" {
		cfg.Codec = "h264"
	}
	d.cfg = cfg
	// 起步码率不超过 remoteStartMbpsCap，之后跟随 GCC 估计上调（见 native_remote_encoder_policy.go）。
	d.targetBitrateKbps = remoteStartBitrateKbps(cfg.MaxMbps)
	d.onFrame = onFrame
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	forceKeyCh := make(chan struct{}, 2)
	d.stopCh = stopCh
	d.doneCh = doneCh
	d.forceKeyCh = forceKeyCh
	d.running = true
	d.mu.Unlock()

	go d.captureLoop(stopCh, doneCh, forceKeyCh)
	return nil
}

func (d *winRemoteDriver) UpdateCapture(cfg nativeCaptureConfig) error {
	d.mu.Lock()
	if cfg.FPS > 0 {
		d.cfg.FPS = cfg.FPS
	}
	if cfg.MaxMbps > 0 {
		d.cfg.MaxMbps = cfg.MaxMbps
		// 改上限只压低超限部分，不把编码器直接拉到满码率。
		d.targetBitrateKbps = remoteCappedBitrateKbps(d.targetBitrateKbps, cfg.MaxMbps)
	}
	if cfg.Codec == "h264" || cfg.Codec == "h265" || cfg.Codec == "jpeg" {
		d.cfg.Codec = cfg.Codec
	}
	if cfg.Quality >= 45 && cfg.Quality <= 95 {
		d.cfg.Quality = cfg.Quality
	}
	if cfg.MaxWidth > 0 && cfg.MaxHeight > 0 {
		d.cfg.MaxWidth = cfg.MaxWidth
		d.cfg.MaxHeight = cfg.MaxHeight
	}
	if cfg.DisplayID != "" && cfg.DisplayID != d.cfg.DisplayID {
		d.cfg.DisplayID = cfg.DisplayID
	}
	fk := d.forceKeyCh
	d.mu.Unlock()
	if fk != nil {
		select {
		case fk <- struct{}{}:
		default:
		}
	}
	return nil
}

func (d *winRemoteDriver) SetBitrateKbps(kbps int) {
	if kbps <= 0 {
		return
	}
	if kbps < 1000 {
		kbps = 1000
	}
	kbps = min(kbps, remoteMaxBitrateKbps)
	d.mu.Lock()
	d.targetBitrateKbps = kbps
	d.mu.Unlock()
}

func (d *winRemoteDriver) ForceKeyFrame() {
	d.mu.Lock()
	fk := d.forceKeyCh
	d.mu.Unlock()
	if fk != nil {
		select {
		case fk <- struct{}{}:
		default:
		}
	}
}

func (d *winRemoteDriver) StopCapture() {
	d.mu.Lock()
	if !d.running {
		d.mu.Unlock()
		return
	}
	d.running = false
	ch := d.stopCh
	done := d.doneCh
	d.stopCh = nil
	d.doneCh = nil
	d.forceKeyCh = nil
	d.mu.Unlock()
	if ch != nil {
		close(ch)
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	}
}

func (d *winRemoteDriver) resolveActiveDisplay(displayID string) nativeDisplay {
	list := d.ListDisplays()
	for _, disp := range list {
		if disp.ID == displayID {
			return disp
		}
	}
	for _, disp := range list {
		if disp.IsPrimary {
			return disp
		}
	}
	if len(list) > 0 {
		return list[0]
	}
	return nativeDisplay{ID: "1", Width: 1920, Height: 1080, LogWidth: 1920, LogHeight: 1080}
}

func (d *winRemoteDriver) captureLoop(stopCh <-chan struct{}, doneCh chan struct{}, forceKeyCh <-chan struct{}) {
	defer close(doneCh)
	// Request 1ms Windows OS timer granularity during active streaming so sleepFrame and
	// Async MFT polling do not suffer Windows's default 15.6ms timer jitter (caps FPS to ~30fps).
	if procTimeBeginPeriod.Find() == nil {
		procTimeBeginPeriod.Call(1)
		if procTimeEndPeriod.Find() == nil {
			defer procTimeEndPeriod.Call(1)
		}
	}
	// Pin capture thread to a single OS thread for COM (DXGI + Media Foundation MFT) affinity
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	coHR, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	if hrSucceeded(coHR) {
		defer procCoUninitialize.Call()
	}

	const (
		srccopy    = 0x00CC0020
		captureblt = 0x40000000
		dibRGB     = 0
		tileSize   = 128
	)

	var (
		// Tier 1: DXGI 1.2 Desktop Duplication GPU capture
		dxgiCap       *winDXGICapturer
		dxgiRetryAt   time.Time
		dxgiDevName   string
		dxgiLoggedErr bool

		// Tier 1/2: Windows Media Foundation H.265/H.264 encoder (GPU Hardware MFT -> Inbox Sync MFT)
		mfEnc           *winMFH264Encoder
		mfW, mfH        int
		mfFPS           int
		mfIsHEVC        bool
		allowHWMFT      = true
		allowHEVCMFT    = true
		mfFailed        bool
		hevcErrStreak   int
		hwH264ErrStreak int
		swH264ErrStreak int
		nv12Buf         []byte
		hasLastNV12     bool

		// Tier 3 Fallback: Win32 GDI BitBlt + Tile-JPEG
		hdcScreen uintptr
		hdcMem    uintptr
		hBitmap   uintptr
		oldObj    uintptr
		bitsPtr   uintptr
		allocW    int
		allocH    int
		prevBGRA  []byte
		rgbaImg   *image.RGBA
		tileImg   *image.RGBA
		tileBuf   bytes.Buffer
		batchBuf  bytes.Buffer
	)

	cleanupGDI := func() {
		if hdcMem != 0 && oldObj != 0 {
			procSelectObject.Call(hdcMem, oldObj)
			oldObj = 0
		}
		if hBitmap != 0 {
			procDeleteObject.Call(hBitmap)
			hBitmap = 0
		}
		if hdcMem != 0 {
			procDeleteDC.Call(hdcMem)
			hdcMem = 0
		}
		if hdcScreen != 0 {
			procReleaseDC.Call(0, hdcScreen)
			hdcScreen = 0
		}
		bitsPtr = 0
		allocW, allocH = 0, 0
		prevBGRA = nil
	}
	cleanupMF := func() {
		if mfEnc != nil {
			mfEnc.Close()
			mfEnc = nil
		}
		mfW, mfH, mfFPS = 0, 0, 0
	}
	cleanupDXGI := func() {
		if dxgiCap != nil {
			dxgiCap.Close()
			dxgiCap = nil
		}
		dxgiDevName = ""
	}
	defer func() {
		cleanupMF()
		cleanupDXGI()
		cleanupGDI()
	}()

	recoverMFError := func(wasHEVC, wasHW bool, rw, rh, rfps, rbps int, nv12 []byte) ([][]byte, []bool, error) {
		cleanupMF()
		if wasHEVC {
			hevcErrStreak++
			// Allow 1 transient GPU TDR/sleep recreation before blacklisting HEVC
			if hevcErrStreak == 1 && allowHWMFT {
				if retryEnc, rerr := newWinMFVideoEncoder(true, rw, rh, rfps, rbps, true); rerr == nil {
					mfEnc = retryEnc
					mfW, mfH, mfFPS, mfIsHEVC = rw, rh, rfps, true
					if pkts, keys, eerr := mfEnc.EncodeNV12(nv12, true, stopCh); eerr == nil {
						return pkts, keys, nil
					}
					cleanupMF()
				}
			}
			allowHEVCMFT = false
			d.h265Unavailable.Store(true)
			if allowHWMFT {
				if retryEnc, rerr := newWinMFVideoEncoder(false, rw, rh, rfps, rbps, true); rerr == nil {
					mfEnc = retryEnc
					mfW, mfH, mfFPS, mfIsHEVC = rw, rh, rfps, false
					if pkts, keys, eerr := mfEnc.EncodeNV12(nv12, true, stopCh); eerr == nil {
						return pkts, keys, nil
					}
					cleanupMF()
					allowHWMFT = false
				} else {
					allowHWMFT = false
				}
			}
			if retryEnc, rerr := newWinMFVideoEncoder(false, rw, rh, rfps, rbps, false); rerr == nil {
				mfEnc = retryEnc
				mfW, mfH, mfFPS, mfIsHEVC = rw, rh, rfps, false
				if pkts, keys, eerr := mfEnc.EncodeNV12(nv12, true, stopCh); eerr == nil {
					return pkts, keys, nil
				}
				cleanupMF()
			}
			return nil, nil, fmt.Errorf("HEVC/H.264 回退均失败")
		}
		if wasHW {
			hwH264ErrStreak++
			if hwH264ErrStreak == 1 {
				if retryEnc, rerr := newWinMFVideoEncoder(false, rw, rh, rfps, rbps, true); rerr == nil {
					mfEnc = retryEnc
					mfW, mfH, mfFPS, mfIsHEVC = rw, rh, rfps, false
					if pkts, keys, eerr := mfEnc.EncodeNV12(nv12, true, stopCh); eerr == nil {
						return pkts, keys, nil
					}
					cleanupMF()
				}
			}
			allowHWMFT = false
			if retryEnc, rerr := newWinMFVideoEncoder(false, rw, rh, rfps, rbps, false); rerr == nil {
				mfEnc = retryEnc
				mfW, mfH, mfFPS, mfIsHEVC = rw, rh, rfps, false
				if pkts, keys, eerr := mfEnc.EncodeNV12(nv12, true, stopCh); eerr == nil {
					return pkts, keys, nil
				}
				cleanupMF()
			}
			return nil, nil, fmt.Errorf("HW/SW H.264 回退失败")
		}
		swH264ErrStreak++
		if swH264ErrStreak == 1 {
			if retryEnc, rerr := newWinMFVideoEncoder(false, rw, rh, rfps, rbps, false); rerr == nil {
				mfEnc = retryEnc
				mfW, mfH, mfFPS, mfIsHEVC = rw, rh, rfps, false
				if pkts, keys, eerr := mfEnc.EncodeNV12(nv12, true, stopCh); eerr == nil {
					return pkts, keys, nil
				}
				cleanupMF()
			}
		}
		return nil, nil, fmt.Errorf("Inbox SW H.264 编码失败")
	}

	forceFull := true
	lastDispCheck := time.Time{}
	var activeDisp nativeDisplay
	lastDispID := ""
	lastGDIMode := false

	// 有些显卡编码器会压着最后一帧,等下一帧来了才吐出来。桌面一静止,最后那次变化就一直不显示,
	// 所以静止后补喂几帧,把它顶出来(次数和等待见 native_remote_encoder_policy.go)。
	unsent, tailLeft := 0, 0
	var lastChange, prevChange time.Time // 最近两次画面变化的时刻，用来区分连续滚动和单次变化
	var encCreatedAt time.Time           // 上次创建编码器的时刻，改不动码率的编码器靠重建调码率时用来限频
	var perf winCapturePerf
	d.cursor.dirty.Store(true)

	for {
		select {
		case <-stopCh:
			return
		case <-forceKeyCh:
			forceFull = true
		default:
		}

		frameStart := time.Now()
		d.mu.Lock()
		cfg := d.cfg
		targetBitrateKbps := d.targetBitrateKbps
		onFrame := d.onFrame
		d.mu.Unlock()
		if onFrame == nil {
			time.Sleep(50 * time.Millisecond)
			continue
		}

		if cfg.DisplayID != lastDispID || time.Since(lastDispCheck) > 3*time.Second {
			nextDisp := d.resolveActiveDisplay(cfg.DisplayID)
			if nextDisp.ID != activeDisp.ID || nextDisp.Width != activeDisp.Width || nextDisp.Height != activeDisp.Height {
				forceFull = true
			}
			activeDisp = nextDisp
			lastDispID = cfg.DisplayID
			lastDispCheck = time.Now()
			d.cursor.originX, d.cursor.originY, d.cursor.screenW = activeDisp.X, activeDisp.Y, activeDisp.Width
		}

		wantHEVC := strings.EqualFold(cfg.Codec, "h265") && allowHEVCMFT && !d.h265Unavailable.Load()
		wantMFVideo := !strings.EqualFold(cfg.Codec, "jpeg") && !mfFailed
		if !wantMFVideo && mfEnc != nil {
			cleanupMF()
			hasLastNV12 = false
		}

		// Acquire raw BGRA frame via DXGI Desktop Duplication first (event-driven GPU capture, 0% idle cost),
		// falling back seamlessly to GDI BitBlt only if DXGI is temporarily unavailable (e.g. RDP / UAC / headless VM).
		var curBGRA []byte
		var stride, w, h int
		var frameChanged bool
		usingDXGI := false

		devName := d.deviceNameForID(activeDisp.ID)
		if dxgiCap != nil && dxgiDevName != devName {
			cleanupDXGI()
			hasLastNV12 = false
			forceFull = true
		}
		if dxgiCap == nil && time.Now().After(dxgiRetryAt) {
			capObj, derr := newWinDXGICapturer(devName)
			if derr == nil {
				dxgiCap = capObj
				dxgiCap.wantBake = d.cursor.wantBake
				dxgiCap.onPointer = d.cursor.publish
				dxgiDevName = devName
				dxgiLoggedErr = false
				log.Printf("native-remote: Windows DXGI Desktop Duplication active (%s)", devName)
				cleanupGDI()
				lastGDIMode = false
			} else {
				if !dxgiLoggedErr {
					log.Printf("native-remote: Windows DXGI Desktop Duplication unavailable (%v) — using GDI capture fallback", derr)
					dxgiLoggedErr = true
				}
				dxgiRetryAt = time.Now().Add(4 * time.Second)
			}
		}

		// 开关变过,或刚从 DXGI 掉到 GDI(箭头只能画进视频)时,重新通知控制端
		if d.cursor.dirty.Swap(false) || (dxgiCap == nil && d.cursor.local) {
			d.cursor.publish(dxgiCap)
		}

		if dxgiCap != nil {
			// When H.264 is active, wait up to 50ms in DXGI kernel wait -> true 0% idle CPU & dynamic FPS drop!
			timeoutMs := uint32(50)
			if forceFull {
				timeoutMs = remoteTailQuickWaitMs
			} else if tailLeft > 0 {
				timeoutMs = remoteTailWaitMs(lastChange.Sub(prevChange))
			}
			bgra, st, dw, dh, chg, lost, aerr := dxgiCap.AcquireFrame(timeoutMs)
			perf.capture(dxgiCap)
			if lost || aerr != nil {
				cleanupDXGI()
				dxgiRetryAt = time.Now().Add(1 * time.Second)
			} else {
				usingDXGI = true
				curBGRA, stride, w, h, frameChanged = bgra, st, dw, dh, chg
			}
		}

		// Re-emit cached keyframe immediately on static desktop when a new viewer joins, codec switches, or PLI arrives
		canReencode := wantMFVideo && hasLastNV12 && mfEnc != nil && mfIsHEVC == wantHEVC && len(nv12Buf) == mfW*mfH*3/2
		if usingDXGI && !frameChanged {
			flushTail := tailLeft > 0 && canReencode
			if forceFull || flushTail {
				if flushTail {
					tailLeft--
				}
				if wantMFVideo && (mfEnc == nil || mfIsHEVC != wantHEVC) && len(dxgiCap.frameBuf) > 0 && dxgiCap.width > 0 && dxgiCap.height > 0 {
					// Codec switched (H.264 <-> H.265 or JPEG -> Video) on a static desktop: reuse cached DXGI frame
					// and fall through to the normal MF encoder setup + encode path below instead of spinning!
					curBGRA = dxgiCap.frameBuf
					stride = dxgiCap.width * 4
					w, h = dxgiCap.width, dxgiCap.height
				} else if canReencode {
					prevW, prevH, prevFPS := mfW, mfH, mfFPS
					mfEnc.SetBitrateKbps(targetBitrateKbps)
					pkts, keys, eerr := mfEnc.EncodeNV12(nv12Buf, forceFull, stopCh)
					if eerr != nil {
						wasHW := mfEnc.isHardware
						wasHEVC := mfEnc.isHEVC
						log.Printf("native-remote: Windows MF static-keyframe error (hevc=%v hw=%v): %v", wasHEVC, wasHW, eerr)
						pkts, keys, eerr = recoverMFError(wasHEVC, wasHW, prevW, prevH, prevFPS, targetBitrateKbps, nv12Buf)
						if eerr != nil {
							mfFailed = true
							d.h264Unavailable.Store(true)
						}
					}
					if eerr == nil && len(pkts) > 0 {
						hevcErrStreak, hwH264ErrStreak, swH264ErrStreak = 0, 0, 0
						forceFull = false
						ptsUs := uint64(time.Now().UnixMicro())
						codecByte := remoteCodecH264
						if mfEnc != nil && mfEnc.isHEVC {
							codecByte = remoteCodecH265
						}
						for i, pkt := range pkts {
							onFrame(nativeFrame{
								Codec:       codecByte,
								IsKey:       keys[i],
								Width:       mfW,
								Height:      mfH,
								TimestampUs: ptsUs,
								Data:        pkt,
							})
						}
					}
					continue
				} else if !wantMFVideo && len(dxgiCap.frameBuf) > 0 && dxgiCap.width > 0 && dxgiCap.height > 0 {
					// JPEG fallback on static DXGI desktop: immediately emit full JPEG from cached DXGI surface
					gw, gh := dxgiCap.width, dxgiCap.height
					if rgbaImg == nil || rgbaImg.Bounds().Dx() != gw || rgbaImg.Bounds().Dy() != gh {
						rgbaImg = image.NewRGBA(image.Rect(0, 0, gw, gh))
					}
					bgraToRGBA(dxgiCap.frameBuf, rgbaImg.Pix, gw, gh)
					tileBuf.Reset()
					q := cfg.Quality
					if q < 50 {
						q = 78
					}
					if q > 95 {
						q = 95
					}
					if err := jpeg.Encode(&tileBuf, rgbaImg, &jpeg.Options{Quality: q}); err == nil && tileBuf.Len() > 0 {
						forceFull = false
						out := append([]byte(nil), tileBuf.Bytes()...)
						onFrame(nativeFrame{
							Codec:       remoteCodecJPEG,
							IsKey:       true,
							Width:       gw,
							Height:      gh,
							TimestampUs: uint64(time.Now().UnixMicro()),
							Data:        out,
						})
					}
					continue
				} else {
					continue
				}
			} else {
				continue
			}
		}

		// GDI fallback capture when DXGI is unavailable
		if !usingDXGI {
			if !lastGDIMode {
				lastGDIMode = true
				forceFull = true
			}
			w = activeDisp.LogWidth
			h = activeDisp.LogHeight
			if w <= 0 || h <= 0 {
				w, h = activeDisp.Width, activeDisp.Height
			}
			if w <= 0 || h <= 0 {
				time.Sleep(100 * time.Millisecond)
				continue
			}

			if w != allocW || h != allocH || hdcScreen == 0 {
				cleanupGDI()
				hdcScreen, _, _ = procGetDC.Call(0)
				if hdcScreen == 0 {
					time.Sleep(100 * time.Millisecond)
					continue
				}
				hdcMem, _, _ = procCreateCompatibleDC.Call(hdcScreen)
				if hdcMem == 0 {
					cleanupGDI()
					time.Sleep(100 * time.Millisecond)
					continue
				}
				var bi winBITMAPINFO
				bi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bi.BmiHeader))
				bi.BmiHeader.BiWidth = int32(w)
				bi.BmiHeader.BiHeight = -int32(h) // top-down DIB
				bi.BmiHeader.BiPlanes = 1
				bi.BmiHeader.BiBitCount = 32
				bi.BmiHeader.BiCompression = 0 // BI_RGB
				hBitmap, _, _ = procCreateDIBSection.Call(hdcMem, uintptr(unsafe.Pointer(&bi)), dibRGB, uintptr(unsafe.Pointer(&bitsPtr)), 0, 0)
				if hBitmap == 0 || bitsPtr == 0 {
					cleanupGDI()
					time.Sleep(100 * time.Millisecond)
					continue
				}
				oldObj, _, _ = procSelectObject.Call(hdcMem, hBitmap)
				allocW, allocH = w, h
				prevBGRA = make([]byte, w*h*4)
				rgbaImg = image.NewRGBA(image.Rect(0, 0, w, h))
				tileImg = image.NewRGBA(image.Rect(0, 0, tileSize, tileSize))
				forceFull = true
			}

			ok, _, _ := procBitBlt.Call(
				hdcMem, 0, 0, uintptr(w), uintptr(h),
				hdcScreen, uintptr(activeDisp.X), uintptr(activeDisp.Y),
				srccopy|captureblt,
			)
			if ok == 0 {
				time.Sleep(40 * time.Millisecond)
				continue
			}

			// Draw live Windows cursor onto GDI capture
			var ci winCURSORINFO
			ci.CbSize = uint32(unsafe.Sizeof(ci))
			if r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci))); r != 0 && (ci.Flags&1) != 0 && ci.HCursor != 0 {
				cx := int(ci.PtScreenPos.X) - activeDisp.X
				cy := int(ci.PtScreenPos.Y) - activeDisp.Y
				if cx >= -32 && cx < w+32 && cy >= -32 && cy < h+32 {
					var ii winICONINFO
					if ir, _, _ := procGetIconInfo.Call(ci.HCursor, uintptr(unsafe.Pointer(&ii))); ir != 0 {
						cx -= int(ii.XHotspot)
						cy -= int(ii.YHotspot)
						if ii.HbmMask != 0 {
							procDeleteObject.Call(ii.HbmMask)
						}
						if ii.HbmColor != 0 {
							procDeleteObject.Call(ii.HbmColor)
						}
					}
					const diNormal = 0x0003
					procDrawIconEx.Call(hdcMem, uintptr(cx), uintptr(cy), ci.HCursor, 0, 0, 0, 0, diNormal)
				}
			}

			curBGRA = ptrToByteSlice(bitsPtr, w*h*4)
			stride = w * 4
			if !forceFull && bytes.Equal(curBGRA, prevBGRA) {
				sleepFrame(frameStart, cfg.FPS, stopCh)
				continue
			}
			frameChanged = true
		}

		if len(curBGRA) == 0 || w <= 0 || h <= 0 {
			sleepFrame(frameStart, cfg.FPS, stopCh)
			continue
		}

		// ==================== H.265 / H.264 Media Foundation Encoding Path ====================
		if wantMFVideo {
			maxW, maxH := cfg.MaxWidth, cfg.MaxHeight
			if maxW <= 0 {
				maxW = 2560
			}
			if maxH <= 0 {
				maxH = 1440
			}
			encW, encH := fitEvenVideoDims(w, h, maxW, maxH)
			encFPS := cfg.FPS
			if encFPS <= 0 {
				encFPS = 60
			}
			if encFPS > 60 {
				encFPS = 60
			}

			if mfEnc == nil || mfW != encW || mfH != encH || mfFPS != encFPS || mfIsHEVC != wantHEVC || mfEnc.needsRateRebuild(targetBitrateKbps, time.Since(encCreatedAt)) {
				cleanupMF()
				var newEnc *winMFH264Encoder
				var merr error
				if wantHEVC {
					newEnc, merr = newWinMFVideoEncoder(true, encW, encH, encFPS, targetBitrateKbps, allowHWMFT)
					if merr != nil {
						log.Printf("native-remote: Windows GPU HEVC MFT unavailable (%v) — falling back to H.264", merr)
						allowHEVCMFT = false
						d.h265Unavailable.Store(true)
						wantHEVC = false
					}
				}
				if newEnc == nil {
					newEnc, merr = newWinMFVideoEncoder(false, encW, encH, encFPS, targetBitrateKbps, allowHWMFT)
				}
				if merr != nil {
					log.Printf("native-remote: Windows Media Foundation H.264 unavailable (%v) — falling back to Tile-JPEG", merr)
					mfFailed = true
					d.h264Unavailable.Store(true)
					wantMFVideo = false
				} else {
					mfEnc = newEnc
					mfW, mfH, mfFPS, mfIsHEVC = encW, encH, encFPS, newEnc.isHEVC
					unsent = 0
					encCreatedAt = time.Now()
					forceFull = true
				}
			}

			if wantMFVideo && mfEnc != nil {
				needNV12 := encW * encH * 3 / 2
				if len(nv12Buf) != needNV12 {
					nv12Buf = make([]byte, needNV12)
				}
				convertStart := time.Now()
				convertBGRAToNV12(curBGRA, stride, w, h, nv12Buf, encW, encH)
				encodeStart := time.Now()
				hasLastNV12 = true
				if !usingDXGI && len(prevBGRA) == len(curBGRA) {
					copy(prevBGRA, curBGRA)
				}

				mfEnc.SetBitrateKbps(targetBitrateKbps)
				sendKey := forceFull
				pkts, keys, eerr := mfEnc.EncodeNV12(nv12Buf, sendKey, stopCh)
				perf.add(encodeStart.Sub(convertStart), time.Since(encodeStart), len(pkts))
				perf.report(mfEnc, encW, encH)
				prevChange, lastChange = lastChange, frameStart
				unsent = max(0, unsent+1-len(pkts))
				tailLeft = remoteTailFrames(unsent)
				if eerr != nil {
					wasHW := mfEnc.isHardware
					wasHEVC := mfEnc.isHEVC
					log.Printf("native-remote: Windows MF encode error (hevc=%v hw=%v): %v", wasHEVC, wasHW, eerr)
					pkts, keys, eerr = recoverMFError(wasHEVC, wasHW, encW, encH, encFPS, targetBitrateKbps, nv12Buf)
					if eerr != nil {
						mfFailed = true
						d.h264Unavailable.Store(true)
						wantMFVideo = false
					}
				}
				if wantMFVideo && eerr == nil {
					if len(pkts) > 0 {
						hevcErrStreak, hwH264ErrStreak, swH264ErrStreak = 0, 0, 0
						forceFull = false
						ptsUs := uint64(time.Now().UnixMicro())
						codecByte := remoteCodecH264
						if mfEnc != nil && mfEnc.isHEVC {
							codecByte = remoteCodecH265
						}
						sendStart := time.Now()
						for i, pkt := range pkts {
							onFrame(nativeFrame{
								Codec:       codecByte,
								IsKey:       keys[i],
								Width:       encW,
								Height:      encH,
								TimestampUs: ptsUs,
								Data:        pkt,
							})
						}
						perf.send += time.Since(sendStart)
					}
					paceStart := time.Now()
					sleepFrame(frameStart, encFPS, stopCh)
					perf.pace += time.Since(paceStart)
					continue
				}
			}
		}

		// ==================== JPEG / Dirty-Tile Fallback Path ====================
		if len(prevBGRA) != w*h*4 {
			prevBGRA = make([]byte, w*h*4)
			rgbaImg = image.NewRGBA(image.Rect(0, 0, w, h))
			tileImg = image.NewRGBA(image.Rect(0, 0, tileSize, tileSize))
			forceFull = true
		}

		// Diff 128x128 tiles
		cols := (w + tileSize - 1) / tileSize
		rows := (h + tileSize - 1) / tileSize
		totalTiles := cols * rows
		type rectTile struct{ x, y, tw, th int }
		var dirty []rectTile

		if !forceFull {
			for ty := 0; ty < h; ty += tileSize {
				th := tileSize
				if ty+th > h {
					th = h - ty
				}
				for tx := 0; tx < w; tx += tileSize {
					tw := tileSize
					if tx+tw > w {
						tw = w - tx
					}
					changed := false
					rowBytes := tw * 4
					for y := ty; y < ty+th; y++ {
						off := y*stride + tx*4
						pOff := y*w*4 + tx*4
						if !bytes.Equal(curBGRA[off:off+rowBytes], prevBGRA[pOff:pOff+rowBytes]) {
							changed = true
							break
						}
					}
					if changed {
						dirty = append(dirty, rectTile{tx, ty, tw, th})
					}
				}
			}
		}

		if !forceFull && len(dirty) == 0 {
			sleepFrame(frameStart, cfg.FPS, stopCh)
			continue
		}

		if stride == w*4 {
			copy(prevBGRA, curBGRA[:w*h*4])
		} else {
			for y := 0; y < h; y++ {
				copy(prevBGRA[y*w*4:(y+1)*w*4], curBGRA[y*stride:y*stride+w*4])
			}
		}
		ptsUs := uint64(time.Now().UnixMicro())
		q := cfg.Quality
		if q < 50 {
			q = 78
		}
		if q > 95 {
			q = 95
		}

		if forceFull || len(dirty)*100 >= totalTiles*55 {
			forceFull = false
			bgraToRGBA(prevBGRA, rgbaImg.Pix, w, h)
			tileBuf.Reset()
			fullQ := q
			if len(dirty)*100 >= totalTiles*75 && fullQ > 78 {
				fullQ = 78
			}
			if err := jpeg.Encode(&tileBuf, rgbaImg, &jpeg.Options{Quality: fullQ}); err == nil && tileBuf.Len() > 0 {
				out := append([]byte(nil), tileBuf.Bytes()...)
				onFrame(nativeFrame{
					Codec:       remoteCodecJPEG,
					IsKey:       true,
					Width:       w,
					Height:      h,
					TimestampUs: ptsUs,
					Data:        out,
				})
			}
		} else {
			batchBuf.Reset()
			var hdr [12]byte
			var sent uint16
			tileQ := q
			if tileQ < 84 {
				tileQ = 86
			}
			for _, t := range dirty {
				sub := tileImg.SubImage(image.Rect(0, 0, t.tw, t.th)).(*image.RGBA)
				bgraTileToRGBA(prevBGRA, w*4, t.x, t.y, t.tw, t.th, sub)
				tileBuf.Reset()
				if err := jpeg.Encode(&tileBuf, sub, &jpeg.Options{Quality: tileQ}); err != nil || tileBuf.Len() == 0 {
					continue
				}
				binary.BigEndian.PutUint16(hdr[0:2], uint16(t.x))
				binary.BigEndian.PutUint16(hdr[2:4], uint16(t.y))
				binary.BigEndian.PutUint16(hdr[4:6], uint16(t.tw))
				binary.BigEndian.PutUint16(hdr[6:8], uint16(t.th))
				binary.BigEndian.PutUint32(hdr[8:12], uint32(tileBuf.Len()))
				batchBuf.Write(hdr[:])
				batchBuf.Write(tileBuf.Bytes())
				sent++
			}
			if sent > 0 {
				out := append([]byte(nil), batchBuf.Bytes()...)
				onFrame(nativeFrame{
					Codec:       remoteCodecTileJPEG,
					IsKey:       false,
					Width:       w,
					Height:      h,
					TileCount:   sent,
					TimestampUs: ptsUs,
					Data:        out,
				})
			}
		}

		sleepFrame(frameStart, cfg.FPS, stopCh)
	}
}

func sleepFrame(start time.Time, fps int, stopCh <-chan struct{}) {
	if fps <= 0 {
		fps = 30
	}
	if fps > 60 {
		fps = 60
	}
	target := time.Second / time.Duration(fps)
	rem := target - time.Since(start)
	if rem < 4*time.Millisecond {
		rem = 4 * time.Millisecond
	}
	t := time.NewTimer(rem)
	defer t.Stop()
	select {
	case <-stopCh:
	case <-t.C:
	}
}

func bgraToRGBA(src, dst []byte, w, h int) {
	n := w * h * 4
	for i := 0; i < n; i += 4 {
		dst[i] = src[i+2]
		dst[i+1] = src[i+1]
		dst[i+2] = src[i]
		dst[i+3] = 0xFF
	}
}

func bgraTileToRGBA(src []byte, srcStride, tx, ty, tw, th int, dst *image.RGBA) {
	for y := 0; y < th; y++ {
		sOff := (ty+y)*srcStride + tx*4
		dOff := y * dst.Stride
		for x := 0; x < tw; x++ {
			dst.Pix[dOff] = src[sOff+2]
			dst.Pix[dOff+1] = src[sOff+1]
			dst.Pix[dOff+2] = src[sOff]
			dst.Pix[dOff+3] = 0xFF
			sOff += 4
			dOff += 4
		}
	}
}

// ==================== Win32 SendInput Mouse, Wheel, Keyboard & Clipboard ====================

// displayPoint 把 0..1 的相对坐标换成虚拟桌面上的像素坐标,同时返回该屏幕的宽高。
func (d *winRemoteDriver) displayPoint(displayID string, nx, ny float64) (px, py float64, w, h int) {
	if nx < 0 {
		nx = 0
	}
	if nx > 1 {
		nx = 1
	}
	if ny < 0 {
		ny = 0
	}
	if ny > 1 {
		ny = 1
	}
	disp := d.resolveCachedDisplay(displayID)
	w = disp.LogWidth
	h = disp.LogHeight
	if w <= 0 {
		w = disp.Width
	}
	if h <= 0 {
		h = disp.Height
	}
	return float64(disp.X) + nx*float64(max(1, w-1)), float64(disp.Y) + ny*float64(max(1, h-1)), w, h
}

func (d *winRemoteDriver) mapVirtualCoords(displayID string, nx, ny float64) (int32, int32) {
	px, py, w, h := d.displayPoint(displayID, nx, ny)
	d.cursor.noteInjected(px, py)

	const (
		smXVirtualScreen  = 76
		smYVirtualScreen  = 77
		smCXVirtualScreen = 78
		smCYVirtualScreen = 79
	)
	vx, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	vy, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	vw, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
	vh, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
	vwI := int32(vw)
	vhI := int32(vh)
	if vwI <= 1 {
		vwI = int32(max(2, w))
	}
	if vhI <= 1 {
		vhI = int32(max(2, h))
	}
	axF := ((px - float64(int32(vx))) * 65535.0) / float64(vwI-1)
	ayF := ((py - float64(int32(vy))) * 65535.0) / float64(vhI-1)
	if axF < 0 {
		axF = 0
	} else if axF > 65535 {
		axF = 65535
	}
	if ayF < 0 {
		ayF = 0
	} else if ayF > 65535 {
		ayF = 65535
	}
	return int32(axF + 0.5), int32(ayF + 0.5)
}

func (d *winRemoteDriver) InjectMouse(displayID string, ev nativeMouseEvent) {
	const (
		inputMouse          = 0
		mouseeventfMove     = 0x0001
		mouseeventfLeftDown = 0x0002
		mouseeventfLeftUp   = 0x0004
		mouseeventfRightDn  = 0x0008
		mouseeventfRightUp  = 0x0010
		mouseeventfMidDn    = 0x0020
		mouseeventfMidUp    = 0x0040
		mouseeventfVirtDesk = 0x4000
		mouseeventfAbsolute = 0x8000
	)
	ax, ay := d.mapVirtualCoords(displayID, ev.NX, ev.NY)
	flags := uint32(mouseeventfMove | mouseeventfAbsolute | mouseeventfVirtDesk)
	switch ev.Kind {
	case "down":
		d.inputMu.Lock()
		switch ev.Button {
		case 2:
			flags |= mouseeventfRightDn
			d.mouseDownMask |= 1 << 2
		case 1:
			flags |= mouseeventfMidDn
			d.mouseDownMask |= 1 << 1
		default:
			flags |= mouseeventfLeftDown
			d.mouseDownMask |= 1 << 0
		}
		d.inputMu.Unlock()
	case "up":
		d.inputMu.Lock()
		switch ev.Button {
		case 2:
			flags |= mouseeventfRightUp
			d.mouseDownMask &^= 1 << 2
		case 1:
			flags |= mouseeventfMidUp
			d.mouseDownMask &^= 1 << 1
		default:
			flags |= mouseeventfLeftUp
			d.mouseDownMask &^= 1 << 0
		}
		d.inputMu.Unlock()
	}
	inp := winMouseInput{
		Type:    inputMouse,
		Dx:      ax,
		Dy:      ay,
		DwFlags: flags,
	}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
}

func (d *winRemoteDriver) InjectWheel(displayID string, ev nativeWheelEvent) {
	const (
		inputMouse          = 0
		mouseeventfMove     = 0x0001
		mouseeventfWheel    = 0x0800
		mouseeventfHWheel   = 0x1000
		mouseeventfVirtDesk = 0x4000
		mouseeventfAbsolute = 0x8000
	)
	ax, ay := d.mapVirtualCoords(displayID, ev.NX, ev.NY)
	if ev.DY != 0 {
		delta := int32(-ev.DY)
		if delta == 0 {
			if ev.DY > 0 {
				delta = -120
			} else {
				delta = 120
			}
		}
		inp := winMouseInput{
			Type:      inputMouse,
			Dx:        ax,
			Dy:        ay,
			MouseData: uint32(delta),
			DwFlags:   mouseeventfMove | mouseeventfAbsolute | mouseeventfVirtDesk | mouseeventfWheel,
		}
		procSendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
	}
	if ev.DX != 0 {
		hdelta := int32(ev.DX)
		if hdelta == 0 {
			if ev.DX > 0 {
				hdelta = 120
			} else {
				hdelta = -120
			}
		}
		inp := winMouseInput{
			Type:      inputMouse,
			Dx:        ax,
			Dy:        ay,
			MouseData: uint32(hdelta),
			DwFlags:   mouseeventfMove | mouseeventfAbsolute | mouseeventfVirtDesk | mouseeventfHWheel,
		}
		procSendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
	}
}

var winVKMap = map[string]struct {
	vk  uint16
	ext bool
}{
	"Backspace": {0x08, false}, "Tab": {0x09, false}, "Enter": {0x0D, false},
	"ShiftLeft": {0xA0, false}, "ShiftRight": {0xA1, false},
	"ControlLeft": {0xA2, false}, "ControlRight": {0xA3, true},
	"AltLeft": {0xA4, false}, "AltRight": {0xA5, true},
	"MetaLeft": {0x5B, true}, "MetaRight": {0x5C, true},
	"CapsLock": {0x14, false}, "Escape": {0x1B, false}, "Space": {0x20, false},
	"PageUp": {0x21, true}, "PageDown": {0x22, true}, "End": {0x23, true}, "Home": {0x24, true},
	"ArrowLeft": {0x25, true}, "ArrowUp": {0x26, true}, "ArrowRight": {0x27, true}, "ArrowDown": {0x28, true},
	"Insert": {0x2D, true}, "Delete": {0x2E, true},
	"PrintScreen": {0x2C, true}, "Pause": {0x13, false}, "NumLock": {0x90, true},
	"ScrollLock": {0x91, false}, "ContextMenu": {0x5D, true},
	"Digit0": {0x30, false}, "Digit1": {0x31, false}, "Digit2": {0x32, false}, "Digit3": {0x33, false},
	"Digit4": {0x34, false}, "Digit5": {0x35, false}, "Digit6": {0x36, false}, "Digit7": {0x37, false},
	"Digit8": {0x38, false}, "Digit9": {0x39, false},
	"KeyA": {0x41, false}, "KeyB": {0x42, false}, "KeyC": {0x43, false}, "KeyD": {0x44, false},
	"KeyE": {0x45, false}, "KeyF": {0x46, false}, "KeyG": {0x47, false}, "KeyH": {0x48, false},
	"KeyI": {0x49, false}, "KeyJ": {0x4A, false}, "KeyK": {0x4B, false}, "KeyL": {0x4C, false},
	"KeyM": {0x4D, false}, "KeyN": {0x4E, false}, "KeyO": {0x4F, false}, "KeyP": {0x50, false},
	"KeyQ": {0x51, false}, "KeyR": {0x52, false}, "KeyS": {0x53, false}, "KeyT": {0x54, false},
	"KeyU": {0x55, false}, "KeyV": {0x56, false}, "KeyW": {0x57, false}, "KeyX": {0x58, false},
	"KeyY": {0x59, false}, "KeyZ": {0x5A, false},
	"F1": {0x70, false}, "F2": {0x71, false}, "F3": {0x72, false}, "F4": {0x73, false},
	"F5": {0x74, false}, "F6": {0x75, false}, "F7": {0x76, false}, "F8": {0x77, false},
	"F9": {0x78, false}, "F10": {0x79, false}, "F11": {0x7A, false}, "F12": {0x7B, false},
	"Semicolon": {0xBA, false}, "Equal": {0xBB, false}, "Comma": {0xBC, false}, "Minus": {0xBD, false},
	"Period": {0xBE, false}, "Slash": {0xBF, false}, "Backquote": {0xC0, false},
	"BracketLeft": {0xDB, false}, "Backslash": {0xDC, false}, "BracketRight": {0xDD, false}, "Quote": {0xDE, false},
	"Numpad0": {0x60, false}, "Numpad1": {0x61, false}, "Numpad2": {0x62, false}, "Numpad3": {0x63, false},
	"Numpad4": {0x64, false}, "Numpad5": {0x65, false}, "Numpad6": {0x66, false}, "Numpad7": {0x67, false},
	"Numpad8": {0x68, false}, "Numpad9": {0x69, false}, "NumpadEnter": {0x0D, true},
	"NumpadDecimal": {0x6E, false}, "NumpadAdd": {0x6B, false}, "NumpadSubtract": {0x6D, false},
	"NumpadMultiply": {0x6A, false}, "NumpadDivide": {0x6F, true},
}

func (d *winRemoteDriver) InjectKey(ev nativeKeyEvent) {
	const (
		inputKeyboard     = 1
		keyeventfExtended = 0x0001
		keyeventfKeyUp    = 0x0002
	)
	info, ok := winVKMap[ev.Code]
	if !ok {
		if ev.Kind == "down" && len([]rune(ev.Key)) == 1 {
			d.InjectText(ev.Key)
		}
		return
	}
	d.inputMu.Lock()
	if d.heldKeys == nil {
		d.heldKeys = map[string]struct{}{}
	}
	if ev.Kind == "up" {
		delete(d.heldKeys, ev.Code)
	} else {
		d.heldKeys[ev.Code] = struct{}{}
	}
	d.inputMu.Unlock()

	scan, _, _ := procMapVirtualKeyW.Call(uintptr(info.vk), 0)
	var flags uint32
	if info.ext {
		flags |= keyeventfExtended
	}
	if ev.Kind == "up" {
		flags |= keyeventfKeyUp
	}
	inp := winKeyInput{
		Type:    inputKeyboard,
		WVk:     info.vk,
		WScan:   uint16(scan),
		DwFlags: flags,
	}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
}

func (d *winRemoteDriver) ReleaseAllInputs() {
	d.inputMu.Lock()
	mask := d.mouseDownMask
	d.mouseDownMask = 0
	var codes []string
	for code := range d.heldKeys {
		codes = append(codes, code)
	}
	d.heldKeys = map[string]struct{}{}
	d.inputMu.Unlock()

	const (
		inputMouse        = 0
		mouseeventfLeftUp = 0x0004
		mouseeventfMidUp  = 0x0040
		mouseeventfRightUp = 0x0010
		inputKeyboard     = 1
		keyeventfExtended = 0x0001
		keyeventfKeyUp    = 0x0002
	)
	if mask != 0 {
		var mFlags uint32
		if (mask & (1 << 0)) != 0 {
			mFlags |= mouseeventfLeftUp
		}
		if (mask & (1 << 1)) != 0 {
			mFlags |= mouseeventfMidUp
		}
		if (mask & (1 << 2)) != 0 {
			mFlags |= mouseeventfRightUp
		}
		if mFlags != 0 {
			inp := winMouseInput{Type: inputMouse, DwFlags: mFlags}
			procSendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
		}
	}
	// Always release any tracked held keys plus standard modifier keys so Ctrl/Shift/Alt/Win can never stick
	seen := map[string]bool{}
	for _, code := range append(codes, "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight") {
		if seen[code] {
			continue
		}
		seen[code] = true
		info, ok := winVKMap[code]
		if !ok {
			continue
		}
		scan, _, _ := procMapVirtualKeyW.Call(uintptr(info.vk), 0)
		flags := uint32(keyeventfKeyUp)
		if info.ext {
			flags |= keyeventfExtended
		}
		inp := winKeyInput{Type: inputKeyboard, WVk: info.vk, WScan: uint16(scan), DwFlags: flags}
		procSendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
	}
}

func (d *winRemoteDriver) InjectText(text string) {
	if text == "" {
		return
	}
	const (
		inputKeyboard    = 1
		keyeventfUnicode = 0x0004
		keyeventfKeyUp   = 0x0002
	)
	units := utf16.Encode([]rune(text))
	if len(units) == 0 {
		return
	}
	// Send all UTF-16 code units in a single atomic SendInput batch so surrogate pairs (emoji)
	// are never split and cannot interleave with concurrent input events.
	inputs := make([]winKeyInput, 0, len(units)*2)
	for _, u := range units {
		inputs = append(inputs,
			winKeyInput{Type: inputKeyboard, WScan: u, DwFlags: keyeventfUnicode},
			winKeyInput{Type: inputKeyboard, WScan: u, DwFlags: keyeventfUnicode | keyeventfKeyUp},
		)
	}
	procSendInput.Call(uintptr(len(inputs)), uintptr(unsafe.Pointer(&inputs[0])), unsafe.Sizeof(inputs[0]))
}

func ptrToByteSlice(addr uintptr, n int) []byte {
	return unsafe.Slice((*byte)(*(*unsafe.Pointer)(unsafe.Pointer(&addr))), n)
}

func ptrToUint16Slice(addr uintptr, n int) []uint16 {
	return unsafe.Slice((*uint16)(*(*unsafe.Pointer)(unsafe.Pointer(&addr))), n)
}

var winClipMu sync.Mutex

func winOpenClipboardWithRetry() bool {
	for i := 0; i < 4; i++ {
		if r, _, _ := procOpenClipboard.Call(0); r != 0 {
			return true
		}
		time.Sleep(5 * time.Millisecond)
	}
	return false
}

func readLocalSystemClipboard() string {
	const cfUnicodeText = 13
	winClipMu.Lock()
	defer winClipMu.Unlock()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if !winOpenClipboardWithRetry() {
		return ""
	}
	defer procCloseClipboard.Call()
	h, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if h == 0 {
		return ""
	}
	sizeBytes, _, _ := procGlobalSize.Call(h)
	maxUnits := int(sizeBytes / 2)
	if maxUnits <= 0 {
		return ""
	}
	if maxUnits > 131072 {
		maxUnits = 131072
	}
	ptr, _, _ := procGlobalLock.Call(h)
	if ptr == 0 {
		return ""
	}
	defer procGlobalUnlock.Call(h)
	u16 := ptrToUint16Slice(ptr, maxUnits)
	n := 0
	for n < len(u16) && u16[n] != 0 {
		n++
	}
	return string(utf16.Decode(u16[:n]))
}

func writeLocalSystemClipboard(text string) {
	const (
		cfUnicodeText = 13
		gmemMoveable  = 0x0002
	)
	winClipMu.Lock()
	defer winClipMu.Unlock()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if !winOpenClipboardWithRetry() {
		return
	}
	defer procCloseClipboard.Call()
	procEmptyClipboard.Call()
	u16 := utf16.Encode([]rune(text))
	u16 = append(u16, 0)
	byteLen := uintptr(len(u16) * 2)
	h, _, _ := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if h == 0 {
		return
	}
	ptr, _, _ := procGlobalLock.Call(h)
	if ptr == 0 {
		procGlobalFree.Call(h)
		return
	}
	dst := ptrToUint16Slice(ptr, len(u16))
	copy(dst, u16)
	procGlobalUnlock.Call(h)
	if ret, _, _ := procSetClipboardData.Call(cfUnicodeText, h); ret == 0 {
		procGlobalFree.Call(h)
	}
}

func (d *winRemoteDriver) GetClipboard() string {
	return readLocalSystemClipboard()
}

func (d *winRemoteDriver) SetClipboard(text string) {
	writeLocalSystemClipboard(text)
}
