//go:build windows

package main

import (
	"fmt"
	"log"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Pure-Go (CGO_ENABLED=0) Windows WASAPI Loopback System Audio Capture -> 48kHz Stereo Opus.
// All COM vtable slots & IIDs are verified against mmdeviceapi.h & audioclient.h.

var (
	clsidMMDeviceEnumerator = winGUID{0xbcde0395, 0xe52f, 0x467c, [8]byte{0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}}
	iidIMMDeviceEnumerator  = winGUID{0xa95664d2, 0x9614, 0x4f35, [8]byte{0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}}
	iidIAudioClient         = winGUID{0x1cb9ad4c, 0xdbfa, 0x4c32, [8]byte{0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}}
	iidIAudioCaptureClient  = winGUID{0xc8adbd64, 0xe71e, 0x48a0, [8]byte{0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}}
	iidIAudioEndpointVolume = winGUID{0x5cdf2c82, 0x841e, 0x4546, [8]byte{0x97, 0x22, 0x0c, 0xf7, 0x40, 0x78, 0x22, 0x9a}}

	ksSubFormatIEEEFloat = winGUID{0x00000003, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
	ksSubFormatPCM       = winGUID{0x00000001, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
)

const (
	wasapiERender                 = 0
	wasapiEConsole                = 0
	wasapiShareModeShared         = 0
	wasapiStreamFlagsLoopback     = 0x00020000
	wasapiBufferFlagsSilent       = 0x00000002
	wasapiErrDeviceInvalidated    = 0x88890004
	waveFormatPCM                 = 0x0001
	waveFormatIEEEFloat           = 0x0003
	waveFormatExtensible          = 0xFFFE
)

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
}

func (w *winWASAPILoopback) Start(onAudio func(nativeAudioFrame)) error {
	w.Stop()
	opusEnc, err := newNativeOpusAudioEncoder(onAudio)
	if err != nil {
		return err
	}
	w.mu.Lock()
	stopCh := make(chan struct{})
	w.stopCh = stopCh
	w.running = true
	w.mu.Unlock()

	go w.loop(stopCh, opusEnc)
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
	w.stopCh = nil
	w.mu.Unlock()
	if ch != nil {
		close(ch)
	}
}

func (w *winWASAPILoopback) loop(stopCh <-chan struct{}, opusEnc *nativeOpusAudioEncoder) {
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

	var mmDev uintptr
	if hr = comCall(enumerator, 4, wasapiERender, wasapiEConsole, uintptr(unsafe.Pointer(&mmDev))); !hrSucceeded(hr) || mmDev == 0 {
		return fmt.Errorf("GetDefaultAudioEndpoint 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&mmDev)

	var audioClient uintptr
	if hr = comCall(mmDev, 3, uintptr(unsafe.Pointer(&iidIAudioClient)), clsctxAll, 0, uintptr(unsafe.Pointer(&audioClient))); !hrSucceeded(hr) || audioClient == 0 {
		return fmt.Errorf("IMMDevice::Activate(IAudioClient) 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&audioClient)

	var mixFmtPtr uintptr
	if hr = comCall(audioClient, 8, uintptr(unsafe.Pointer(&mixFmtPtr))); !hrSucceeded(hr) || mixFmtPtr == 0 {
		return fmt.Errorf("IAudioClient::GetMixFormat 失败 (hr=0x%x)", uint32(hr))
	}
	defer procCoTaskMemFree.Call(mixFmtPtr)

	wf := (*winWAVEFORMATEX)(ptrFromAddr(mixFmtPtr))
	sampleRate := int(wf.SamplesPerSec)
	channels := int(wf.Channels)
	bits := int(wf.BitsPerSample)
	isFloat := wf.FormatTag == waveFormatIEEEFloat && bits == 32
	isPCM16 := wf.FormatTag == waveFormatPCM && bits == 16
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

	// Buffer duration: 40ms in 100-ns units (400,000)
	const bufDurHns = 400_000
	if hr = comCall(audioClient, 3, wasapiShareModeShared, wasapiStreamFlagsLoopback, bufDurHns, 0, mixFmtPtr, 0); !hrSucceeded(hr) {
		return fmt.Errorf("IAudioClient::Initialize(LOOPBACK) 失败 (hr=0x%x)", uint32(hr))
	}

	var capClient uintptr
	if hr = comCall(audioClient, 14, uintptr(unsafe.Pointer(&iidIAudioCaptureClient)), uintptr(unsafe.Pointer(&capClient))); !hrSucceeded(hr) || capClient == 0 {
		return fmt.Errorf("IAudioClient::GetService(IAudioCaptureClient) 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&capClient)

	if hr = comCall(audioClient, 10); !hrSucceeded(hr) { // IAudioClient::Start
		return fmt.Errorf("IAudioClient::Start 失败 (hr=0x%x)", uint32(hr))
	}
	defer comCall(audioClient, 11) // IAudioClient::Stop

	log.Printf("native-remote: Windows WASAPI system audio loopback started (%dHz %dch float=%v)", sampleRate, channels, isFloat)

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-stopCh:
			return nil
		case <-ticker.C:
		}

		for {
			var nextFrames uint32
			hr = comCall(capClient, 5, uintptr(unsafe.Pointer(&nextFrames))) // GetNextPacketSize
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

// winSetSystemMute toggles the Windows playback endpoint mute via IAudioEndpointVolume
// (vtable slots verified against mingw-w64 endpointvolume.h & mmdeviceapi.h:
//  IMMDeviceEnumerator: 4=GetDefaultAudioEndpoint, 5=GetDevice;
//  IMMDevice: 3=Activate, 5=GetId; IAudioEndpointVolume: 14=SetMute, 15=GetMute)
// and saves the muted endpoint ID so device switches never strand speakers muted.
func winSetSystemMute(muted bool) error {
	winMuteMu.Lock()
	defer winMuteMu.Unlock()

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

	var mmDev uintptr
	if !muted && winSavedMuteValid && winSavedMuteDevID != "" {
		if idPtr, err := syscall.UTF16PtrFromString(winSavedMuteDevID); err == nil {
			// IMMDeviceEnumerator::GetDevice (slot 5) targets the exact originally muted endpoint
			_ = comCall(enumerator, 5, uintptr(unsafe.Pointer(idPtr)), uintptr(unsafe.Pointer(&mmDev)))
		}
	}
	if mmDev == 0 {
		if hr = comCall(enumerator, 4, wasapiERender, wasapiEConsole, uintptr(unsafe.Pointer(&mmDev))); !hrSucceeded(hr) || mmDev == 0 {
			return fmt.Errorf("GetDefaultAudioEndpoint 失败 (hr=0x%x)", uint32(hr))
		}
	}
	defer comRelease(&mmDev)

	var epVol uintptr
	if hr = comCall(mmDev, 3, uintptr(unsafe.Pointer(&iidIAudioEndpointVolume)), clsctxAll, 0, uintptr(unsafe.Pointer(&epVol))); !hrSucceeded(hr) || epVol == 0 {
		return fmt.Errorf("IMMDevice::Activate(IAudioEndpointVolume) 失败 (hr=0x%x)", uint32(hr))
	}
	defer comRelease(&epVol)

	if muted {
		var prev int32
		prevOK := hrSucceeded(comCall(epVol, 15, uintptr(unsafe.Pointer(&prev)))) // GetMute
		var devID string
		var idPtr uintptr
		if hrSucceeded(comCall(mmDev, 5, uintptr(unsafe.Pointer(&idPtr)))) && idPtr != 0 { // IMMDevice::GetId
			devID = winReadWideCString(idPtr)
			procCoTaskMemFree.Call(idPtr)
		}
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
	if winSavedMuteValid && winSavedMuteVal != 0 {
		restore = 1
	}
	if hr = comCall(epVol, 14, restore, 0); !hrSucceeded(hr) { // SetMute(restore, NULL)
		return fmt.Errorf("IAudioEndpointVolume::SetMute(false) 失败 (hr=0x%x)", uint32(hr))
	}
	winSavedMuteValid = false
	winSavedMuteDevID = ""
	return nil
}
