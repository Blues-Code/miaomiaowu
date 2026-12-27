//go:build windows

package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/jpeg"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

var (
	modUser32Rem   = syscall.NewLazyDLL("user32.dll")
	modGdi32Rem    = syscall.NewLazyDLL("gdi32.dll")
	modKernel32Rem = syscall.NewLazyDLL("kernel32.dll")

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
	mu          sync.Mutex
	stopCh      chan struct{}
	forceKeyCh  chan struct{}
	cfg         nativeCaptureConfig
	onFrame     func(nativeFrame)
	running     bool
	monitorsMu  sync.RWMutex
	monDevNames map[string]string // displayID -> \\.\DISPLAY1
}

func newNativeRemoteDriver() nativeRemoteDriver {
	ensureWinDPIAwareness()
	return &winRemoteDriver{
		monDevNames: map[string]string{},
	}
}

func (d *winRemoteDriver) Platform() string { return "windows" }

func (d *winRemoteDriver) CheckPermissions() nativePermStatus {
	return nativePermStatus{ScreenRecording: true, Accessibility: true}
}

func (d *winRemoteDriver) RequestPermission(string) {}

func (d *winRemoteDriver) ListDisplays() []nativeDisplay {
	ensureWinDPIAwareness()
	var list []nativeDisplay
	devMap := map[string]string{}
	idx := 0

	cb := syscall.NewCallback(func(hMon uintptr, hdc uintptr, rc uintptr, data uintptr) uintptr {
		idx++
		var mi winMONITORINFOEXW
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		ret, _, _ := procGetMonitorInfoWRem.Call(hMon, uintptr(unsafe.Pointer(&mi)))
		if ret == 0 {
			return 1
		}
		devName := syscall.UTF16ToString(mi.SzDevice[:])
		id := strconv.Itoa(idx)
		devMap[id] = devName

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
		label := fmt.Sprintf("显示器 %d", idx)
		if isPrimary {
			label = fmt.Sprintf("主显示器 (%d)", idx)
		}
		list = append(list, nativeDisplay{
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
	})
	procEnumDisplayMonitors.Call(0, 0, cb, 0)

	d.monitorsMu.Lock()
	d.monDevNames = devMap
	d.monitorsMu.Unlock()
	return list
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
		cdsUpdateRegistry  = 0x00000001
	)
	dm.DmPelsWidth = uint32(width)
	dm.DmPelsHeight = uint32(height)
	dm.DmFields = dmPelsWidth | dmPelsHeight
	if refreshHz >= 24 && refreshHz <= 360 {
		dm.DmDisplayFrequency = uint32(refreshHz)
		dm.DmFields |= dmDisplayFrequency
	}
	rc, _, _ := procChangeDisplaySettingsExW.Call(
		uintptr(unsafe.Pointer(devUTF16)),
		uintptr(unsafe.Pointer(&dm)),
		0,
		cdsUpdateRegistry,
		0,
	)
	if rc != 0 {
		return fmt.Errorf("切换 Windows 显示器分辨率失败 (code=%d)", int(rc))
	}
	return nil
}

func (d *winRemoteDriver) StartCapture(cfg nativeCaptureConfig, onFrame func(nativeFrame)) error {
	d.StopCapture()
	d.mu.Lock()
	if cfg.FPS <= 0 {
		cfg.FPS = 30
	}
	if cfg.Quality <= 0 {
		cfg.Quality = 84
	}
	d.cfg = cfg
	d.onFrame = onFrame
	stopCh := make(chan struct{})
	forceKeyCh := make(chan struct{}, 2)
	d.stopCh = stopCh
	d.forceKeyCh = forceKeyCh
	d.running = true
	d.mu.Unlock()

	go d.captureLoop(stopCh, forceKeyCh)
	return nil
}

func (d *winRemoteDriver) UpdateCapture(cfg nativeCaptureConfig) error {
	d.mu.Lock()
	if cfg.FPS > 0 {
		d.cfg.FPS = cfg.FPS
	}
	if cfg.MaxMbps > 0 {
		d.cfg.MaxMbps = cfg.MaxMbps
	}
	if cfg.Quality >= 45 && cfg.Quality <= 95 {
		d.cfg.Quality = cfg.Quality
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
	d.mu.Lock()
	mbps := (kbps + 500) / 1000
	if mbps < 1 {
		mbps = 1
	}
	d.cfg.MaxMbps = mbps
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
	d.stopCh = nil
	d.forceKeyCh = nil
	d.mu.Unlock()
	if ch != nil {
		close(ch)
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

func (d *winRemoteDriver) captureLoop(stopCh <-chan struct{}, forceKeyCh <-chan struct{}) {
	const (
		srccopy    = 0x00CC0020
		captureblt = 0x40000000
		dibRGB     = 0
		tileSize   = 128
	)

	var (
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
	defer cleanupGDI()

	forceFull := true
	lastDispCheck := time.Time{}
	var activeDisp nativeDisplay
	lastDispID := ""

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
		onFrame := d.onFrame
		d.mu.Unlock()
		if onFrame == nil {
			time.Sleep(50 * time.Millisecond)
			continue
		}

		if cfg.DisplayID != lastDispID || time.Since(lastDispCheck) > 3*time.Second {
			nextDisp := d.resolveActiveDisplay(cfg.DisplayID)
			if nextDisp.ID != activeDisp.ID || nextDisp.LogWidth != activeDisp.LogWidth || nextDisp.LogHeight != activeDisp.LogHeight {
				forceFull = true
			}
			activeDisp = nextDisp
			lastDispID = cfg.DisplayID
			lastDispCheck = time.Now()
		}

		w := activeDisp.LogWidth
		h := activeDisp.LogHeight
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

		// Draw live Windows cursor onto the captured frame so viewer has crisp single cursor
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

		curBGRA := ptrToByteSlice(bitsPtr, w*h*4)
		stride := w * 4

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
						if !bytes.Equal(curBGRA[off:off+rowBytes], prevBGRA[off:off+rowBytes]) {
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
			// Idle screen — zero bytes sent
			sleepFrame(frameStart, cfg.FPS, stopCh)
			continue
		}

		copy(prevBGRA, curBGRA)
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
			// Convert full BGRA -> RGBA and send single Full JPEG
			bgraToRGBA(curBGRA, rgbaImg.Pix, w, h)
			tileBuf.Reset()
			fullQ := q
			if len(dirty)*100 >= totalTiles*75 && fullQ > 78 {
				fullQ = 78 // Keep high FPS during full-screen video/scroll motion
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
			// Encode ONLY dirty tiles as crisp Q88-90 Tile JPEG batch
			batchBuf.Reset()
			var hdr [12]byte
			var sent uint16
			tileQ := q
			if tileQ < 84 {
				tileQ = 86
			}
			for _, t := range dirty {
				sub := tileImg.SubImage(image.Rect(0, 0, t.tw, t.th)).(*image.RGBA)
				bgraTileToRGBA(curBGRA, stride, t.x, t.y, t.tw, t.th, sub)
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

func (d *winRemoteDriver) mapVirtualCoords(displayID string, nx, ny float64) (int32, int32) {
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
	disp := d.resolveActiveDisplay(displayID)
	w := disp.LogWidth
	h := disp.LogHeight
	if w <= 0 {
		w = disp.Width
	}
	if h <= 0 {
		h = disp.Height
	}
	px := float64(disp.X) + nx*float64(w)
	py := float64(disp.Y) + ny*float64(h)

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
	if int32(vw) <= 0 {
		vw = uintptr(w)
	}
	if int32(vh) <= 0 {
		vh = uintptr(h)
	}
	ax := int32(((px - float64(int32(vx))) * 65535.0) / float64(int32(vw)-1))
	ay := int32(((py - float64(int32(vy))) * 65535.0) / float64(int32(vh)-1))
	return ax, ay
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
		switch ev.Button {
		case 2:
			flags |= mouseeventfRightDn
		case 1:
			flags |= mouseeventfMidDn
		default:
			flags |= mouseeventfLeftDown
		}
	case "up":
		switch ev.Button {
		case 2:
			flags |= mouseeventfRightUp
		case 1:
			flags |= mouseeventfMidUp
		default:
			flags |= mouseeventfLeftUp
		}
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
			delta = 120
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
		inp := winMouseInput{
			Type:      inputMouse,
			Dx:        ax,
			Dy:        ay,
			MouseData: uint32(int32(ev.DX)),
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
	"ShiftLeft": {0xA0, false}, "ShiftRight": {0xA1, true},
	"ControlLeft": {0xA2, false}, "ControlRight": {0xA3, true},
	"AltLeft": {0xA4, false}, "AltRight": {0xA5, true},
	"MetaLeft": {0x5B, true}, "MetaRight": {0x5C, true},
	"CapsLock": {0x14, false}, "Escape": {0x1B, false}, "Space": {0x20, false},
	"PageUp": {0x21, true}, "PageDown": {0x22, true}, "End": {0x23, true}, "Home": {0x24, true},
	"ArrowLeft": {0x25, true}, "ArrowUp": {0x26, true}, "ArrowRight": {0x27, true}, "ArrowDown": {0x28, true},
	"Insert": {0x2D, true}, "Delete": {0x2E, true},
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
}

func (d *winRemoteDriver) InjectKey(ev nativeKeyEvent) {
	const (
		inputKeyboard       = 1
		keyeventfExtended   = 0x0001
		keyeventfKeyUp      = 0x0002
	)
	info, ok := winVKMap[ev.Code]
	if !ok {
		if ev.Kind == "down" && len([]rune(ev.Key)) == 1 {
			d.InjectText(ev.Key)
		}
		return
	}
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
	for _, u := range units {
		down := winKeyInput{Type: inputKeyboard, WScan: u, DwFlags: keyeventfUnicode}
		up := winKeyInput{Type: inputKeyboard, WScan: u, DwFlags: keyeventfUnicode | keyeventfKeyUp}
		procSendInput.Call(1, uintptr(unsafe.Pointer(&down)), unsafe.Sizeof(down))
		procSendInput.Call(1, uintptr(unsafe.Pointer(&up)), unsafe.Sizeof(up))
	}
}

func ptrToByteSlice(addr uintptr, n int) []byte {
	return unsafe.Slice((*byte)(*(*unsafe.Pointer)(unsafe.Pointer(&addr))), n)
}

func ptrToUint16Slice(addr uintptr, n int) []uint16 {
	return unsafe.Slice((*uint16)(*(*unsafe.Pointer)(unsafe.Pointer(&addr))), n)
}

func (d *winRemoteDriver) GetClipboard() string {
	const cfUnicodeText = 13
	if r, _, _ := procOpenClipboard.Call(0); r == 0 {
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
	if maxUnits > 65536 {
		maxUnits = 65536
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
	return strings.TrimSpace(string(utf16.Decode(u16[:n])))
}

func (d *winRemoteDriver) SetClipboard(text string) {
	const (
		cfUnicodeText = 13
		gmemMoveable  = 0x0002
	)
	if r, _, _ := procOpenClipboard.Call(0); r == 0 {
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
