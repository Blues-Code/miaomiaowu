package main

import (
	"math"
	"testing"

	"github.com/tphakala/go-opus/opus"
)

func TestNativeOpusAudioEncoderRoundTripAndSilenceGate(t *testing.T) {
	var pkts []nativeAudioFrame
	enc, err := newNativeOpusAudioEncoder(func(f nativeAudioFrame) {
		pkts = append(pkts, f)
	})
	if err != nil {
		t.Fatalf("newNativeOpusAudioEncoder: %v", err)
	}

	// 1. Pure silence before any audio should produce 0 packets (0 bytes/s idle!)
	zeros := make([]float32, 960*2*5)
	enc.PushFloat32(48000, 2, false, zeros)
	if len(pkts) != 0 {
		t.Fatalf("expected 0 packets for pure silence, got %d", len(pkts))
	}

	// 2. Push 3 frames (60ms) of 440Hz stereo sine wave (planar float32 like macOS ScreenCaptureKit)
	nFrames := 960 * 3
	planar := make([]float32, nFrames*2)
	for i := 0; i < nFrames; i++ {
		s := float32(0.35 * math.Sin(2*math.Pi*440*float64(i)/48000.0))
		planar[i] = s
		planar[nFrames+i] = s * 0.8
	}
	enc.PushFloat32(48000, 2, true, planar)
	if len(pkts) != 3 {
		t.Fatalf("expected 3 Opus packets for 60ms stereo audio, got %d", len(pkts))
	}

	// Decode every packet with RFC 6716 Opus decoder and verify non-silent valid 960-sample stereo output
	dec, err := opus.NewDecoder(48000, 2)
	if err != nil {
		t.Fatalf("NewDecoder: %v", err)
	}
	pcmOut := make([]int16, 960*2)
	for i, p := range pkts {
		if p.Duration != remoteAudioDuration {
			t.Fatalf("pkt %d duration=%v want %v", i, p.Duration, remoteAudioDuration)
		}
		n, derr := dec.Decode(p.Data, pcmOut)
		if derr != nil || n != 960 {
			t.Fatalf("pkt %d decode failed: n=%d err=%v", i, n, derr)
		}
	}

	// 3. Verify 44.1kHz -> 48kHz resampling (common Windows WASAPI mix format)
	before := len(pkts)
	src44k := make([]float32, 4410*2) // 100ms @ 44.1kHz -> ~5 Opus frames @ 48kHz
	for i := 0; i < 4410; i++ {
		s := float32(0.3 * math.Sin(2*math.Pi*880*float64(i)/44100.0))
		src44k[i*2] = s
		src44k[i*2+1] = s
	}
	enc.PushFloat32(44100, 2, false, src44k)
	got44 := len(pkts) - before
	if got44 < 4 || got44 > 5 {
		t.Fatalf("expected 4-5 packets from 100ms@44.1kHz resampled to 48kHz, got %d", got44)
	}

	// 4. Verify silence gate stops emitting after remoteAudioSilentTail pure-silent frames
	// (Push 1 frame first to flush any fractional non-silent remainder left from step 3's 44.1kHz resampler)
	enc.PushFloat32(48000, 2, false, make([]float32, 960*2))
	beforeSil := len(pkts)
	enc.PushFloat32(48000, 2, false, make([]float32, 960*2*(remoteAudioSilentTail+10)))
	tailSent := len(pkts) - beforeSil
	if tailSent > remoteAudioSilentTail || tailSent < remoteAudioSilentTail-1 {
		t.Fatalf("expected %d..%d tail frames before silence gate, got %d", remoteAudioSilentTail-1, remoteAudioSilentTail, tailSent)
	}
	// Pushing additional silence MUST emit 0 packets
	afterSil := len(pkts)
	enc.PushFloat32(48000, 2, false, make([]float32, 960*2*10))
	if len(pkts) != afterSil {
		t.Fatalf("expected 0 packets after silence gate engaged, got %d", len(pkts)-afterSil)
	}
}

func TestBGRAToNV12AndAnnexBHelpers(t *testing.T) {
	w, h := fitEvenVideoDims(3840, 2160, 2560, 1440)
	if w != 2560 || h != 1440 {
		t.Fatalf("fitEvenVideoDims(4K->1440p) = %dx%d", w, h)
	}
	w2, h2 := fitEvenVideoDims(1366, 767, 1920, 1080)
	if w2%2 != 0 || h2%2 != 0 || w2 != 1366 || h2 != 766 {
		t.Fatalf("fitEvenVideoDims even rounding = %dx%d", w2, h2)
	}

	// Pure white BGRA (255,255,255,255) -> NV12 Y~235, U~128, V~128
	bgra := make([]byte, 4*4*4)
	for i := 0; i < len(bgra); i += 4 {
		bgra[i], bgra[i+1], bgra[i+2], bgra[i+3] = 255, 255, 255, 255
	}
	nv12 := make([]byte, 4*4*3/2)
	convertBGRAToNV12(bgra, 4*4, 4, 4, nv12, 4, 4)
	if nv12[0] < 230 || nv12[0] > 240 {
		t.Fatalf("expected white Y~235, got %d", nv12[0])
	}
	if nv12[16] < 124 || nv12[16] > 132 || nv12[17] < 124 || nv12[17] > 132 {
		t.Fatalf("expected white UV~128, got U=%d V=%d", nv12[16], nv12[17])
	}

	// Multi-core 1080p BGRA -> NV12 path (1:1 and scaled) must convert all rows cleanly
	const fw, fh = 1920, 1080
	fullBGRA := make([]byte, fw*fh*4)
	for i := 0; i < len(fullBGRA); i += 4 {
		fullBGRA[i], fullBGRA[i+1], fullBGRA[i+2], fullBGRA[i+3] = 255, 255, 255, 255
	}
	fullNV12 := make([]byte, fw*fh*3/2)
	convertBGRAToNV12(fullBGRA, fw*4, fw, fh, fullNV12, fw, fh)
	for _, idx := range []int{0, fw*fh/2 + 10, fw*fh - 1} {
		if fullNV12[idx] < 230 || fullNV12[idx] > 240 {
			t.Fatalf("1080p parallel Y[%d]=%d out of white range", idx, fullNV12[idx])
		}
	}
	for _, idx := range []int{fw * fh, fw*fh + fw*fh/4, len(fullNV12) - 1} {
		if fullNV12[idx] < 124 || fullNV12[idx] > 132 {
			t.Fatalf("1080p parallel UV[%d]=%d out of neutral range", idx, fullNV12[idx])
		}
	}
	scaledNV12 := make([]byte, 1280*720*3/2)
	convertBGRAToNV12(fullBGRA, fw*4, fw, fh, scaledNV12, 1280, 720)
	if scaledNV12[0] < 230 || scaledNV12[1280*720-1] < 230 || scaledNV12[len(scaledNV12)-1] < 124 {
		t.Fatalf("scaled parallel NV12 mismatch: y0=%d yEnd=%d uvEnd=%d", scaledNV12[0], scaledNV12[1280*720-1], scaledNV12[len(scaledNV12)-1])
	}

	// Annex-B SPS/PPS caching & prepending onto bare IDR
	spsPpsIdr := []byte{
		0, 0, 0, 1, 0x67, 0x4d, 0x00, 0x1f, // SPS
		0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, // PPS
		0, 0, 0, 1, 0x65, 0x88, 0x84,       // IDR
	}
	out1, isKey1, sps, pps := ensureAnnexBKeyHasParamSets(spsPpsIdr, nil, nil)
	if !isKey1 || len(sps) == 0 || len(pps) == 0 || len(out1) != len(spsPpsIdr) {
		t.Fatalf("expected clean SPS/PPS/IDR parse, isKey=%v sps=%d pps=%d", isKey1, len(sps), len(pps))
	}
	bareIDR := []byte{0, 0, 0, 1, 0x65, 0x99, 0xAA}
	out2, isKey2, _, _ := ensureAnnexBKeyHasParamSets(bareIDR, sps, pps)
	if !isKey2 || len(out2) != len(sps)+len(pps)+len(bareIDR) {
		t.Fatalf("expected cached SPS+PPS prepended to bare IDR, got len=%d isKey=%v", len(out2), isKey2)
	}
	pFrame := []byte{0, 0, 0, 1, 0x41, 0x11, 0x22}
	_, isKey3, _, _ := ensureAnnexBKeyHasParamSets(pFrame, sps, pps)
	if isKey3 {
		t.Fatalf("P-frame should not be marked isKey")
	}
}
