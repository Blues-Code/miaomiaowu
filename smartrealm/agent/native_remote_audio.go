package main

import (
	"math"
	"sync"
	"time"

	"github.com/tphakala/go-opus/opus"
)

const (
	remoteAudioSampleRate    = 48000
	remoteAudioChannels      = 2
	remoteAudioFrameSamples  = 960 // 20ms @ 48kHz
	remoteAudioFramePCMCount = remoteAudioFrameSamples * remoteAudioChannels
	remoteAudioDuration      = 20 * time.Millisecond
	remoteAudioBitrate       = 96000
	remoteAudioSilentTail    = 15 // keep sending 300ms tail after sound stops for clean fade
)

// nativeOpusAudioEncoder accumulates arbitrary-sized stereo/mono float32 or int16 PCM chunks
// from macOS ScreenCaptureKit Audio or Windows WASAPI Loopback, resamples to 48kHz stereo if needed,
// suppresses pure digital silence after a brief tail (0 bytes/s idle!), and encodes 20ms RFC 6716 Opus packets.
type nativeOpusAudioEncoder struct {
	mu          sync.Mutex
	enc         *opus.Encoder
	onFrame     func(nativeAudioFrame)
	pcmBuf      []int16
	outBuf      []byte
	silentCount int
	wasActive   bool
	resamplePos float64
	prevL       float32
	prevR       float32
	hasPrev     bool
}

func newNativeOpusAudioEncoder(onFrame func(nativeAudioFrame)) (*nativeOpusAudioEncoder, error) {
	enc, err := opus.NewEncoder(opus.EncoderConfig{
		SampleRate:     remoteAudioSampleRate,
		Channels:       remoteAudioChannels,
		Bitrate:        remoteAudioBitrate,
		ConstrainedVBR: true,
		Complexity:     5,
	})
	if err != nil {
		return nil, err
	}
	return &nativeOpusAudioEncoder{
		enc:     enc,
		onFrame: onFrame,
		pcmBuf:  make([]int16, 0, remoteAudioFramePCMCount*4),
		outBuf:  make([]byte, 4000),
	}, nil
}

func floatToInt16(v float32) int16 {
	if math.IsNaN(float64(v)) {
		return 0
	}
	if v >= 1.0 {
		return 32767
	}
	if v <= -1.0 {
		return -32768
	}
	return int16(v * 32767.0)
}

// PushFloat32 accepts either interleaved (planar=false) or planar (planar=true, L[0..n) R[n..2n)) float32 PCM.
// Automatically adapts mono -> stereo and resamples non-48kHz rates linearly to 48kHz stereo.
func (a *nativeOpusAudioEncoder) PushFloat32(srcRate, srcCh int, planar bool, samples []float32) {
	if a == nil || srcRate <= 0 || srcCh <= 0 || len(samples) == 0 {
		return
	}
	frames := len(samples) / srcCh
	if frames <= 0 {
		return
	}

	readLR := func(i int) (float32, float32) {
		if srcCh == 1 {
			v := samples[i]
			return v, v
		}
		if planar {
			return samples[i], samples[frames+i]
		}
		base := i * srcCh
		l, r := samples[base], samples[base+1]
		// Downmix 5.1/7.1 center channel (index 2) into L/R so dialogue is never lost
		if srcCh >= 6 {
			c := samples[base+2] * 0.70710678
			l = (l + c) * 0.75
			r = (r + c) * 0.75
		}
		return l, r
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	if srcRate == remoteAudioSampleRate {
		for i := 0; i < frames; i++ {
			l, r := readLR(i)
			a.pcmBuf = append(a.pcmBuf, floatToInt16(l), floatToInt16(r))
		}
		a.prevL, a.prevR = readLR(frames - 1)
		a.hasPrev = true
	} else {
		step := float64(srcRate) / float64(remoteAudioSampleRate)
		pos := a.resamplePos
		for pos < float64(frames) {
			var l, r float32
			if pos < 0 {
				frac := float32(pos + 1.0)
				l0, r0 := a.prevL, a.prevR
				l1, r1 := readLR(0)
				l = l0 + (l1-l0)*frac
				r = r0 + (r1-r0)*frac
			} else {
				idx := int(pos)
				frac := float32(pos - float64(idx))
				l0, r0 := readLR(idx)
				if idx+1 < frames {
					l1, r1 := readLR(idx + 1)
					l = l0 + (l1-l0)*frac
					r = r0 + (r1-r0)*frac
				} else {
					// Defer boundary sample to next chunk via negative pos so there is zero click between chunks
					break
				}
			}
			a.pcmBuf = append(a.pcmBuf, floatToInt16(l), floatToInt16(r))
			pos += step
		}
		a.prevL, a.prevR = readLR(frames - 1)
		a.hasPrev = true
		a.resamplePos = pos - float64(frames)
	}

	a.drainLocked()
}

// PushInt16 accepts interleaved int16 PCM at srcRate / srcCh and encodes into 48kHz stereo Opus.
func (a *nativeOpusAudioEncoder) PushInt16(srcRate, srcCh int, samples []int16) {
	if a == nil || srcRate <= 0 || srcCh <= 0 || len(samples) == 0 {
		return
	}
	frames := len(samples) / srcCh
	if frames <= 0 {
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	if srcRate == remoteAudioSampleRate && srcCh == 2 {
		a.pcmBuf = append(a.pcmBuf, samples[:frames*2]...)
	} else if srcRate == remoteAudioSampleRate && srcCh == 1 {
		for i := 0; i < frames; i++ {
			v := samples[i]
			a.pcmBuf = append(a.pcmBuf, v, v)
		}
	} else {
		readLR := func(i int) (int16, int16) {
			if srcCh == 1 {
				v := samples[i]
				return v, v
			}
			base := i * srcCh
			return samples[base], samples[base+1]
		}
		step := float64(srcRate) / float64(remoteAudioSampleRate)
		pos := a.resamplePos
		for pos < float64(frames) {
			idx := int(pos)
			frac := pos - float64(idx)
			l0, r0 := readLR(idx)
			l1, r1 := l0, r0
			if idx+1 < frames {
				l1, r1 = readLR(idx + 1)
			}
			l := int16(float64(l0) + float64(l1-l0)*frac)
			r := int16(float64(r0) + float64(r1-r0)*frac)
			a.pcmBuf = append(a.pcmBuf, l, r)
			pos += step
		}
		a.resamplePos = pos - float64(frames)
		if a.resamplePos < 0 {
			a.resamplePos = 0
		}
	}

	a.drainLocked()
}

// PushSilence notifies the encoder of a silent capture interval (e.g. WASAPI AUDCLNT_BUFFERFLAGS_SILENT)
// so any active audio tail decays cleanly and then idles at 0 bytes/s.
func (a *nativeOpusAudioEncoder) PushSilence(frameCountAt48k int) {
	if a == nil || frameCountAt48k <= 0 {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.wasActive {
		a.pcmBuf = a.pcmBuf[:0]
		return
	}
	if frameCountAt48k > remoteAudioFrameSamples*4 {
		frameCountAt48k = remoteAudioFrameSamples * 4
	}
	zeros := make([]int16, frameCountAt48k*2)
	a.pcmBuf = append(a.pcmBuf, zeros...)
	a.drainLocked()
}

func pcmChunkIsSilent(pcm []int16) bool {
	for _, s := range pcm {
		if s > 2 || s < -2 {
			return false
		}
	}
	return true
}

func (a *nativeOpusAudioEncoder) drainLocked() {
	for len(a.pcmBuf) >= remoteAudioFramePCMCount {
		chunk := a.pcmBuf[:remoteAudioFramePCMCount]
		silent := pcmChunkIsSilent(chunk)
		if silent {
			a.silentCount++
			if !a.wasActive || a.silentCount > remoteAudioSilentTail {
				// Pure idle silence: skip encoding & transmit 0 bytes/s
				a.wasActive = false
				a.shiftBufLocked(remoteAudioFramePCMCount)
				continue
			}
		} else {
			a.silentCount = 0
			a.wasActive = true
		}

		n, err := a.enc.Encode(chunk, a.outBuf)
		a.shiftBufLocked(remoteAudioFramePCMCount)
		if err != nil || n <= 0 || a.onFrame == nil {
			continue
		}
		pkt := make([]byte, n)
		copy(pkt, a.outBuf[:n])
		a.onFrame(nativeAudioFrame{
			Data:     pkt,
			Duration: remoteAudioDuration,
		})
	}
}

func (a *nativeOpusAudioEncoder) shiftBufLocked(consumed int) {
	rem := len(a.pcmBuf) - consumed
	if rem <= 0 {
		a.pcmBuf = a.pcmBuf[:0]
		return
	}
	copy(a.pcmBuf, a.pcmBuf[consumed:])
	a.pcmBuf = a.pcmBuf[:rem]
}
