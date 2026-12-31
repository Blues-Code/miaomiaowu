//go:build windows

package main

import (
	"fmt"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// Pure-Go (CGO_ENABLED=0) Windows COM + D3D11 + DXGI 1.2 Desktop Duplication GPU capture.
// Every COM vtable index and IID below is verified directly against Windows SDK / mingw-w64 headers.

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

var (
	modOle32Rem = syscall.NewLazyDLL("ole32.dll")
	modD3D11Rem = syscall.NewLazyDLL("d3d11.dll")
	modDXGIRem  = syscall.NewLazyDLL("dxgi.dll")

	procCoInitializeEx     = modOle32Rem.NewProc("CoInitializeEx")
	procCoUninitialize     = modOle32Rem.NewProc("CoUninitialize")
	procCoCreateInstance   = modOle32Rem.NewProc("CoCreateInstance")
	procCoTaskMemFree      = modOle32Rem.NewProc("CoTaskMemFree")
	procD3D11CreateDev     = modD3D11Rem.NewProc("D3D11CreateDevice")
	procCreateDXGIFactory1 = modDXGIRem.NewProc("CreateDXGIFactory1")
)

// Verified DXGI & D3D11 Interface Identifiers
var (
	iidID3D11Texture2D = winGUID{0x6f15aaf2, 0xd208, 0x4e89, [8]byte{0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c}}
	iidIDXGIDevice     = winGUID{0x54ec77fa, 0x1377, 0x44e6, [8]byte{0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c}}
	iidIDXGIFactory1   = winGUID{0x770aae78, 0xf26f, 0x4dba, [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87}}
	iidIDXGIOutput1    = winGUID{0x00cddea8, 0x939b, 0x4b83, [8]byte{0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc}}
)

const (
	coinitMultithreaded = 0x0
	clsctxAll           = 0x17
	clsctxInprocServer  = 0x1

	d3dDriverTypeUnknown         = 0
	d3dDriverTypeHardware        = 1
	d3d11CreateDeviceBGRASupport = 0x20
	d3d11SDKVersion              = 7
	d3d11UsageStaging            = 3
	d3d11CPUAccessRead           = 0x20000
	d3d11MapRead                 = 1

	dxgiFormatB8G8R8A8Unorm     = 87
	dxgiFormatB8G8R8A8UnormSRGB = 91

	dxgiErrWaitTimeout = 0x887A0027
	dxgiErrAccessLost  = 0x887A0026
	dxgiErrNotFound    = 0x887A0002
	dxgiErrMoreData    = 0x887A0003

	dxgiPointerShapeMonochrome  = 1
	dxgiPointerShapeColor       = 2
	dxgiPointerShapeMaskedColor = 4
)

func hrSucceeded(hr uintptr) bool {
	return int32(hr) >= 0
}

// ptrFromAddr converts a Windows native COM/Win32 memory address (outside Go's GC heap)
// into an unsafe.Pointer without tripping go vet's unsafeptr check.
func ptrFromAddr(addr uintptr) unsafe.Pointer {
	return *(*unsafe.Pointer)(unsafe.Pointer(&addr))
}

func comMethod(obj uintptr, slot uintptr) uintptr {
	vtbl := *(*uintptr)(ptrFromAddr(obj))
	return *(*uintptr)(unsafe.Add(ptrFromAddr(vtbl), slot*unsafe.Sizeof(uintptr(0))))
}

func comCall(obj uintptr, slot uintptr, args ...uintptr) uintptr {
	all := make([]uintptr, 0, len(args)+1)
	all = append(all, obj)
	all = append(all, args...)
	r, _, _ := syscall.SyscallN(comMethod(obj, slot), all...)
	return r
}

func comRelease(obj *uintptr) {
	if obj != nil && *obj != 0 {
		comCall(*obj, 2) // IUnknown::Release
		*obj = 0
	}
}

func comQueryInterface(obj uintptr, iid *winGUID, out *uintptr) uintptr {
	return comCall(obj, 0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(out)))
}

type dxgiOutputDesc struct {
	DeviceName         [32]uint16
	DesktopCoordinates winRECT
	AttachedToDesktop  int32
	Rotation           uint32
	Monitor            uintptr
}

type dxgiOutduplPointerPosition struct {
	Position winPOINT
	Visible  int32
}

type dxgiOutduplFrameInfo struct {
	LastPresentTime           int64
	LastMouseUpdateTime       int64
	AccumulatedFrames         uint32
	RectsCoalesced            int32
	ProtectedContentMaskedOut int32
	PointerPosition           dxgiOutduplPointerPosition
	TotalMetadataBufferSize   uint32
	PointerShapeBufferSize    uint32
}

type dxgiOutduplPointerShapeInfo struct {
	Type    uint32
	Width   uint32
	Height  uint32
	Pitch   uint32
	HotSpot winPOINT
}

type d3d11SampleDesc struct {
	Count   uint32
	Quality uint32
}

type d3d11Texture2DDesc struct {
	Width          uint32
	Height         uint32
	MipLevels      uint32
	ArraySize      uint32
	Format         uint32
	SampleDesc     d3d11SampleDesc
	Usage          uint32
	BindFlags      uint32
	CPUAccessFlags uint32
	MiscFlags      uint32
}

type d3d11MappedSubresource struct {
	Data       uintptr
	RowPitch   uint32
	DepthPitch uint32
}

type winDXGICapturer struct {
	// 最近一次 AcquireFrame 的耗时拆分，供性能日志判断帧率卡在哪一步。
	lastWait    time.Duration // 等系统给出新画面
	lastCopy    time.Duration // 从显卡搬到内存
	lastUpdates int           // 期间屏幕合成了几次

	device     uintptr
	ctx        uintptr
	dupl       uintptr
	stagingTex uintptr
	width      int
	height     int
	format     uint32

	// Cached hardware cursor bitmap from DXGI GetFramePointerShape
	ptrShape    []byte
	ptrInfo     dxgiOutduplPointerShapeInfo
	ptrPos      winPOINT
	ptrVisible  bool
	hasPtrShape bool
	baked       bool // 当前 frameBuf 里是否画着箭头

	// wantBake 决定箭头要不要画进画面;onPointer 在图形或显隐变化时通知。两者都只在抓屏线程调用。
	wantBake  func(c *winDXGICapturer) bool
	onPointer func(c *winDXGICapturer)

	// Contiguous BGRA working buffer + tiny saved patch under hardware cursor (zero full-frame copy!)
	frameBuf         []byte
	savedPatch       []byte
	savedPatchX      int
	savedPatchY      int
	savedPatchW      int
	savedPatchH      int
	savedPatchActive bool
}

// findDXGIAdapterAndOutput enumerates ALL GPU adapters via IDXGIFactory1 so hybrid/multi-GPU
// displays (e.g. iGPU laptop panel + dGPU external monitor) match the exact requested output.
func findDXGIAdapterAndOutput(want string) (adapter, output uintptr, err error) {
	if err := procCreateDXGIFactory1.Find(); err != nil {
		return 0, 0, fmt.Errorf("dxgi.dll CreateDXGIFactory1 不可用: %w", err)
	}
	var factory uintptr
	hr, _, _ := procCreateDXGIFactory1.Call(uintptr(unsafe.Pointer(&iidIDXGIFactory1)), uintptr(unsafe.Pointer(&factory)))
	if !hrSucceeded(hr) || factory == 0 {
		return 0, 0, fmt.Errorf("CreateDXGIFactory1 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&factory)

	var firstAdapter, firstOutput uintptr
	defer func() {
		comRelease(&firstOutput)
		comRelease(&firstAdapter)
	}()

	for aIdx := uintptr(0); aIdx < 16; aIdx++ {
		var curAdapter uintptr
		hr = comCall(factory, 12, aIdx, uintptr(unsafe.Pointer(&curAdapter))) // IDXGIFactory1::EnumAdapters1
		if uint32(hr) == dxgiErrNotFound || !hrSucceeded(hr) || curAdapter == 0 {
			break
		}
		for oIdx := uintptr(0); oIdx < 16; oIdx++ {
			var curOut uintptr
			hr = comCall(curAdapter, 7, oIdx, uintptr(unsafe.Pointer(&curOut))) // IDXGIAdapter::EnumOutputs
			if uint32(hr) == dxgiErrNotFound || !hrSucceeded(hr) || curOut == 0 {
				break
			}
			var desc dxgiOutputDesc
			if hrSucceeded(comCall(curOut, 7, uintptr(unsafe.Pointer(&desc)))) && desc.AttachedToDesktop != 0 {
				if want == "" && firstOutput == 0 {
					comCall(curAdapter, 1) // AddRef
					comCall(curOut, 1)     // AddRef
					firstAdapter = curAdapter
					firstOutput = curOut
				}
				name := strings.ToLower(strings.TrimSpace(syscall.UTF16ToString(desc.DeviceName[:])))
				if want != "" && name == want {
					// Transfer ownership of curAdapter & curOut to caller
					return curAdapter, curOut, nil
				}
			}
			comRelease(&curOut)
		}
		comRelease(&curAdapter)
	}

	if want != "" {
		return 0, 0, fmt.Errorf("未找到匹配的 DXGI 桌面输出 (%s)", want)
	}
	if firstAdapter != 0 && firstOutput != 0 {
		a, o := firstAdapter, firstOutput
		firstAdapter, firstOutput = 0, 0
		return a, o, nil
	}
	return 0, 0, fmt.Errorf("未找到可复制的 DXGI 桌面输出")
}

func newWinDXGICapturer(targetDevName string) (*winDXGICapturer, error) {
	if err := procD3D11CreateDev.Find(); err != nil {
		return nil, fmt.Errorf("d3d11.dll 不可用: %w", err)
	}

	want := strings.ToLower(strings.TrimSpace(targetDevName))
	chosenAdapter, chosenOutput, ferr := findDXGIAdapterAndOutput(want)
	if ferr != nil {
		return nil, ferr
	}
	defer comRelease(&chosenAdapter)
	defer comRelease(&chosenOutput)

	featureLevels := [4]uint32{0xb100, 0xb000, 0xa100, 0xa000} // 11.1, 11.0, 10.1, 10.0
	var dev, devCtx uintptr
	var chosenLevel uint32
	// When pAdapter is non-NULL, D3D11 requires DriverType == D3D_DRIVER_TYPE_UNKNOWN (0).
	hr, _, _ := procD3D11CreateDev.Call(
		chosenAdapter,
		d3dDriverTypeUnknown,
		0,
		d3d11CreateDeviceBGRASupport,
		uintptr(unsafe.Pointer(&featureLevels[0])),
		uintptr(len(featureLevels)),
		d3d11SDKVersion,
		uintptr(unsafe.Pointer(&dev)),
		uintptr(unsafe.Pointer(&chosenLevel)),
		uintptr(unsafe.Pointer(&devCtx)),
	)
	if !hrSucceeded(hr) || dev == 0 || devCtx == 0 {
		return nil, fmt.Errorf("D3D11CreateDevice 失败 (hr=0x%x)", uint32(hr))
	}

	c := &winDXGICapturer{device: dev, ctx: devCtx}

	var out1 uintptr
	if hr = comQueryInterface(chosenOutput, &iidIDXGIOutput1, &out1); !hrSucceeded(hr) || out1 == 0 {
		c.Close()
		return nil, fmt.Errorf("QueryInterface(IDXGIOutput1) 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&out1)

	var dupl uintptr
	if hr = comCall(out1, 22, dev, uintptr(unsafe.Pointer(&dupl))); !hrSucceeded(hr) || dupl == 0 {
		c.Close()
		return nil, fmt.Errorf("IDXGIOutput1::DuplicateOutput 失败 (hr=0x%x)", uint32(hr))
	}
	c.dupl = dupl
	return c, nil
}

func (c *winDXGICapturer) ensureStagingTexture(srcTex uintptr) (int, int, error) {
	var desc d3d11Texture2DDesc
	comCall(srcTex, 10, uintptr(unsafe.Pointer(&desc))) // ID3D11Texture2D::GetDesc
	w, h := int(desc.Width), int(desc.Height)
	if w <= 0 || h <= 0 {
		return 0, 0, fmt.Errorf("DXGI 纹理尺寸无效: %dx%d", w, h)
	}
	fmtID := desc.Format
	if fmtID == 0 {
		fmtID = dxgiFormatB8G8R8A8Unorm
	}
	// Our NV12/JPEG encoders expect 8-bit BGRA; reject 10-bit/HDR formats (e.g. R10G10B10A2 / R16G16B16A16F)
	// cleanly so captureLoop falls back to GDI BitBlt instead of garbling colors.
	if fmtID != dxgiFormatB8G8R8A8Unorm && fmtID != dxgiFormatB8G8R8A8UnormSRGB {
		return 0, 0, fmt.Errorf("不支持的 DXGI 像素格式 (%d，可能已开启 HDR)，自动回退至 GDI 采集", fmtID)
	}
	if c.stagingTex != 0 && c.width == w && c.height == h && c.format == fmtID {
		return w, h, nil
	}
	comRelease(&c.stagingTex)
	stgDesc := d3d11Texture2DDesc{
		Width:          desc.Width,
		Height:         desc.Height,
		MipLevels:      1,
		ArraySize:      1,
		Format:         fmtID,
		SampleDesc:     d3d11SampleDesc{Count: 1, Quality: 0},
		Usage:          d3d11UsageStaging,
		BindFlags:      0,
		CPUAccessFlags: d3d11CPUAccessRead,
		MiscFlags:      0,
	}
	var tex uintptr
	hr := comCall(c.device, 5, uintptr(unsafe.Pointer(&stgDesc)), 0, uintptr(unsafe.Pointer(&tex))) // ID3D11Device::CreateTexture2D
	if !hrSucceeded(hr) || tex == 0 {
		return 0, 0, fmt.Errorf("CreateTexture2D(staging) 失败 (hr=0x%x)", uint32(hr))
	}
	c.stagingTex = tex
	c.width = w
	c.height = h
	c.format = fmtID
	return w, h, nil
}

// AcquireFrame waits up to timeoutMs for the Windows GPU compositor to present a new desktop frame
// or hardware cursor update. Returns changed=false on DXGI_ERROR_WAIT_TIMEOUT (0% idle overhead).
func (c *winDXGICapturer) AcquireFrame(timeoutMs uint32) (bgra []byte, stride, w, h int, changed bool, accessLost bool, err error) {
	if c == nil || c.dupl == 0 {
		return nil, 0, 0, 0, false, true, fmt.Errorf("DXGI duplicator 未初始化")
	}
	var fi dxgiOutduplFrameInfo
	var desktopRes uintptr
	c.lastWait, c.lastCopy, c.lastUpdates = 0, 0, 0
	waitStart := time.Now()
	hr := comCall(c.dupl, 8, uintptr(timeoutMs), uintptr(unsafe.Pointer(&fi)), uintptr(unsafe.Pointer(&desktopRes))) // AcquireNextFrame
	copyStart := time.Now()
	c.lastWait = copyStart.Sub(waitStart)
	// 其余部分（显卡拷贝、映射、搬到内存）全算作取画面耗时；用 defer 是因为后面有多个返回点。
	defer func() { c.lastCopy = time.Since(copyStart) }()
	switch uint32(hr) {
	case dxgiErrWaitTimeout:
		return nil, 0, c.width, c.height, false, false, nil
	case dxgiErrAccessLost:
		return nil, 0, 0, 0, false, true, nil
	}
	if !hrSucceeded(hr) {
		return nil, 0, 0, 0, false, true, fmt.Errorf("AcquireNextFrame 失败 (hr=0x%x)", uint32(hr))
	}
	defer func() {
		comRelease(&desktopRes)
		comCall(c.dupl, 14) // IDXGIOutputDuplication::ReleaseFrame
	}()

	// 系统自上次取帧以来合成的次数：大于 1 说明屏幕更新得比我们取得快，中间的画面丢了。
	c.lastUpdates = int(fi.AccumulatedFrames)

	// Update cached hardware pointer position & shape if changed
	mouseChanged, pointerChanged := false, false
	if fi.LastMouseUpdateTime != 0 {
		c.ptrPos = fi.PointerPosition.Position
		visible := fi.PointerPosition.Visible != 0
		pointerChanged = visible != c.ptrVisible
		c.ptrVisible = visible
		mouseChanged = true
	}
	if fi.PointerShapeBufferSize > 0 {
		if cap(c.ptrShape) < int(fi.PointerShapeBufferSize) {
			c.ptrShape = make([]byte, fi.PointerShapeBufferSize)
		} else {
			c.ptrShape = c.ptrShape[:fi.PointerShapeBufferSize]
		}
		var reqSize uint32
		var shapeInfo dxgiOutduplPointerShapeInfo
		shr := comCall(
			c.dupl, 11, // IDXGIOutputDuplication::GetFramePointerShape
			uintptr(fi.PointerShapeBufferSize),
			uintptr(unsafe.Pointer(&c.ptrShape[0])),
			uintptr(unsafe.Pointer(&reqSize)),
			uintptr(unsafe.Pointer(&shapeInfo)),
		)
		if hrSucceeded(shr) && shapeInfo.Width > 0 && shapeInfo.Height > 0 {
			c.ptrInfo = shapeInfo
			c.hasPtrShape = true
			mouseChanged = true
			pointerChanged = true
		}
	}

	if pointerChanged && c.onPointer != nil {
		c.onPointer(c)
	}
	bake := c.wantBake == nil || c.wantBake(c)
	if !bake {
		// 箭头由控制端自己画:只移动鼠标不算画面变化,不必重新编码;刚切换过来时要补一帧把旧箭头擦掉
		mouseChanged = c.baked
	} else if !c.baked {
		mouseChanged = true
	}

	desktopChanged := fi.LastPresentTime != 0 || fi.TotalMetadataBufferSize > 0 || fi.AccumulatedFrames > 0
	needInitialCopy := len(c.frameBuf) == 0
	if !desktopChanged && !mouseChanged && !needInitialCopy {
		return nil, 0, c.width, c.height, false, false, nil
	}

	// Restore previous tiny cursor patch before either reusing frameBuf or overwriting it
	if c.savedPatchActive {
		if !desktopChanged && !needInitialCopy && len(c.frameBuf) == c.width*c.height*4 {
			c.restoreCursorPatch()
		} else {
			c.savedPatchActive = false
		}
	}

	if (desktopChanged || needInitialCopy) && desktopRes != 0 {
		var deskTex uintptr
		if hr = comQueryInterface(desktopRes, &iidID3D11Texture2D, &deskTex); !hrSucceeded(hr) || deskTex == 0 {
			return nil, 0, 0, 0, false, false, fmt.Errorf("QueryInterface(ID3D11Texture2D) 失败 (hr=0x%x)", uint32(hr))
		}
		defer comRelease(&deskTex)

		tw, th, terr := c.ensureStagingTexture(deskTex)
		if terr != nil {
			return nil, 0, 0, 0, false, false, terr
		}
		// Copy GPU desktop surface -> CPU-readable staging texture
		comCall(c.ctx, 47, c.stagingTex, deskTex) // ID3D11DeviceContext::CopyResource

		var mapped d3d11MappedSubresource
		if hr = comCall(c.ctx, 14, c.stagingTex, 0, d3d11MapRead, 0, uintptr(unsafe.Pointer(&mapped))); !hrSucceeded(hr) || mapped.Data == 0 {
			return nil, 0, 0, 0, false, false, fmt.Errorf("ID3D11DeviceContext::Map 失败 (hr=0x%x)", uint32(hr))
		}
		rowBytes := tw * 4
		need := rowBytes * th
		if len(c.frameBuf) != need {
			c.frameBuf = make([]byte, need)
		}
		srcPitch := int(mapped.RowPitch)
		srcSlice := ptrToByteSlice(mapped.Data, srcPitch*th)
		if srcPitch == rowBytes {
			copy(c.frameBuf, srcSlice[:need])
		} else {
			for y := 0; y < th; y++ {
				copy(c.frameBuf[y*rowBytes:(y+1)*rowBytes], srcSlice[y*srcPitch:y*srcPitch+rowBytes])
			}
		}
		comCall(c.ctx, 15, c.stagingTex, 0) // ID3D11DeviceContext::Unmap
	}

	if len(c.frameBuf) == 0 || c.width <= 0 || c.height <= 0 {
		return nil, 0, 0, 0, false, false, nil
	}

	// Composite hardware pointer shape in-place after saving only the tiny cursor bounding box (~4 KB vs 8-33 MB!)
	c.baked = bake
	if bake && c.ptrVisible && c.hasPtrShape {
		c.saveCursorPatch()
		blendDXGIPointer(c.frameBuf, c.width, c.height, c.ptrPos, c.ptrInfo, c.ptrShape)
	}
	return c.frameBuf, c.width * 4, c.width, c.height, true, false, nil
}

func (c *winDXGICapturer) saveCursorPatch() {
	pw := int(c.ptrInfo.Width)
	ph := int(c.ptrInfo.Height)
	if c.ptrInfo.Type == dxgiPointerShapeMonochrome {
		ph /= 2
	}
	if pw <= 0 || ph <= 0 {
		c.savedPatchActive = false
		return
	}
	x0 := int(c.ptrPos.X)
	y0 := int(c.ptrPos.Y)
	x1 := x0 + pw
	y1 := y0 + ph
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > c.width {
		x1 = c.width
	}
	if y1 > c.height {
		y1 = c.height
	}
	rw := x1 - x0
	rh := y1 - y0
	if rw <= 0 || rh <= 0 {
		c.savedPatchActive = false
		return
	}
	need := rw * rh * 4
	if cap(c.savedPatch) < need {
		c.savedPatch = make([]byte, need)
	} else {
		c.savedPatch = c.savedPatch[:need]
	}
	rowBytes := rw * 4
	frameStride := c.width * 4
	for row := 0; row < rh; row++ {
		srcOff := (y0+row)*frameStride + x0*4
		copy(c.savedPatch[row*rowBytes:(row+1)*rowBytes], c.frameBuf[srcOff:srcOff+rowBytes])
	}
	c.savedPatchX = x0
	c.savedPatchY = y0
	c.savedPatchW = rw
	c.savedPatchH = rh
	c.savedPatchActive = true
}

func (c *winDXGICapturer) restoreCursorPatch() {
	if !c.savedPatchActive || c.savedPatchW <= 0 || c.savedPatchH <= 0 {
		c.savedPatchActive = false
		return
	}
	rowBytes := c.savedPatchW * 4
	frameStride := c.width * 4
	for row := 0; row < c.savedPatchH; row++ {
		dstOff := (c.savedPatchY+row)*frameStride + c.savedPatchX*4
		copy(c.frameBuf[dstOff:dstOff+rowBytes], c.savedPatch[row*rowBytes:(row+1)*rowBytes])
	}
	c.savedPatchActive = false
}

func blendDXGIPointer(bgra []byte, w, h int, pos winPOINT, info dxgiOutduplPointerShapeInfo, shape []byte) {
	pw := int(info.Width)
	ph := int(info.Height)
	pitch := int(info.Pitch)
	if pw <= 0 || ph <= 0 || pitch <= 0 || len(shape) == 0 {
		return
	}
	px0 := int(pos.X)
	py0 := int(pos.Y)

	switch info.Type {
	case dxgiPointerShapeMonochrome:
		ph /= 2
		for y := 0; y < ph; y++ {
			dy := py0 + y
			if dy < 0 || dy >= h {
				continue
			}
			andRow := y * pitch
			xorRow := (y + ph) * pitch
			for x := 0; x < pw; x++ {
				dx := px0 + x
				if dx < 0 || dx >= w {
					continue
				}
				bi := x >> 3
				bit := byte(0x80 >> uint(x&7))
				if xorRow+bi >= len(shape) || andRow+bi >= len(shape) {
					continue
				}
				andBit := (shape[andRow+bi] & bit) != 0
				xorBit := (shape[xorRow+bi] & bit) != 0
				off := (dy*w + dx) * 4
				if !andBit && !xorBit {
					bgra[off], bgra[off+1], bgra[off+2] = 0, 0, 0
				} else if !andBit && xorBit {
					bgra[off], bgra[off+1], bgra[off+2] = 255, 255, 255
				} else if andBit && xorBit {
					bgra[off] ^= 0xFF
					bgra[off+1] ^= 0xFF
					bgra[off+2] ^= 0xFF
				}
			}
		}
	case dxgiPointerShapeColor:
		for y := 0; y < ph; y++ {
			dy := py0 + y
			if dy < 0 || dy >= h {
				continue
			}
			for x := 0; x < pw; x++ {
				dx := px0 + x
				if dx < 0 || dx >= w {
					continue
				}
				sOff := y*pitch + x*4
				if sOff+3 >= len(shape) {
					continue
				}
				a := uint32(shape[sOff+3])
				if a == 0 {
					continue
				}
				dOff := (dy*w + dx) * 4
				if a == 255 {
					bgra[dOff] = shape[sOff]
					bgra[dOff+1] = shape[sOff+1]
					bgra[dOff+2] = shape[sOff+2]
				} else {
					inv := 255 - a
					bgra[dOff] = uint8((uint32(shape[sOff])*a + uint32(bgra[dOff])*inv) / 255)
					bgra[dOff+1] = uint8((uint32(shape[sOff+1])*a + uint32(bgra[dOff+1])*inv) / 255)
					bgra[dOff+2] = uint8((uint32(shape[sOff+2])*a + uint32(bgra[dOff+2])*inv) / 255)
				}
			}
		}
	case dxgiPointerShapeMaskedColor:
		for y := 0; y < ph; y++ {
			dy := py0 + y
			if dy < 0 || dy >= h {
				continue
			}
			for x := 0; x < pw; x++ {
				dx := px0 + x
				if dx < 0 || dx >= w {
					continue
				}
				sOff := y*pitch + x*4
				if sOff+3 >= len(shape) {
					continue
				}
				dOff := (dy*w + dx) * 4
				if shape[sOff+3] != 0 {
					bgra[dOff] ^= shape[sOff]
					bgra[dOff+1] ^= shape[sOff+1]
					bgra[dOff+2] ^= shape[sOff+2]
				} else {
					bgra[dOff] = shape[sOff]
					bgra[dOff+1] = shape[sOff+1]
					bgra[dOff+2] = shape[sOff+2]
				}
			}
		}
	}
}

func (c *winDXGICapturer) Close() {
	if c == nil {
		return
	}
	comRelease(&c.stagingTex)
	comRelease(&c.dupl)
	comRelease(&c.ctx)
	comRelease(&c.device)
	c.frameBuf = nil
	c.savedPatch = nil
	c.savedPatchActive = false
	c.ptrShape = nil
}
