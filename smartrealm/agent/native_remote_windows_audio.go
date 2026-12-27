//go:build windows

package main

import (
	"fmt"
	"log"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

// Pure-Go (CGO_ENABLED=0) Windows WASAPI System Audio Loopback -> 48kHz Stereo Opus.
// Priority:
//   1. Windows 10 (Build 20348+) / Windows 11 Process-Loopback (VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
//      with EXCLUDE_TARGET_PROCESS_TREE on our own PID): captures ALL system audio BEFORE
//      IAudioEndpointVolume::SetMute so "被控端静音运行" silences host speakers while the remote
//      viewer still hears full 48kHz stereo audio, and seamlessly follows output device switches!
//   2. Classic Endpoint Loopback (IMMDevice::Activate(IAudioClient)) fallback on older Windows 10.
// All COM vtable slots, GUIDs & struct layouts are verified against mmdeviceapi.h, audioclient.h
// and audioclientactivationparams.h (and asserted in native_remote_windows_abi_test.go).

var (
	modMMDevAPI                     = syscall.NewLazyDLL("mmdevapi.dll")
	procActivateAudioInterfaceAsync = modMMDevAPI.NewProc("ActivateAudioInterfaceAsync")

	clsidMMDeviceEnumerator = winGUID{0xbcde0395, 0xe52f, 0x467c, [8]byte{0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}}
	iidIUnknown             = winGUID{0x00000000, 0x0000, 0x0000, [8]byte{0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}}
	iidIAgileObject         = winGUID{0x94ea2b94, 0xe9cc, 0x49e0, [8]byte{0xc0, 0xff, 0xee, 0x64, 0xca, 0x8f, 0x5b, 0x90}}
	iidIActivateAudioCB     = winGUID{0x41d949ab, 0x9862, 0x444a, [8]byte{0x80, 0xf6, 0xc2, 0x61, 0x33, 0x4d, 0xa5, 0xeb}}
	iidIMMDeviceEnumerator  = winGUID{0xa95664d2, 0x9614, 0x4f35, [8]byte{0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}}
	iidIAudioClient         = winGUID{0x1cb9ad4c, 0xdbfa, 0x4c32, [8]byte{0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}}
	iidIAudioCaptureClient  = winGUID{0xc8adbd64, 0xe71e, 0x48a0, [8]byte{0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}}
	iidIAudioEndpointVolume = winGUID{0x5cdf2c82, 0x841e, 0x4546, [8]byte{0x97, 0x22, 0x0c, 0xf7, 0x40, 0x78, 0x22, 0x9a}}

	ksSubFormatIEEEFloat = winGUID{0x00000003, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
	ksSubFormatPCM       = winGUID{0x00000001, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
)

const (
	wasapiERender                           = 0
	wasapiEConsole                          = 0
	wasapiShareModeShared                   = 0
	wasapiStreamFlagsLoopback               = 0x00020000
	wasapiBufferFlagsSilent                 = 0x00000002
	wasapiErrDeviceInvalidated              = 0x88890004
	waveFormatPCM                           = 0x0001
	waveFormatIEEEFloat                     = 0x0003
	waveFormatExtensible                    = 0xFFFE
	vtBlob                                  = 65
	audioClientActivationTypeProcessLoop    = 1
	processLoopbackModeExcludeTargetTree    = 1
	virtualAudioDeviceProcessLoopback       = `VAD\Process_Loopback`
	hrENoInterface                          = 0x80004002
)

type winAudioClientProcessLoopbackParams struct {
	TargetProcessID     uint32
	ProcessLoopbackMode uint32
}

type winAudioClientActivationParams struct {
	ActivationType        uint32
	ProcessLoopbackParams winAudioClientProcessLoopbackParams
}

// Win64 PROPVARIANT layout for VT_BLOB (24 bytes total: 8B header + 4B cbSize + 4B pad + 8B pBlobData).
type winPROPVARIANTBlob struct {
	VT        uint16
	Res1      uint16
	Res2      uint16
	Res3      uint16
	CbSize    uint32
	_pad      uint32
	PBlobData uintptr
}

type winActHandlerVtbl struct {
	QueryInterface    uintptr
	AddRef            uintptr
	Release           uintptr
	ActivateCompleted uintptr
}

type winActHandlerCOM struct {
	vtbl *winActHandlerVtbl
}

// Package-level static COM completion handler (never GC-moved, uses only 4 permanent syscall callbacks total).
var (
	winActMu            sync.Mutex
	winActInitOnce      sync.Once
	winActVtbl          winActHandlerVtbl
	winActObj           winActHandlerCOM
	winActRefCount      atomic.Int32
	winActDoneMu        sync.Mutex
	winActDoneCh        chan struct{}
	winActInFlight      bool
	winActHR            uintptr
	winActAudioClient   uintptr
	winProcLoopbackSkip atomic.Bool
)

func initWinActHandler() {
	winActInitOnce.Do(func() {
		winActVtbl = winActHandlerVtbl{
			QueryInterface: syscall.NewCallback(func(this, riid, ppv uintptr) uintptr {
				if ppv == 0 || riid == 0 {
					return 0x80004003 // E_POINTER
				}
				guid := *(*winGUID)(ptrFromAddr(riid))
				if guid == iidIUnknown || guid == iidIActivateAudioCB || guid == iidIAgileObject {
					*(*uintptr)(ptrFromAddr(ppv)) = this
					winActRefCount.Add(1)
					return 0 // S_OK
				}
				*(*uintptr)(ptrFromAddr(ppv)) = 0
				return hrENoInterface
			}),
			AddRef: syscall.NewCallback(func(_ uintptr) uintptr {
				return uintptr(winActRefCount.Add(1))
			}),
			Release: syscall.NewCallback(func(_ uintptr) uintptr {
				v := winActRefCount.Add(-1)
				if v < 0 {
					return 0
				}
				return uintptr(v)
			}),
			ActivateCompleted: syscall.NewCallback(func(_ uintptr, asyncOp uintptr) uintptr {
				var hrAct uintptr
				var punk uintptr
				if asyncOp != 0 {
					// IActivateAudioInterfaceAsyncOperation::GetActivateResult (slot 3)
					hrGet := comCall(asyncOp, 3, uintptr(unsafe.Pointer(&hrAct)), uintptr(unsafe.Pointer(&punk)))
					if !hrSucceeded(hrGet) {
						hrAct = hrGet
					}
				}
				var client uintptr
				if hrSucceeded(hrAct) && punk != 0 {
					qhr := comQueryInterface(punk, &iidIAudioClient, &client)
					if !hrSucceeded(qhr) {
						hrAct = qhr
						client = 0
					}
					comRelease(&punk)
				}
				winActDoneMu.Lock()
				ch := winActDoneCh
				if ch != nil {
					winActHR = hrAct
					winActAudioClient = client
					winActDoneCh = nil
					winActInFlight = false
					winActDoneMu.Unlock()
					close(ch)
				} else {
					winActInFlight = false
					winActDoneMu.Unlock()
					comRelease(&client)
				}
				return 0 // S_OK
			}),
		}
		winActObj.vtbl = &winActVtbl
	})
}

func activateWinProcessLoopbackClient(stopCh <-chan struct{}) (uintptr, error) {
	if winProcLoopbackSkip.Load() {
		return 0, fmt.Errorf("process loopback unavailable")
	}
	if err := procActivateAudioInterfaceAsync.Find(); err != nil {
		winProcLoopbackSkip.Store(true)
		return 0, fmt.Errorf("ActivateAudioInterfaceAsync 不可用: %w", err)
	}
	initWinActHandler()

	devUTF16, err := syscall.UTF16PtrFromString(virtualAudioDeviceProcessLoopback)
	if err != nil {
		return 0, err
	}

	winActMu.Lock()
	defer winActMu.Unlock()

	doneCh := make(chan struct{})
	winActDoneMu.Lock()
	if winActInFlight {
		winActDoneMu.Unlock()
		return 0, fmt.Errorf("previous ProcessLoopback activation still in flight")
	}
	winActInFlight = true
	winActDoneCh = doneCh
	winActHR = 0x80004005 // E_FAIL default
	winActAudioClient = 0
	winActDoneMu.Unlock()
	winActRefCount.Store(1)

	// Exclude our own PID tree so we capture all other system apps pre-endpoint-mute without self-echo.
	params := winAudioClientActivationParams{
		ActivationType: audioClientActivationTypeProcessLoop,
		ProcessLoopbackParams: winAudioClientProcessLoopbackParams{
			TargetProcessID:     uint32(os.Getpid()),
			ProcessLoopbackMode: processLoopbackModeExcludeTargetTree,
		},
	}
	propVar := winPROPVARIANTBlob{
		VT:        vtBlob,
		CbSize:    uint32(unsafe.Sizeof(params)),
		PBlobData: uintptr(unsafe.Pointer(&params)),
	}

	var asyncOp uintptr
	hr, _, _ := procActivateAudioInterfaceAsync.Call(
		uintptr(unsafe.Pointer(devUTF16)),
		uintptr(unsafe.Pointer(&iidIAudioClient)),
		uintptr(unsafe.Pointer(&propVar)),
		uintptr(unsafe.Pointer(&winActObj)),
		uintptr(unsafe.Pointer(&asyncOp)),
	)
	runtime.KeepAlive(&params)
	runtime.KeepAlive(&propVar)
	if !hrSucceeded(hr) {
		winActDoneMu.Lock()
		winActDoneCh = nil
		winActInFlight = false
		leaked := winActAudioClient
		winActAudioClient = 0
		winActDoneMu.Unlock()
		comRelease(&leaked)
		comRelease(&asyncOp)
		// E_NOTIMPL / E_INVALIDARG / E_NOINTERFACE on pre-20348 Windows 10 -> remember permanently
		if uint32(hr) == 0x80004001 || uint32(hr) == 0x80070057 || uint32(hr) == hrENoInterface {
			winProcLoopbackSkip.Store(true)
		}
		return 0, fmt.Errorf("ActivateAudioInterfaceAsync 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&asyncOp)

	timer := time.NewTimer(2500 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-doneCh:
	case <-stopCh:
		winActDoneMu.Lock()
		winActDoneCh = nil
		c := winActAudioClient
		winActAudioClient = 0
		winActDoneMu.Unlock()
		comRelease(&c)
		return 0, fmt.Errorf("stopped")
	case <-timer.C:
		winActDoneMu.Lock()
		winActDoneCh = nil
		c := winActAudioClient
		winActAudioClient = 0
		winActDoneMu.Unlock()
		comRelease(&c)
		return 0, fmt.Errorf("ActivateAudioInterfaceAsync 等待超时")
	}

	winActDoneMu.Lock()
	actHR := winActHR
	client := winActAudioClient
	winActAudioClient = 0
	winActDoneMu.Unlock()
	if !hrSucceeded(actHR) || client == 0 {
		if uint32(actHR) == 0x80004001 || uint32(actHR) == 0x80070057 {
			winProcLoopbackSkip.Store(true)
		}
		return 0, fmt.Errorf("ProcessLoopback 激活结果失败 (hr=0x%x)", uint32(actHR))
	}
	return client, nil
}

// Flattened 40-byte layout matching Windows mmreg.h (#pragma pack(push, 1)) WAVEFORMATEXTENSIBLE.
// Using embedded winWAVEFORMATEX in Go would pad to 20B and shift SubFormat from offset 24 to 28!
type winWAVEFORMATEX struct {
	FormatTag      uint16
	Channels       uint16
	SamplesPerSec  uint32
	AvgBytesPerSec uint32
	BlockAlign     uint16
	BitsPerSample  uint16
	Size           uint16
}

type winWAVEFORMATEXTENSIBLE struct {
	FormatTag      uint16  // offset 0
	Channels       uint16  // offset 2
	SamplesPerSec  uint32  // offset 4
	AvgBytesPerSec uint32  // offset 8
	BlockAlign     uint16  // offset 12
	BitsPerSample  uint16  // offset 14
	Size           uint16  // offset 16
	ValidBits      uint16  // offset 18
	ChannelMask    uint32  // offset 20
	SubFormat      winGUID // offset 24 (total 40 bytes)
}

type winWASAPILoopback struct {
	mu      sync.Mutex
	running bool
	stopCh  chan struct{}
	doneCh  chan struct{}
}

func (w *winWASAPILoopback) Start(onAudio func(nativeAudioFrame)) error {
	w.Stop()
	opusEnc, err := newNativeOpusAudioEncoder(onAudio)
	if err != nil {
		return err
	}
	w.mu.Lock()
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	w.stopCh = stopCh
	w.doneCh = doneCh
	w.running = true
	w.mu.Unlock()

	go w.loop(stopCh, doneCh, opusEnc)
	return nil
}

func (w *winWASAPILoopback) Stop() {
	w.mu.Lock()
	if !w.running {
		w.mu.Unlock()
		return
	}
	w.running = false
	ch := w.stopCh
	done := w.doneCh
	w.stopCh = nil
	w.doneCh = nil
	w.mu.Unlock()
	if ch != nil {
		close(ch)
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}

func (w *winWASAPILoopback) loop(stopCh <-chan struct{}, doneCh chan struct{}, opusEnc *nativeOpusAudioEncoder) {
	defer close(doneCh)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	coHR, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	if hrSucceeded(coHR) {
		defer procCoUninitialize.Call()
	}

	for {
		select {
		case <-stopCh:
			return
		default:
		}
		err := runWASAPILoopbackOnce(stopCh, opusEnc)
		select {
		case <-stopCh:
			return
		default:
		}
		if err != nil {
			log.Printf("native-remote: Windows WASAPI loopback reconnecting (%v)", err)
		}
		t := time.NewTimer(1500 * time.Millisecond)
		select {
		case <-stopCh:
			t.Stop()
			return
		case <-t.C:
		}
	}
}

func runWASAPILoopbackOnce(stopCh <-chan struct{}, opusEnc *nativeOpusAudioEncoder) error {
	// Buffer duration: 40ms in 100-ns units (400,000)
	const bufDurHns = 400_000

	var enumerator uintptr
	var mmDev uintptr
	var audioClient uintptr
	var mixFmtPtr uintptr
	var activeDevID string
	var sampleRate, channels int
	var isFloat, isPCM16 bool
	usingProcLoopback := false

	defer func() {
		if mixFmtPtr != 0 {
			procCoTaskMemFree.Call(mixFmtPtr)
		}
		comRelease(&audioClient)
		comRelease(&mmDev)
		comRelease(&enumerator)
	}()

	// Attempt 1 (Win10 20348+ / Win11): Process-Loopback pre-endpoint-mute capture!
	// Keeps streaming audio to the remote viewer even when "被控端静音运行" mutes host speakers.
	if plClient, plErr := activateWinProcessLoopbackClient(stopCh); plErr == nil && plClient != 0 {
		// Process-Loopback does not implement GetMixFormat (E_NOTIMPL); supply 48kHz stereo 16-bit PCM directly.
		pcmFmt := winWAVEFORMATEX{
			FormatTag:      waveFormatPCM,
			Channels:       2,
			SamplesPerSec:  48000,
			AvgBytesPerSec: 48000 * 2 * 2,
			BlockAlign:     4,
			BitsPerSample:  16,
			Size:           0,
		}
		ihr := comCall(plClient, 3, wasapiShareModeShared, wasapiStreamFlagsLoopback, bufDurHns, 0, uintptr(unsafe.Pointer(&pcmFmt)), 0)
		runtime.KeepAlive(&pcmFmt)
		if hrSucceeded(ihr) {
			audioClient = plClient
			sampleRate = 48000
			channels = 2
			isPCM16 = true
			usingProcLoopback = true
		} else {
			comRelease(&plClient)
			log.Printf("native-remote: Windows Process-Loopback Initialize failed (hr=0x%x) — falling back to endpoint loopback", uint32(ihr))
		}
	}

	// Attempt 2: Classic Endpoint Loopback fallback (older Windows 10 or if Process-Loopback unavailable)
	if !usingProcLoopback {
		hr, _, _ := procCoCreateInstance.Call(
			uintptr(unsafe.Pointer(&clsidMMDeviceEnumerator)),
			0,
			clsctxAll,
			uintptr(unsafe.Pointer(&iidIMMDeviceEnumerator)),
			uintptr(unsafe.Pointer(&enumerator)),
		)
		if !hrSucceeded(hr) || enumerator == 0 {
			return fmt.Errorf("CoCreateInstance(MMDeviceEnumerator) 失败 (hr=0x%x)", uint32(hr))
		}

		if hr = comCall(enumerator, 4, wasapiERender, wasapiEConsole, uintptr(unsafe.Pointer(&mmDev))); !hrSucceeded(hr) || mmDev == 0 {
			return fmt.Errorf("GetDefaultAudioEndpoint 失败 (hr=0x%x)", uint32(hr))
		}
		activeDevID = winGetEndpointID(mmDev)

		if hr = comCall(mmDev, 3, uintptr(unsafe.Pointer(&iidIAudioClient)), clsctxAll, 0, uintptr(unsafe.Pointer(&audioClient))); !hrSucceeded(hr) || audioClient == 0 {
			return fmt.Errorf("IMMDevice::Activate(IAudioClient) 失败 (hr=0x%x)", uint32(hr))
		}

		if hr = comCall(audioClient, 8, uintptr(unsafe.Pointer(&mixFmtPtr))); !hrSucceeded(hr) || mixFmtPtr == 0 {
			return fmt.Errorf("IAudioClient::GetMixFormat 失败 (hr=0x%x)", uint32(hr))
		}

		wf := (*winWAVEFORMATEX)(ptrFromAddr(mixFmtPtr))
		sampleRate = int(wf.SamplesPerSec)
		channels = int(wf.Channels)
		bits := int(wf.BitsPerSample)
		isFloat = wf.FormatTag == waveFormatIEEEFloat && bits == 32
		isPCM16 = wf.FormatTag == waveFormatPCM && bits == 16
		if wf.FormatTag == waveFormatExtensible && wf.Size >= 22 {
			ext := (*winWAVEFORMATEXTENSIBLE)(ptrFromAddr(mixFmtPtr))
			isFloat = ext.SubFormat == ksSubFormatIEEEFloat && bits == 32
			isPCM16 = ext.SubFormat == ksSubFormatPCM && bits == 16
		}
		if !isFloat && !isPCM16 {
			return fmt.Errorf("不支持的 WASAPI 音频格式 (tag=0x%x bits=%d ch=%d rate=%d)", wf.FormatTag, bits, channels, sampleRate)
		}
		if sampleRate <= 0 || channels <= 0 {
			return fmt.Errorf("无效的 WASAPI 采样参数 (%dHz/%dch)", sampleRate, channels)
		}

		if hr = comCall(audioClient, 3, wasapiShareModeShared, wasapiStreamFlagsLoopback, bufDurHns, 0, mixFmtPtr, 0); !hrSucceeded(hr) {
			return fmt.Errorf("IAudioClient::Initialize(LOOPBACK) 失败 (hr=0x%x)", uint32(hr))
		}
	}

	var capClient uintptr
	if hr := comCall(audioClient, 14, uintptr(unsafe.Pointer(&iidIAudioCaptureClient)), uintptr(unsafe.Pointer(&capClient))); !hrSucceeded(hr) || capClient == 0 {
		return fmt.Errorf("IAudioClient::GetService(IAudioCaptureClient) 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&capClient)

	if hr := comCall(audioClient, 10); !hrSucceeded(hr) { // IAudioClient::Start
		return fmt.Errorf("IAudioClient::Start 失败 (hr=0x%x)", uint32(hr))
	}
	defer comCall(audioClient, 11) // IAudioClient::Stop

	log.Printf("native-remote: Windows WASAPI system audio loopback started (processLoopback=%v %dHz %dch float=%v)", usingProcLoopback, sampleRate, channels, isFloat)

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	ticksSinceDevCheck := 0
	for {
		select {
		case <-stopCh:
			return nil
		case <-ticker.C:
		}

		// Periodically detect default output device switches when using classic endpoint loopback
		// (Process-Loopback follows default endpoint switches natively inside Windows Audio Engine).
		ticksSinceDevCheck++
		if !usingProcLoopback && ticksSinceDevCheck >= 100 && activeDevID != "" && enumerator != 0 {
			ticksSinceDevCheck = 0
			var defDev uintptr
			if hrSucceeded(comCall(enumerator, 4, wasapiERender, wasapiEConsole, uintptr(unsafe.Pointer(&defDev)))) && defDev != 0 {
				defID := winGetEndpointID(defDev)
				comRelease(&defDev)
				if defID != "" && defID != activeDevID {
					return fmt.Errorf("默认音频输出设备已切换")
				}
			}
		}

		for {
			var nextFrames uint32
			hr := comCall(capClient, 5, uintptr(unsafe.Pointer(&nextFrames))) // GetNextPacketSize
			if uint32(hr) == wasapiErrDeviceInvalidated {
				return fmt.Errorf("默认音频设备已切换")
			}
			if !hrSucceeded(hr) {
				return fmt.Errorf("GetNextPacketSize 失败 (hr=0x%x)", uint32(hr))
			}
			if nextFrames == 0 {
				break
			}

			var dataPtr uintptr
			var numFrames uint32
			var flags uint32
			hr = comCall(capClient, 3, uintptr(unsafe.Pointer(&dataPtr)), uintptr(unsafe.Pointer(&numFrames)), uintptr(unsafe.Pointer(&flags)), 0, 0) // GetBuffer
			if uint32(hr) == wasapiErrDeviceInvalidated {
				return fmt.Errorf("默认音频设备已切换")
			}
			if !hrSucceeded(hr) {
				return fmt.Errorf("IAudioCaptureClient::GetBuffer 失败 (hr=0x%x)", uint32(hr))
			}
			if numFrames == 0 {
				comCall(capClient, 4, 0) // ReleaseBuffer(0) required by IAudioCaptureClient contract
				break
			}

			if (flags&wasapiBufferFlagsSilent) != 0 || dataPtr == 0 {
				frames48k := int(uint64(numFrames) * uint64(remoteAudioSampleRate) / uint64(sampleRate))
				opusEnc.PushSilence(frames48k)
			} else if isFloat {
				total := int(numFrames) * channels
				slice := unsafe.Slice((*float32)(ptrFromAddr(dataPtr)), total)
				opusEnc.PushFloat32(sampleRate, channels, false, slice)
			} else if isPCM16 {
				total := int(numFrames) * channels
				slice := unsafe.Slice((*int16)(ptrFromAddr(dataPtr)), total)
				opusEnc.PushInt16(sampleRate, channels, slice)
			}

			comCall(capClient, 4, uintptr(numFrames)) // ReleaseBuffer
		}
	}
}

var (
	winMuteMu         sync.Mutex
	winSavedMuteValid bool
	winSavedMuteVal   int32
	winSavedMuteDevID string
)

func winReadWideCString(ptr uintptr) string {
	if ptr == 0 {
		return ""
	}
	u16 := ptrToUint16Slice(ptr, 512)
	n := 0
	for n < len(u16) && u16[n] != 0 {
		n++
	}
	return syscall.UTF16ToString(u16[:n])
}

func winGetEndpointID(mmDev uintptr) string {
	if mmDev == 0 {
		return ""
	}
	var idPtr uintptr
	if hrSucceeded(comCall(mmDev, 5, uintptr(unsafe.Pointer(&idPtr)))) && idPtr != 0 { // IMMDevice::GetId
		id := winReadWideCString(idPtr)
		procCoTaskMemFree.Call(idPtr)
		return id
	}
	return ""
}

// winSetSystemMute toggles the Windows playback endpoint mute via IAudioEndpointVolume
// (vtable slots verified against mingw-w64 endpointvolume.h & mmdeviceapi.h:
//  IMMDeviceEnumerator: 4=GetDefaultAudioEndpoint, 5=GetDevice;
//  IMMDevice: 3=Activate, 5=GetId; IAudioEndpointVolume: 14=SetMute, 15=GetMute).
// When muted==false and restoreSaved==true (session disconnect), restores the pre-mute state
// only if we actually saved one; when restoreSaved==false (explicit user unmute), unmutes unconditionally.
func winSetSystemMute(muted, restoreSaved bool) error {
	winMuteMu.Lock()
	defer winMuteMu.Unlock()

	if !muted && restoreSaved && !winSavedMuteValid {
		return nil
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	coHR, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	if hrSucceeded(coHR) {
		defer procCoUninitialize.Call()
	}

	var enumerator uintptr
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidMMDeviceEnumerator)),
		0,
		clsctxAll,
		uintptr(unsafe.Pointer(&iidIMMDeviceEnumerator)),
		uintptr(unsafe.Pointer(&enumerator)),
	)
	if !hrSucceeded(hr) || enumerator == 0 {
		return fmt.Errorf("CoCreateInstance(MMDeviceEnumerator) 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&enumerator)

	activateDefault := func() (uintptr, uintptr, error) {
		var dev uintptr
		if hr = comCall(enumerator, 4, wasapiERender, wasapiEConsole, uintptr(unsafe.Pointer(&dev))); !hrSucceeded(hr) || dev == 0 {
			return 0, 0, fmt.Errorf("GetDefaultAudioEndpoint 失败 (hr=0x%x)", uint32(hr))
		}
		var vol uintptr
		if hr = comCall(dev, 3, uintptr(unsafe.Pointer(&iidIAudioEndpointVolume)), clsctxAll, 0, uintptr(unsafe.Pointer(&vol))); !hrSucceeded(hr) || vol == 0 {
			comRelease(&dev)
			return 0, 0, fmt.Errorf("IMMDevice::Activate(IAudioEndpointVolume) 失败 (hr=0x%x)", uint32(hr))
		}
		return dev, vol, nil
	}

	var mmDev, epVol uintptr
	usedSavedDev := false
	if !muted && winSavedMuteValid && winSavedMuteDevID != "" {
		if idPtr, err := syscall.UTF16PtrFromString(winSavedMuteDevID); err == nil {
			var savedDev uintptr
			if hrSucceeded(comCall(enumerator, 5, uintptr(unsafe.Pointer(idPtr)), uintptr(unsafe.Pointer(&savedDev)))) && savedDev != 0 {
				var savedVol uintptr
				if hrSucceeded(comCall(savedDev, 3, uintptr(unsafe.Pointer(&iidIAudioEndpointVolume)), clsctxAll, 0, uintptr(unsafe.Pointer(&savedVol)))) && savedVol != 0 {
					mmDev = savedDev
					epVol = savedVol
					usedSavedDev = true
				} else {
					comRelease(&savedDev)
				}
			}
		}
	}
	if mmDev == 0 {
		var err error
		mmDev, epVol, err = activateDefault()
		if err != nil {
			return err
		}
	}
	defer func() {
		comRelease(&epVol)
		comRelease(&mmDev)
	}()

	if muted {
		var prev int32
		prevOK := hrSucceeded(comCall(epVol, 15, uintptr(unsafe.Pointer(&prev)))) // GetMute
		devID := winGetEndpointID(mmDev)
		if hr = comCall(epVol, 14, 1, 0); !hrSucceeded(hr) { // SetMute(TRUE, NULL)
			return fmt.Errorf("IAudioEndpointVolume::SetMute(true) 失败 (hr=0x%x)", uint32(hr))
		}
		// Only latch saved state AFTER SetMute succeeded
		if !winSavedMuteValid && prevOK {
			winSavedMuteVal = prev
			winSavedMuteDevID = devID
			winSavedMuteValid = true
		}
		return nil
	}

	restore := uintptr(0)
	if restoreSaved && winSavedMuteValid && winSavedMuteVal != 0 {
		restore = 1
	}
	if hr = comCall(epVol, 14, restore, 0); !hrSucceeded(hr) {
		if usedSavedDev {
			// Saved endpoint may have been unplugged; fall back to current default endpoint
			comRelease(&epVol)
			comRelease(&mmDev)
			var err error
			mmDev, epVol, err = activateDefault()
			if err != nil {
				return err
			}
			if hr = comCall(epVol, 14, restore, 0); !hrSucceeded(hr) {
				return fmt.Errorf("IAudioEndpointVolume::SetMute(false) 失败 (hr=0x%x)", uint32(hr))
			}
		} else {
			return fmt.Errorf("IAudioEndpointVolume::SetMute(false) 失败 (hr=0x%x)", uint32(hr))
		}
	}
	winSavedMuteValid = false
	winSavedMuteDevID = ""
	return nil
}
