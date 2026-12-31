//go:build windows

package main

import (
	"fmt"
	"log"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

// Pure-Go (CGO_ENABLED=0) Windows Media Foundation H.264 Low-Latency Encoder.
// Priority:
//   1. Hardware GPU H.264 MFT (NVIDIA NVENC / Intel QuickSync / AMD AMF) via MFTEnumEx
//   2. Built-in Synchronous Microsoft H.264 MFT (CLSID_CMSH264EncoderMFT, ships on all Win10/11)
// Outputs standard Annex-B H.264 NAL units with inline SPS/PPS on IDR keyframes, feeding directly
// into Pion WebRTC UDP RTP with live GCC bitrate adaptation and PLI/FIR keyframe recovery.

var (
	modMFPlat = syscall.NewLazyDLL("mfplat.dll")

	procMFStartup            = modMFPlat.NewProc("MFStartup")
	procMFShutdown           = modMFPlat.NewProc("MFShutdown")
	procMFCreateMediaType    = modMFPlat.NewProc("MFCreateMediaType")
	procMFCreateSample       = modMFPlat.NewProc("MFCreateSample")
	procMFCreateMemoryBuffer = modMFPlat.NewProc("MFCreateMemoryBuffer")
	procMFTEnumEx            = modMFPlat.NewProc("MFTEnumEx")
)

// Verified Media Foundation & CodecAPI GUIDs from Windows SDK / mingw-w64 headers
var (
	clsidCMSH264EncoderMFT = winGUID{0x6ca50344, 0x051a, 0x4ded, [8]byte{0x97, 0x79, 0xa4, 0x33, 0x05, 0x16, 0x5e, 0x35}}
	iidIMFTransform        = winGUID{0xbf94c121, 0x5b05, 0x4e6f, [8]byte{0x80, 0x00, 0xba, 0x59, 0x89, 0x61, 0x41, 0x4d}}
	iidICodecAPI           = winGUID{0x901db4c7, 0x31ce, 0x41a2, [8]byte{0x85, 0xdc, 0x8f, 0xa0, 0xbf, 0x41, 0xb8, 0xda}}
	iidIMFEventGenerator   = winGUID{0x2cd0bd52, 0xbcd5, 0x4b89, [8]byte{0xb6, 0x2c, 0xea, 0xdc, 0x0c, 0x03, 0x1e, 0x7d}}

	mftCategoryVideoEncoder = winGUID{0xf79eac7d, 0xe545, 0x4387, [8]byte{0xbd, 0xee, 0xd6, 0x47, 0xd7, 0xbd, 0xe4, 0x2a}}

	mfMTMajorType          = winGUID{0x48eba18e, 0xf8c9, 0x4687, [8]byte{0xbf, 0x11, 0x0a, 0x74, 0xc9, 0xf9, 0x6a, 0x8f}}
	mfMTSubtype            = winGUID{0xf7e34c9a, 0x42e8, 0x4714, [8]byte{0xb7, 0x4b, 0xcb, 0x29, 0xd7, 0x2c, 0x35, 0xe5}}
	mfMTAvgBitrate         = winGUID{0x20332624, 0xfb0d, 0x4d9e, [8]byte{0xbd, 0x0d, 0xcb, 0xf6, 0x78, 0x6c, 0x10, 0x2e}}
	mfMTInterlaceMode      = winGUID{0xe2724bb8, 0xe676, 0x4806, [8]byte{0xb4, 0xb2, 0xa8, 0xd6, 0xef, 0xb4, 0x4c, 0xcd}}
	mfMTFrameSize          = winGUID{0x1652c33d, 0xd6b2, 0x4012, [8]byte{0xb8, 0x34, 0x72, 0x03, 0x08, 0x49, 0xa3, 0x7d}}
	mfMTFrameRate          = winGUID{0xc459a2e8, 0x3d2c, 0x4e44, [8]byte{0xb1, 0x32, 0xfe, 0xe5, 0x15, 0x6c, 0x7b, 0xb0}}
	mfMTPixelAspectRatio   = winGUID{0xc6376a1e, 0x8d0a, 0x4027, [8]byte{0xbe, 0x45, 0x6d, 0x9a, 0x0a, 0xd3, 0x9b, 0xb6}}
	mfMTDefaultStride      = winGUID{0x644b4e48, 0x1e02, 0x4516, [8]byte{0xb0, 0xeb, 0xc0, 0x1c, 0xa9, 0xd4, 0x9a, 0xc6}}
	mfMTMPEGSequenceHeader = winGUID{0x3c036de7, 0x3ad0, 0x4c9e, [8]byte{0x92, 0x16, 0xee, 0x6d, 0x6a, 0xc2, 0x1c, 0xb3}}
	mfMTMPEG2Profile       = winGUID{0xad76a80b, 0x2d5c, 0x4e0b, [8]byte{0xb3, 0x75, 0x64, 0xe5, 0x20, 0x13, 0x70, 0x36}}
	mfSampleExtCleanPoint  = winGUID{0x9cdf01d8, 0xa0f0, 0x43ba, [8]byte{0xb0, 0x77, 0xea, 0xa0, 0x6c, 0xbd, 0x72, 0x8a}}
	mfTransformAsync       = winGUID{0xf81a699a, 0x649a, 0x497d, [8]byte{0x8c, 0x73, 0x29, 0xf8, 0xfe, 0xd6, 0xad, 0x7a}}
	mfTransformAsyncUnlock = winGUID{0xe5666d6b, 0x3422, 0x4eb6, [8]byte{0xa4, 0x21, 0xda, 0x7d, 0xb1, 0xf8, 0xe2, 0x07}}

	mfMediaTypeVideo  = winGUID{0x73646976, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
	mfVideoFormatH264 = winGUID{0x34363248, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}} // FCC('H264')
	mfVideoFormatHEVC = winGUID{0x43564548, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}} // FCC('HEVC')
	mfVideoFormatNV12 = winGUID{0x3231564e, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}} // FCC('NV12')

	codecAPIAVLowLatencyMode      = winGUID{0x9c27891a, 0xed7a, 0x40e1, [8]byte{0x88, 0xe8, 0xb2, 0x27, 0x27, 0xa0, 0x24, 0xee}}
	codecAPIAVEncRateControlMode  = winGUID{0x1c0608e9, 0x370c, 0x4710, [8]byte{0x8a, 0x58, 0xcb, 0x61, 0x81, 0xc4, 0x24, 0x23}}
	codecAPIAVEncCommonMeanBitrat = winGUID{0xf7222374, 0x2144, 0x4815, [8]byte{0xb5, 0x50, 0xa3, 0x7f, 0x8e, 0x12, 0xee, 0x52}}
	codecAPIAVEncForceKeyFrame    = winGUID{0x398c1b98, 0x8353, 0x475a, [8]byte{0x9e, 0xf2, 0x8f, 0x26, 0x5d, 0x26, 0x03, 0x45}}
	codecAPIAVEncMPVGOPSize       = winGUID{0x95f31b26, 0x95a4, 0x41aa, [8]byte{0x93, 0x03, 0x24, 0x6a, 0x7f, 0xc6, 0xee, 0xf1}}
	codecAPIAVEncBPictureCount    = winGUID{0x8d390aac, 0xdc5c, 0x4200, [8]byte{0xb5, 0x7f, 0x81, 0x4d, 0x04, 0xba, 0xba, 0xb2}}
	codecAPIAVEncH264CABACEnable  = winGUID{0xee6cad62, 0xd305, 0x4248, [8]byte{0xa5, 0x0e, 0xe1, 0xb2, 0x55, 0xf7, 0xca, 0xf8}}
)

const (
	mfVersion         = 0x00020070 // MF_SDK_VERSION(2)<<16 | MF_API_VERSION(0x70)
	mfStartupNoSocket = 1

	mfVideoInterlaceProgressive    = 2
	eAVEncH264VProfileMain         = 77
	eAVEncH265VProfileMain         = 1 // eAVEncH265VProfile_Main_420_8
	eAVEncCommonRateControlCBR     = 0
	eAVEncCommonRateControlPeakVBR = 1 // PeakConstrainedVBR

	mftEnumFlagSyncMFT       = 0x00000001
	mftEnumFlagAsyncMFT      = 0x00000002
	mftEnumFlagHardware      = 0x00000004
	mftEnumFlagSortAndFilter = 0x00000040

	mftMessageCommandFlush        = 0x00000000
	mftMessageNotifyBeginStream   = 0x10000000
	mftMessageNotifyEndStream     = 0x10000002
	mftMessageNotifyStartOfStream = 0x10000003

	mftOutputStreamProvidesSamples   = 0x100
	mftOutputStreamCanProvideSamples = 0x200
	mftOutputDataBufferFormatChange  = 0x100
	mfErrTransformNeedMoreInput      = 0xC00D6D72
	mfErrTransformStreamChange       = 0xC00D6D61
	mfErrNoEventsAvailable           = 0xC00D3E80
	mfEventFlagNoWait                = 0x00000001
	meError                          = 100
	meTransformNeedInput             = 601
	meTransformHaveOutput            = 602

	vtBool = 11
	vtUI4  = 19
)

type mftRegisterTypeInfo struct {
	MajorType winGUID
	Subtype   winGUID
}

type mftOutputStreamInfo struct {
	Flags     uint32
	Size      uint32
	Alignment uint32
}

type mftOutputDataBuffer struct {
	StreamID uint32
	_pad0    uint32
	Sample   uintptr
	Status   uint32
	_pad1    uint32
	Events   uintptr
}

type winVARIANT struct {
	VT   uint16
	Res1 uint16
	Res2 uint16
	Res3 uint16
	Val  uint64
	Pad  uint64
}

func packUINT64Pair(hi, lo uint32) uint64 {
	return (uint64(hi) << 32) | uint64(lo)
}

func mfSetCodecAPIUI4(codecAPI uintptr, key *winGUID, val uint32) {
	if codecAPI == 0 {
		return
	}
	v := winVARIANT{VT: vtUI4, Val: uint64(val)}
	comCall(codecAPI, 9, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v))) // ICodecAPI::SetValue
}

// mfGetCodecAPIUI4 读回编码器当前生效的值；编码器不支持读取时 ok 为 false。
func mfGetCodecAPIUI4(codecAPI uintptr, key *winGUID) (uint32, bool) {
	var v winVARIANT
	if codecAPI == 0 || !hrSucceeded(comCall(codecAPI, 8, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v)))) || v.VT != vtUI4 { // ICodecAPI::GetValue
		return 0, false
	}
	return uint32(v.Val), true
}

func mfSetCodecAPIBool(codecAPI uintptr, key *winGUID, on bool) {
	if codecAPI == 0 {
		return
	}
	var raw uint64
	if on {
		raw = 0xFFFF // VARIANT_TRUE (-1 as int16)
	}
	v := winVARIANT{VT: vtBool, Val: raw}
	comCall(codecAPI, 9, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v))) // ICodecAPI::SetValue
}

type winMFH264Encoder struct {
	mfStarted        bool
	isHEVC           bool
	activate         uintptr // IMFActivate for hardware MFT (must call ShutdownObject on Close!)
	mft              uintptr
	codecAPI         uintptr
	eventGen         uintptr // non-zero for async hardware MFTs
	isAsync          bool
	isHardware       bool
	pendingNeedInput int // preserves 1:1 METransformNeedInput / ProcessInput contract for async HW MFTs
	providesSample   bool
	outBufSize       uint32
	width            int
	height           int
	fps              int
	bitrateBps       uint32
	frameIndex       int64
	rateStuck        bool // 运行中改码率不生效，需要重建编码器
	cachedVPS        []byte
	cachedSPS        []byte
	cachedPPS        []byte
}

// probeWinMFHardwareHEVC safely checks whether a GPU hardware HEVC (H.265) encoder MFT is available.
func probeWinMFHardwareHEVC() bool {
	if err := procMFStartup.Find(); err != nil {
		return false
	}
	if err := procMFTEnumEx.Find(); err != nil {
		return false
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	coHR, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	if hrSucceeded(coHR) {
		defer procCoUninitialize.Call()
	}
	hr, _, _ := procMFStartup.Call(mfVersion, mfStartupNoSocket)
	if !hrSucceeded(hr) {
		return false
	}
	defer procMFShutdown.Call()

	inInfo := mftRegisterTypeInfo{MajorType: mfMediaTypeVideo, Subtype: mfVideoFormatNV12}
	outInfo := mftRegisterTypeInfo{MajorType: mfMediaTypeVideo, Subtype: mfVideoFormatHEVC}
	var activatesPtr uintptr
	var count uint32
	flags := uintptr(mftEnumFlagHardware | mftEnumFlagSortAndFilter)
	ehr, _, _ := procMFTEnumEx.Call(
		uintptr(unsafe.Pointer(&mftCategoryVideoEncoder)),
		flags,
		uintptr(unsafe.Pointer(&inInfo)),
		uintptr(unsafe.Pointer(&outInfo)),
		uintptr(unsafe.Pointer(&activatesPtr)),
		uintptr(unsafe.Pointer(&count)),
	)
	if !hrSucceeded(ehr) || count == 0 || activatesPtr == 0 {
		return false
	}
	defer procCoTaskMemFree.Call(activatesPtr)
	activates := unsafe.Slice((*uintptr)(ptrFromAddr(activatesPtr)), int(count))
	for i := range activates {
		comRelease(&activates[i])
	}
	return count > 0
}

func newWinMFVideoEncoder(wantHEVC bool, width, height, fps, bitrateKbps int, allowHardware bool) (*winMFH264Encoder, error) {
	if err := procMFStartup.Find(); err != nil {
		return nil, fmt.Errorf("mfplat.dll 不可用: %w", err)
	}
	width &^= 1
	height &^= 1
	if width < 320 {
		width = 320
	}
	if height < 240 {
		height = 240
	}
	if fps <= 0 {
		fps = 60
	}
	if bitrateKbps < 1000 {
		bitrateKbps = 6000
	}
	bitrateKbps = min(bitrateKbps, remoteMaxBitrateKbps)

	hr, _, _ := procMFStartup.Call(mfVersion, mfStartupNoSocket)
	if !hrSucceeded(hr) {
		return nil, fmt.Errorf("MFStartup 失败 (hr=0x%x)", uint32(hr))
	}

	if wantHEVC {
		if !allowHardware {
			procMFShutdown.Call()
			return nil, fmt.Errorf("HEVC 仅启用 GPU 硬件编码器")
		}
		enc, err := initWinMFTransform(true, width, height, fps, uint32(bitrateKbps*1000), true)
		if err != nil {
			procMFShutdown.Call()
			return nil, err
		}
		enc.mfStarted = true
		log.Printf("native-remote: Windows GPU Hardware H.265/HEVC MFT initialized (%dx%d@%dfps %dkbps async=%v)", width, height, fps, bitrateKbps, enc.isAsync)
		return enc, nil
	}

	// Attempt 1: Hardware GPU H.264 MFT (NVENC / QuickSync / AMF)
	if allowHardware {
		if enc, err := initWinMFTransform(false, width, height, fps, uint32(bitrateKbps*1000), true); err == nil {
			enc.mfStarted = true
			log.Printf("native-remote: Windows GPU Hardware H.264 MFT initialized (%dx%d@%dfps %dkbps async=%v)", width, height, fps, bitrateKbps, enc.isAsync)
			return enc, nil
		} else {
			log.Printf("native-remote: Windows GPU Hardware H.264 MFT unavailable (%v) — using Microsoft inbox H.264 MFT", err)
		}
	}

	// Attempt 2: Microsoft Inbox Synchronous H.264 MFT (CLSID_CMSH264EncoderMFT — ships on all Win10/11)
	enc, err := initWinMFTransform(false, width, height, fps, uint32(bitrateKbps*1000), false)
	if err != nil {
		procMFShutdown.Call()
		return nil, err
	}
	enc.mfStarted = true
	log.Printf("native-remote: Windows Microsoft H.264 MFT initialized (%dx%d@%dfps %dkbps)", width, height, fps, bitrateKbps)
	return enc, nil
}

func initWinMFTransform(isHEVC bool, width, height, fps int, bitrateBps uint32, tryHardware bool) (*winMFH264Encoder, error) {
	outSubtype := mfVideoFormatH264
	if isHEVC {
		outSubtype = mfVideoFormatHEVC
	}
	if tryHardware {
		if err := procMFTEnumEx.Find(); err != nil {
			return nil, err
		}
		inInfo := mftRegisterTypeInfo{MajorType: mfMediaTypeVideo, Subtype: mfVideoFormatNV12}
		outInfo := mftRegisterTypeInfo{MajorType: mfMediaTypeVideo, Subtype: outSubtype}
		var activatesPtr uintptr
		var count uint32
		flags := uintptr(mftEnumFlagHardware | mftEnumFlagSortAndFilter)
		hr, _, _ := procMFTEnumEx.Call(
			uintptr(unsafe.Pointer(&mftCategoryVideoEncoder)),
			flags,
			uintptr(unsafe.Pointer(&inInfo)),
			uintptr(unsafe.Pointer(&outInfo)),
			uintptr(unsafe.Pointer(&activatesPtr)),
			uintptr(unsafe.Pointer(&count)),
		)
		if !hrSucceeded(hr) || count == 0 || activatesPtr == 0 {
			return nil, fmt.Errorf("MFTEnumEx 未发现硬件视频编码器 (hr=0x%x count=%d)", uint32(hr), count)
		}
		defer procCoTaskMemFree.Call(activatesPtr)

		activates := unsafe.Slice((*uintptr)(ptrFromAddr(activatesPtr)), int(count))
		defer func() {
			for i := range activates {
				comRelease(&activates[i])
			}
		}()

		var lastErr error
		// Iterate ALL hardware GPU adapters (e.g. hybrid Intel iGPU + NVIDIA dGPU) until one configures cleanly
		for _, act := range activates {
			if act == 0 {
				continue
			}
			var obj uintptr
			ahr := comCall(act, 33, uintptr(unsafe.Pointer(&iidIMFTransform)), uintptr(unsafe.Pointer(&obj))) // IMFActivate::ActivateObject
			if !hrSucceeded(ahr) || obj == 0 {
				lastErr = fmt.Errorf("IMFActivate::ActivateObject 失败 (hr=0x%x)", uint32(ahr))
				continue
			}
			comCall(act, 1) // Retain IMFActivate for ShutdownObject on cleanup/Close
			enc, cerr := configureWinMFTransform(obj, act, isHEVC, true, outSubtype, width, height, fps, bitrateBps)
			if cerr == nil {
				return enc, nil
			}
			lastErr = cerr
		}
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, fmt.Errorf("硬件视频 MFT 激活或配置失败")
	}

	var mft uintptr
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidCMSH264EncoderMFT)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIMFTransform)),
		uintptr(unsafe.Pointer(&mft)),
	)
	if !hrSucceeded(hr) || mft == 0 {
		return nil, fmt.Errorf("CoCreateInstance(CMSH264EncoderMFT) 失败 (hr=0x%x)", uint32(hr))
	}
	return configureWinMFTransform(mft, 0, false, false, outSubtype, width, height, fps, bitrateBps)
}

func configureWinMFTransform(mft, act uintptr, isHEVC, tryHardware bool, outSubtype winGUID, width, height, fps int, bitrateBps uint32) (*winMFH264Encoder, error) {
	enc := &winMFH264Encoder{
		isHEVC:     isHEVC,
		activate:   act,
		mft:        mft,
		isHardware: tryHardware,
		width:      width,
		height:     height,
		fps:        fps,
		bitrateBps: bitrateBps,
	}
	cleanup := func() {
		comRelease(&enc.eventGen)
		comRelease(&enc.codecAPI)
		comRelease(&enc.mft)
		if enc.activate != 0 {
			comCall(enc.activate, 34) // IMFActivate::ShutdownObject
			comRelease(&enc.activate)
		}
	}

	// Check if MFT is asynchronous and unlock it if required
	var attrs uintptr
	if hrSucceeded(comCall(mft, 8, uintptr(unsafe.Pointer(&attrs)))) && attrs != 0 { // IMFTransform::GetAttributes
		var isAsync uint32
		if hrSucceeded(comCall(attrs, 7, uintptr(unsafe.Pointer(&mfTransformAsync)), uintptr(unsafe.Pointer(&isAsync)))) && isAsync != 0 {
			enc.isAsync = true
			comCall(attrs, 21, uintptr(unsafe.Pointer(&mfTransformAsyncUnlock)), 1) // SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, 1)
		}
		comRelease(&attrs)
	}
	if enc.isAsync {
		var evGen uintptr
		if hr := comQueryInterface(mft, &iidIMFEventGenerator, &evGen); !hrSucceeded(hr) || evGen == 0 {
			cleanup()
			return nil, fmt.Errorf("异步硬件 MFT 缺少 IMFMediaEventGenerator (hr=0x%x)", uint32(hr))
		}
		enc.eventGen = evGen
	}

	// Configure low-latency real-time encoding via ICodecAPI before negotiating media types
	var capi uintptr
	if hrSucceeded(comQueryInterface(mft, &iidICodecAPI, &capi)) && capi != 0 {
		enc.codecAPI = capi
		mfSetCodecAPIBool(capi, &codecAPIAVLowLatencyMode, true)
		// Intel 核显在 CBR 模式下运行中不接受改码率，画质设置和带宽自适应都会失效；PeakConstrainedVBR 可以。
		// 编码器不支持这个模式时保持它的默认值，改不动码率由 SetBitrateKbps 核对后重建兜底。
		mfSetCodecAPIUI4(capi, &codecAPIAVEncRateControlMode, eAVEncCommonRateControlCBR)
		if isHEVC || tryHardware {
			mfSetCodecAPIUI4(capi, &codecAPIAVEncRateControlMode, eAVEncCommonRateControlPeakVBR)
		}
		mfSetCodecAPIUI4(capi, &codecAPIAVEncCommonMeanBitrat, bitrateBps)
		// 周期关键帧只做兜底（10 秒一次），其余关键帧由 PLI/FIR 按需触发。
		mfSetCodecAPIUI4(capi, &codecAPIAVEncMPVGOPSize, uint32(remoteGOPFrames(fps)))
		// 必须关掉 B 帧：它要等后面的画面才能编码，低延迟模式也不会自动关。
		// Intel 核显的 H.265 默认开着，会一直压住约 4 帧，画面晚到约 0.1 秒；WebRTC 实时传输也不使用 B 帧。
		mfSetCodecAPIUI4(capi, &codecAPIAVEncBPictureCount, 0)
		if !isHEVC {
			mfSetCodecAPIBool(capi, &codecAPIAVEncH264CABACEnable, true)
		}
	}

	// 1. Configure Output Media Type (H.265 Main or H.264 Main Profile, Progressive)
	var outMT uintptr
	if hr, _, _ := procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&outMT))); !hrSucceeded(hr) || outMT == 0 {
		cleanup()
		return nil, fmt.Errorf("MFCreateMediaType(out) 失败")
	}
	defer comRelease(&outMT)
	comCall(outMT, 24, uintptr(unsafe.Pointer(&mfMTMajorType)), uintptr(unsafe.Pointer(&mfMediaTypeVideo)))
	comCall(outMT, 24, uintptr(unsafe.Pointer(&mfMTSubtype)), uintptr(unsafe.Pointer(&outSubtype)))
	comCall(outMT, 21, uintptr(unsafe.Pointer(&mfMTAvgBitrate)), uintptr(bitrateBps))
	comCall(outMT, 21, uintptr(unsafe.Pointer(&mfMTInterlaceMode)), mfVideoInterlaceProgressive)
	if isHEVC {
		comCall(outMT, 21, uintptr(unsafe.Pointer(&mfMTMPEG2Profile)), eAVEncH265VProfileMain)
	} else {
		comCall(outMT, 21, uintptr(unsafe.Pointer(&mfMTMPEG2Profile)), eAVEncH264VProfileMain)
	}
	comCall(outMT, 22, uintptr(unsafe.Pointer(&mfMTFrameSize)), uintptr(packUINT64Pair(uint32(width), uint32(height))))
	comCall(outMT, 22, uintptr(unsafe.Pointer(&mfMTFrameRate)), uintptr(packUINT64Pair(uint32(fps), 1)))
	comCall(outMT, 22, uintptr(unsafe.Pointer(&mfMTPixelAspectRatio)), uintptr(packUINT64Pair(1, 1)))

	if hr := comCall(mft, 16, 0, outMT, 0); !hrSucceeded(hr) { // IMFTransform::SetOutputType
		cleanup()
		return nil, fmt.Errorf("SetOutputType(hevc=%v) 失败 (hr=0x%x)", isHEVC, uint32(hr))
	}

	// 2. Configure Input Media Type (NV12)
	var inMT uintptr
	if hr, _, _ := procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&inMT))); !hrSucceeded(hr) || inMT == 0 {
		cleanup()
		return nil, fmt.Errorf("MFCreateMediaType(in) 失败")
	}
	defer comRelease(&inMT)
	comCall(inMT, 24, uintptr(unsafe.Pointer(&mfMTMajorType)), uintptr(unsafe.Pointer(&mfMediaTypeVideo)))
	comCall(inMT, 24, uintptr(unsafe.Pointer(&mfMTSubtype)), uintptr(unsafe.Pointer(&mfVideoFormatNV12)))
	comCall(inMT, 21, uintptr(unsafe.Pointer(&mfMTInterlaceMode)), mfVideoInterlaceProgressive)
	comCall(inMT, 21, uintptr(unsafe.Pointer(&mfMTDefaultStride)), uintptr(uint32(width)))
	comCall(inMT, 22, uintptr(unsafe.Pointer(&mfMTFrameSize)), uintptr(packUINT64Pair(uint32(width), uint32(height))))
	comCall(inMT, 22, uintptr(unsafe.Pointer(&mfMTFrameRate)), uintptr(packUINT64Pair(uint32(fps), 1)))
	comCall(inMT, 22, uintptr(unsafe.Pointer(&mfMTPixelAspectRatio)), uintptr(packUINT64Pair(1, 1)))

	if hr := comCall(mft, 15, 0, inMT, 0); !hrSucceeded(hr) { // IMFTransform::SetInputType
		cleanup()
		return nil, fmt.Errorf("SetInputType(NV12) 失败 (hr=0x%x)", uint32(hr))
	}

	// Re-apply low-latency & bitrate after SetInputType (some hardware MFTs apply CodecAPI only after types are set)
	if enc.codecAPI != 0 {
		mfSetCodecAPIBool(enc.codecAPI, &codecAPIAVLowLatencyMode, true)
		mfSetCodecAPIUI4(enc.codecAPI, &codecAPIAVEncCommonMeanBitrat, bitrateBps)
	}

	enc.refreshOutputStreamInfo()

	// Notify MFT to start streaming
	comCall(mft, 23, mftMessageNotifyBeginStream, 0)   // ProcessMessage
	comCall(mft, 23, mftMessageNotifyStartOfStream, 0) // ProcessMessage

	return enc, nil
}

func (e *winMFH264Encoder) refreshOutputStreamInfo() {
	var osi mftOutputStreamInfo
	if hrSucceeded(comCall(e.mft, 7, 0, uintptr(unsafe.Pointer(&osi)))) { // GetOutputStreamInfo
		e.providesSample = (osi.Flags & (mftOutputStreamProvidesSamples | mftOutputStreamCanProvideSamples)) != 0
		e.outBufSize = osi.Size
		if e.outBufSize < 262144 {
			e.outBufSize = 262144
		}
	} else {
		e.outBufSize = 524288
	}
}

func (e *winMFH264Encoder) SetBitrateKbps(kbps int) {
	if e == nil || e.codecAPI == 0 || kbps <= 0 {
		return
	}
	if kbps < 1000 {
		kbps = 1000
	}
	kbps = min(kbps, remoteMaxBitrateKbps)
	bps := uint32(kbps * 1000)
	if bps == e.bitrateBps || e.rateStuck {
		return
	}
	e.bitrateBps = bps
	mfSetCodecAPIUI4(e.codecAPI, &codecAPIAVEncCommonMeanBitrat, bps)
	// 有的编码器运行中不接受改码率：返回「成功」，读回来还是旧值。不读回来核对就会一直停在起步码率。
	if got, ok := mfGetCodecAPIUI4(e.codecAPI, &codecAPIAVEncCommonMeanBitrat); ok && got != bps {
		e.rateStuck, e.bitrateBps = true, got
		log.Printf("native-remote: 编码器不接受运行中改码率（目标 %dkbps，实际 %dkbps），改为重建编码器", bps/1000, got/1000)
	}
}

// needsRateRebuild 报告是否只能靠重建编码器来接近目标码率。
func (e *winMFH264Encoder) needsRateRebuild(targetKbps int, since time.Duration) bool {
	return e != nil && e.rateStuck && remoteRateRebuildDue(int(e.bitrateBps/1000), min(targetKbps, remoteMaxBitrateKbps), since)
}

func (e *winMFH264Encoder) ForceKeyFrame() {
	if e == nil || e.codecAPI == 0 {
		return
	}
	mfSetCodecAPIUI4(e.codecAPI, &codecAPIAVEncForceKeyFrame, 1)
}

func (e *winMFH264Encoder) EncodeNV12(nv12 []byte, forceKey bool, stopCh <-chan struct{}) ([][]byte, []bool, error) {
	if e == nil || e.mft == 0 {
		return nil, nil, fmt.Errorf("MF H.264 编码器未初始化")
	}
	if forceKey {
		e.ForceKeyFrame()
	}

	var sample uintptr
	if hr, _, _ := procMFCreateSample.Call(uintptr(unsafe.Pointer(&sample))); !hrSucceeded(hr) || sample == 0 {
		return nil, nil, fmt.Errorf("MFCreateSample 失败")
	}
	defer comRelease(&sample)

	var buf uintptr
	if hr, _, _ := procMFCreateMemoryBuffer.Call(uintptr(len(nv12)), uintptr(unsafe.Pointer(&buf))); !hrSucceeded(hr) || buf == 0 {
		return nil, nil, fmt.Errorf("MFCreateMemoryBuffer 失败")
	}
	defer comRelease(&buf)

	var dstPtr uintptr
	if hr := comCall(buf, 3, uintptr(unsafe.Pointer(&dstPtr)), 0, 0); !hrSucceeded(hr) || dstPtr == 0 { // IMFMediaBuffer::Lock
		return nil, nil, fmt.Errorf("IMFMediaBuffer::Lock 失败 (hr=0x%x)", uint32(hr))
	}
	copy(ptrToByteSlice(dstPtr, len(nv12)), nv12)
	comCall(buf, 4)                     // Unlock
	comCall(buf, 6, uintptr(len(nv12))) // SetCurrentLength
	comCall(sample, 42, buf)            // IMFSample::AddBuffer

	durHns := int64(10_000_000 / max(1, e.fps))
	ptsHns := e.frameIndex * durHns
	e.frameIndex++
	comCall(sample, 36, uintptr(ptsHns)) // SetSampleTime
	comCall(sample, 38, uintptr(durHns)) // SetSampleDuration

	if e.isAsync {
		return e.encodeAsync(sample, stopCh)
	}
	return e.encodeSync(sample)
}

func (e *winMFH264Encoder) encodeSync(inSample uintptr) ([][]byte, []bool, error) {
	if hr := comCall(e.mft, 24, 0, inSample, 0); !hrSucceeded(hr) { // IMFTransform::ProcessInput
		return nil, nil, fmt.Errorf("MFT ProcessInput 失败 (hr=0x%x)", uint32(hr))
	}
	return e.drainSyncOutputs()
}

func (e *winMFH264Encoder) encodeAsync(inSample uintptr, stopCh <-chan struct{}) ([][]byte, []bool, error) {
	// Strictly preserve the 1:1 METransformNeedInput / ProcessInput contract using bounded non-blocking polling
	// so StopCapture() can never deadlock on GetEvent(0) and queued NeedInput tokens are never dropped.
	var frames [][]byte
	var keys []bool
	fed := false

	feedIfReady := func() error {
		if fed || e.pendingNeedInput <= 0 {
			return nil
		}
		if phr := comCall(e.mft, 24, 0, inSample, 0); !hrSucceeded(phr) {
			return fmt.Errorf("Async MFT ProcessInput 失败 (hr=0x%x)", uint32(phr))
		}
		e.pendingNeedInput--
		fed = true
		return nil
	}
	if err := feedIfReady(); err != nil {
		return nil, nil, err
	}

	inputDeadline := time.Now().Add(250 * time.Millisecond)
	var outDeadline time.Time
	var spinUntil time.Time
	if fed {
		now := time.Now()
		outDeadline = now.Add(25 * time.Millisecond)
		spinUntil = now.Add(2 * time.Millisecond)
	}

	for {
		select {
		case <-stopCh:
			return frames, keys, nil
		default:
		}

		var ev uintptr
		hr := comCall(e.eventGen, 3, mfEventFlagNoWait, uintptr(unsafe.Pointer(&ev))) // GetEvent(NO_WAIT)
		if uint32(hr) == mfErrNoEventsAvailable {
			now := time.Now()
			if fed {
				if len(frames) > 0 || now.After(outDeadline) {
					return frames, keys, nil
				}
				// GPU hardware MFTs (NVENC/QSV/AMF) typically finish in 0.8-2ms: spin-yield briefly
				// before sleeping 1ms so frames avoid OS timer wake-up jitter.
				if now.Before(spinUntil) {
					runtime.Gosched()
					continue
				}
			} else if now.After(inputDeadline) {
				return frames, keys, fmt.Errorf("Async MFT 等待 METransformNeedInput 超时")
			}
			time.Sleep(1 * time.Millisecond)
			continue
		}
		if !hrSucceeded(hr) || ev == 0 {
			return frames, keys, fmt.Errorf("Async MFT GetEvent 失败 (hr=0x%x)", uint32(hr))
		}

		var evType uint32
		comCall(ev, 33, uintptr(unsafe.Pointer(&evType))) // IMFMediaEvent::GetType
		comRelease(&ev)

		switch evType {
		case meError:
			return frames, keys, fmt.Errorf("Async MFT 报告 MEError")
		case meTransformNeedInput:
			e.pendingNeedInput++
			if !fed {
				if err := feedIfReady(); err != nil {
					return frames, keys, err
				}
				now := time.Now()
				outDeadline = now.Add(25 * time.Millisecond)
				spinUntil = now.Add(2 * time.Millisecond)
			}
		case meTransformHaveOutput:
			data, isKey, perr := e.pullOneOutput()
			if perr == errMFNeedMoreInput {
				continue
			}
			if perr != nil {
				return frames, keys, perr
			}
			if len(data) > 0 {
				frames = append(frames, data)
				keys = append(keys, isKey)
			}
			if fed && len(frames) > 0 {
				return frames, keys, nil
			}
		}
	}
}

func (e *winMFH264Encoder) drainSyncOutputs() ([][]byte, []bool, error) {
	var frames [][]byte
	var keys []bool
	for i := 0; i < 8; i++ {
		data, isKey, err := e.pullOneOutput()
		if err == errMFNeedMoreInput {
			break
		}
		if err != nil {
			return frames, keys, err
		}
		if len(data) > 0 {
			frames = append(frames, data)
			keys = append(keys, isKey)
		}
	}
	return frames, keys, nil
}

var errMFNeedMoreInput = fmt.Errorf("need more input")

func (e *winMFH264Encoder) negotiateOutputTypeOnStreamChange() {
	wantSubtype := mfVideoFormatH264
	if e.isHEVC {
		wantSubtype = mfVideoFormatHEVC
	}
	var chosenMT uintptr
	var fallbackMT uintptr
	for typeIdx := uintptr(0); typeIdx < 8; typeIdx++ {
		var candMT uintptr
		if !hrSucceeded(comCall(e.mft, 14, 0, typeIdx, uintptr(unsafe.Pointer(&candMT)))) || candMT == 0 { // GetOutputAvailableType
			break
		}
		if fallbackMT == 0 {
			comCall(candMT, 1) // AddRef
			fallbackMT = candMT
		}
		var sub winGUID
		if hrSucceeded(comCall(candMT, 10, uintptr(unsafe.Pointer(&mfMTSubtype)), uintptr(unsafe.Pointer(&sub)))) && sub == wantSubtype { // IMFAttributes::GetGUID
			chosenMT = candMT
			break
		}
		comRelease(&candMT)
	}
	if chosenMT == 0 {
		chosenMT = fallbackMT
		fallbackMT = 0
	} else {
		comRelease(&fallbackMT)
	}
	if chosenMT == 0 {
		return
	}
	defer comRelease(&chosenMT)

	comCall(e.mft, 16, 0, chosenMT, 0) // IMFTransform::SetOutputType
	e.refreshOutputStreamInfo()

	// Seed cached VPS/SPS/PPS from MF_MT_MPEG_SEQUENCE_HEADER if the hardware MFT supplies out-of-band headers
	var blobSize uint32
	if hrSucceeded(comCall(chosenMT, 14, uintptr(unsafe.Pointer(&mfMTMPEGSequenceHeader)), uintptr(unsafe.Pointer(&blobSize)))) && blobSize > 0 && blobSize <= 65536 { // GetBlobSize
		hdr := make([]byte, blobSize)
		var copied uint32
		if hrSucceeded(comCall(chosenMT, 15, uintptr(unsafe.Pointer(&mfMTMPEGSequenceHeader)), uintptr(unsafe.Pointer(&hdr[0])), uintptr(blobSize), uintptr(unsafe.Pointer(&copied)))) && copied > 0 { // GetBlob
			seq := hdr[:copied]
			if e.isHEVC {
				_, _, nextVPS, nextSPS, nextPPS := ensureH265AnnexBKeyHasParamSets(seq, e.cachedVPS, e.cachedSPS, e.cachedPPS)
				e.cachedVPS = nextVPS
				e.cachedSPS = nextSPS
				e.cachedPPS = nextPPS
			} else {
				_, _, nextSPS, nextPPS := ensureAnnexBKeyHasParamSets(seq, e.cachedSPS, e.cachedPPS)
				e.cachedSPS = nextSPS
				e.cachedPPS = nextPPS
			}
		}
	}
}

func (e *winMFH264Encoder) pullOneOutput() ([]byte, bool, error) {
	// Async hardware MFTs (Intel QSV / AMD AMF / NVENC) emit METransformHaveOutput ONCE and return
	// MF_E_TRANSFORM_STREAM_CHANGE on the initial ProcessOutput call; we MUST renegotiate the output
	// media type and retry ProcessOutput immediately inside this call instead of returning early.
	for attempt := 0; attempt < 3; attempt++ {
		var outData mftOutputDataBuffer
		var allocSample, allocBuf uintptr
		if !e.providesSample {
			if hr, _, _ := procMFCreateSample.Call(uintptr(unsafe.Pointer(&allocSample))); !hrSucceeded(hr) || allocSample == 0 {
				return nil, false, fmt.Errorf("MFCreateSample(out) 失败")
			}
			if hr, _, _ := procMFCreateMemoryBuffer.Call(uintptr(e.outBufSize), uintptr(unsafe.Pointer(&allocBuf))); !hrSucceeded(hr) || allocBuf == 0 {
				comRelease(&allocSample)
				return nil, false, fmt.Errorf("MFCreateMemoryBuffer(out) 失败")
			}
			comCall(allocSample, 42, allocBuf) // AddBuffer
			outData.Sample = allocSample
		}

		releaseAttemptAllocs := func() {
			comRelease(&allocBuf)
			comRelease(&allocSample)
		}

		var status uint32
		hr := comCall(e.mft, 25, 0, 1, uintptr(unsafe.Pointer(&outData)), uintptr(unsafe.Pointer(&status))) // ProcessOutput
		if outData.Events != 0 {
			comRelease(&outData.Events)
		}
		if uint32(hr) == mfErrTransformNeedMoreInput {
			if e.providesSample && outData.Sample != 0 {
				comRelease(&outData.Sample)
			}
			releaseAttemptAllocs()
			return nil, false, errMFNeedMoreInput
		}
		if uint32(hr) == mfErrTransformStreamChange || (outData.Status&mftOutputDataBufferFormatChange) != 0 {
			if e.providesSample && outData.Sample != 0 {
				comRelease(&outData.Sample)
			}
			releaseAttemptAllocs()
			e.negotiateOutputTypeOnStreamChange()
			continue
		}
		if !hrSucceeded(hr) {
			if e.providesSample && outData.Sample != 0 {
				comRelease(&outData.Sample)
			}
			releaseAttemptAllocs()
			return nil, false, fmt.Errorf("MFT ProcessOutput 失败 (hr=0x%x)", uint32(hr))
		}
		if outData.Sample == 0 {
			releaseAttemptAllocs()
			return nil, false, nil
		}

		var cleanPoint uint32
		_ = comCall(outData.Sample, 7, uintptr(unsafe.Pointer(&mfSampleExtCleanPoint)), uintptr(unsafe.Pointer(&cleanPoint)))

		var contigBuf uintptr
		chr := comCall(outData.Sample, 41, uintptr(unsafe.Pointer(&contigBuf))) // ConvertToContiguousBuffer
		if e.providesSample {
			comRelease(&outData.Sample)
		}
		releaseAttemptAllocs()
		if !hrSucceeded(chr) || contigBuf == 0 {
			return nil, false, nil
		}

		var ptr uintptr
		var curLen uint32
		lhr := comCall(contigBuf, 3, uintptr(unsafe.Pointer(&ptr)), 0, uintptr(unsafe.Pointer(&curLen)))
		if !hrSucceeded(lhr) || ptr == 0 {
			comRelease(&contigBuf)
			return nil, false, nil
		}
		var raw []byte
		if curLen > 0 {
			raw = make([]byte, curLen)
			copy(raw, ptrToByteSlice(ptr, int(curLen)))
		}
		comCall(contigBuf, 4) // Always Unlock even when curLen == 0
		comRelease(&contigBuf)
		if len(raw) == 0 {
			return nil, false, nil
		}

		if e.isHEVC {
			out, hasIRAP, nextVPS, nextSPS, nextPPS := ensureH265AnnexBKeyHasParamSets(raw, e.cachedVPS, e.cachedSPS, e.cachedPPS)
			e.cachedVPS = nextVPS
			e.cachedSPS = nextSPS
			e.cachedPPS = nextPPS
			isKey := hasIRAP || cleanPoint != 0
			return out, isKey, nil
		}
		out, hasIDR, nextSPS, nextPPS := ensureAnnexBKeyHasParamSets(raw, e.cachedSPS, e.cachedPPS)
		e.cachedSPS = nextSPS
		e.cachedPPS = nextPPS
		isKey := hasIDR || cleanPoint != 0
		return out, isKey, nil
	}
	return nil, false, nil
}

func (e *winMFH264Encoder) Close() {
	if e == nil {
		return
	}
	if e.mft != 0 {
		comCall(e.mft, 23, mftMessageNotifyEndStream, 0)
		comCall(e.mft, 23, mftMessageCommandFlush, 0)
	}
	comRelease(&e.eventGen)
	comRelease(&e.codecAPI)
	comRelease(&e.mft)
	if e.activate != 0 {
		comCall(e.activate, 34) // IMFActivate::ShutdownObject releases GPU encoder session & VRAM
		comRelease(&e.activate)
	}
	if e.mfStarted {
		e.mfStarted = false
		procMFShutdown.Call()
	}
}
