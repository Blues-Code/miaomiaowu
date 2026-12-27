package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// nativeWebRTCPeer encapsulates a direct Host -> Viewer WebRTC session carrying:
//   - Video RTP/SRTP over UDP (H.264 with NACK, PLI/FIR, TWCC, and GCC send-side BWE)
//   - Audio RTP/SRTP over UDP (Opus 48kHz stereo system audio loopback with zero-overhead silence gate)
//   - Control DataChannel ("sr-ctrl", ordered & reliable for clicks, keyboard, config, ping)
//   - Mouse Move DataChannel ("sr-move", unordered, maxRetransmits=0 for zero-HoL cursor tracking)
type nativeWebRTCPeer struct {
	sid        string
	host       *nativeRemoteHost
	sess       *nativeViewerSession
	pc         *webrtc.PeerConnection
	track      *webrtc.TrackLocalStaticSample
	audioTrack *webrtc.TrackLocalStaticSample
	frameCh    chan nativeFrame
	audioCh    chan nativeAudioFrame
	ctx        context.Context
	cancel     context.CancelFunc
	closeOnce  sync.Once

	mu            sync.Mutex
	remoteDescSet bool
	pendingICE    []webrtc.ICECandidateInit
	lastFrameAt   time.Time
	lastPLIAt     time.Time
	lastNetType   string
	bweKbps       int

	connected    atomic.Bool
	needKey      atomic.Bool
	audioEnabled atomic.Bool
}

var testAllowLoopbackICE atomic.Bool

func newMediaWebRTCAPI(enableTWCC bool, initBps, minBps, maxBps int, onBWE func(bps int)) (*webrtc.API, error) {
	me := &webrtc.MediaEngine{}
	rtcpFeedback := []webrtc.RTCPFeedback{
		{Type: "goog-remb", Parameter: ""},
		{Type: "ccm", Parameter: "fir"},
		{Type: "nack", Parameter: ""},
		{Type: "nack", Parameter: "pli"},
	}
	if enableTWCC {
		rtcpFeedback = append(rtcpFeedback, webrtc.RTCPFeedback{Type: "transport-cc", Parameter: ""})
	}
	// Register standard H.264 profiles accepted across WKWebView (macOS) & WebView2 (Windows Chromium).
	// Profile order matches VideoToolbox Main/Constrained Baseline output with packetization-mode=1.
	h264Profiles := []struct {
		pt   webrtc.PayloadType
		fmtp string
	}{
		{102, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"},
		{106, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f"},
		{108, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f"},
		{100, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"},
	}
	for _, prof := range h264Profiles {
		if err := me.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType:     webrtc.MimeTypeH264,
				ClockRate:    90000,
				SDPFmtpLine:  prof.fmtp,
				RTCPFeedback: rtcpFeedback,
			},
			PayloadType: prof.pt,
		}, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, err
		}
	}
	// Register 48kHz stereo Opus audio for system audio loopback (supported natively by WKWebView & WebView2)
	if err := me.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1",
		},
		PayloadType: 111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}

	ir := &interceptor.Registry{}
	if err := webrtc.ConfigureNack(me, ir); err != nil {
		return nil, err
	}
	if err := webrtc.ConfigureRTCPReports(ir); err != nil {
		return nil, err
	}
	if enableTWCC {
		// Google Congestion Control (GCC) send-side bandwidth estimator with NoOpPacer
		// so interactive remote desktop IDR/P-frames incur 0ms artificial pacing delay.
		// IMPORTANT: Add ccFactory BEFORE ConfigureTWCCHeaderExtensionSender so the TWCC
		// header extension interceptor wraps ccFactory and stamps the TWCC sequence number
		// on outgoing RTP headers BEFORE GCC's FeedbackAdapter inspects them.
		if initBps < 1_500_000 {
			initBps = 6_000_000
		}
		if minBps < 800_000 {
			minBps = 1_200_000
		}
		if maxBps < initBps {
			maxBps = initBps
		}
		ccFactory, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
			return gcc.NewSendSideBWE(
				gcc.SendSideBWEInitialBitrate(initBps),
				gcc.SendSideBWEMinBitrate(minBps),
				gcc.SendSideBWEMaxBitrate(maxBps),
				gcc.SendSideBWEPacer(gcc.NewNoOpPacer()),
			)
		})
		if err != nil {
			return nil, err
		}
		if onBWE != nil {
			ccFactory.OnNewPeerConnection(func(_ string, estimator cc.BandwidthEstimator) {
				estimator.OnTargetBitrateChange(onBWE)
			})
		}
		ir.Add(ccFactory)

		if err := webrtc.ConfigureTWCCHeaderExtensionSender(me, ir); err != nil {
			return nil, err
		}
	}

	se := webrtc.SettingEngine{}
	allowLoopback := testAllowLoopbackICE.Load()
	if allowLoopback {
		se.SetIncludeLoopbackCandidate(true)
	}
	se.SetIPFilter(func(ip net.IP) bool {
		ip4 := ip.To4()
		if ip4 == nil {
			return false // IPv4 only: avoids IPv6 blackholes & halves ICE gather time
		}
		if ip4.IsLinkLocalUnicast() || ip4.IsLinkLocalMulticast() {
			return false
		}
		// Exclude Mihomo/Clash Fake-IP range (198.18.0.0/15)
		if ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19) {
			return false
		}
		if ip4.IsLoopback() {
			return allowLoopback
		}
		return true
	})

	return webrtc.NewAPI(
		webrtc.WithMediaEngine(me),
		webrtc.WithInterceptorRegistry(ir),
		webrtc.WithSettingEngine(se),
	), nil
}

func (h *nativeRemoteHost) startWebRTCPeer(parentCtx context.Context, sess *nativeViewerSession, offerSDP string) (string, error) {
	if offerSDP == "" {
		return "", errors.New("empty SDP offer")
	}
	h.mu.Lock()
	maxMbps := h.capCfg.MaxMbps
	h.mu.Unlock()
	if maxMbps <= 0 {
		maxMbps = 12
	}
	if maxMbps > 35 {
		maxMbps = 35
	}
	initMbps := maxMbps
	if initMbps > 8 {
		initMbps = 8
	}

	pctx, cancel := context.WithCancel(parentCtx)
	peer := &nativeWebRTCPeer{
		sid:     sess.id,
		host:    h,
		sess:    sess,
		frameCh: make(chan nativeFrame, 4),
		audioCh: make(chan nativeAudioFrame, 12),
		ctx:     pctx,
		cancel:  cancel,
		bweKbps: initMbps * 1000,
	}
	peer.needKey.Store(true)
	peer.audioEnabled.Store(true)

	// Only attach TWCC/GCC send-side BWE when the viewer's SDP Offer actually advertises
	// the transport-wide-cc header extension; otherwise Pion's TWCC sender rejects WriteSample.
	enableTWCC := strings.Contains(offerSDP, "transport-wide-cc-extensions-01")
	api, err := newMediaWebRTCAPI(
		enableTWCC,
		initMbps*1_000_000,
		1_200_000,
		maxMbps*1_000_000,
		func(bps int) {
			peer.onGCCBitrateChange(bps)
		},
	)
	if err != nil {
		cancel()
		return "", fmt.Errorf("init media webrtc api: %w", err)
	}

	iceCfg := convertICEServers(h.getICEServers())
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers: iceCfg,
	})
	if err != nil {
		cancel()
		return "", fmt.Errorf("create peer connection: %w", err)
	}
	peer.pc = pc

	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264},
		"video",
		"smartrealm-screen",
	)
	if err != nil {
		_ = pc.Close()
		cancel()
		return "", fmt.Errorf("create h264 track: %w", err)
	}
	peer.track = track

	rtpSender, err := pc.AddTrack(track)
	if err != nil {
		_ = pc.Close()
		cancel()
		return "", fmt.Errorf("add h264 track: %w", err)
	}

	// Read incoming RTCP feedback (PLI/FIR) on the video sender so packet loss recovers in 1 RTT
	go peer.readRTCP(rtpSender)

	// Attach Opus stereo audio track on the same MediaStream whenever the viewer advertises m=audio
	if strings.Contains(offerSDP, "m=audio") {
		aTrack, aerr := webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{
				MimeType:  webrtc.MimeTypeOpus,
				ClockRate: 48000,
				Channels:  2,
			},
			"audio",
			"smartrealm-screen",
		)
		if aerr == nil {
			if aSender, serr := pc.AddTrack(aTrack); serr == nil {
				peer.audioTrack = aTrack
				go func(s *webrtc.RTPSender) {
					for {
						if _, _, err := s.ReadRTCP(); err != nil {
							return
						}
					}
				}(aSender)
			}
		}
	}

	// Trickle ICE Host -> Viewer over the authenticated signaling WebSocket
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil || pctx.Err() != nil {
			return
		}
		h.sendJSON(pctx, sess.conn, map[string]any{
			"type":      "rtc_ice",
			"candidate": c.ToJSON(),
		})
	})

	// Independent low-latency control & fire-and-forget mouse DataChannels
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		label := dc.Label()
		if label != "sr-ctrl" && label != "sr-move" {
			return
		}
		replyDC := func(v any) {
			b, merr := json.Marshal(v)
			if merr != nil {
				return
			}
			_ = dc.SendText(string(b))
		}
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if pctx.Err() != nil || sess.closed.Load() {
				return
			}
			h.handleControlMessage(pctx, sess, msg.Data, replyDC)
		})
	})

	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		switch st {
		case webrtc.PeerConnectionStateConnected:
			peer.connected.Store(true)
			peer.needKey.Store(true)
			netLabel := peer.detectSelectedNetLabel()
			peer.mu.Lock()
			peer.lastNetType = netLabel
			kbps := peer.bweKbps
			peer.mu.Unlock()
			log.Printf("native-remote: WebRTC UDP RTP connected (sid=%s transport=%s)", sess.id, netLabel)
			h.sendJSON(pctx, sess.conn, map[string]any{
				"type":        "rtc_state",
				"state":       "connected",
				"netType":     netLabel,
				"bitrateKbps": kbps,
			})
			// Immediately emit an IDR keyframe + one quick follow-up frame so static desktops paint <200ms
			h.driver.ForceKeyFrame()
			time.AfterFunc(180*time.Millisecond, func() {
				if pctx.Err() == nil && peer.connected.Load() {
					h.driver.ForceKeyFrame()
				}
			})
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			peer.connected.Store(false)
			if sess.getRTCPeer() == peer {
				sess.rtcVideoActive.Store(false)
				if pctx.Err() == nil {
					h.sendJSON(pctx, sess.conn, map[string]any{
						"type":  "rtc_state",
						"state": st.String(),
					})
				}
			}
			go peer.Close()
		case webrtc.PeerConnectionStateDisconnected:
			peer.connected.Store(false)
			if pctx.Err() == nil {
				h.sendJSON(pctx, sess.conn, map[string]any{
					"type":  "rtc_state",
					"state": "disconnected",
				})
			}
		}
	})

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  offerSDP,
	}); err != nil {
		peer.Close()
		return "", fmt.Errorf("set remote offer: %w", err)
	}

	peer.mu.Lock()
	peer.remoteDescSet = true
	queued := peer.pendingICE
	peer.pendingICE = nil
	peer.mu.Unlock()
	for _, c := range queued {
		_ = pc.AddICECandidate(c)
	}

	ans, err := pc.CreateAnswer(nil)
	if err != nil {
		peer.Close()
		return "", fmt.Errorf("create answer: %w", err)
	}
	if err := pc.SetLocalDescription(ans); err != nil {
		peer.Close()
		return "", fmt.Errorf("set local answer: %w", err)
	}

	// Attach peer to session (closing any previous peer cleanly) and start RTP writer loops
	sess.setRTCPeer(peer)
	go peer.writeLoop()
	if peer.audioTrack != nil {
		go peer.audioWriteLoop()
	}

	return ans.SDP, nil
}

func (p *nativeWebRTCPeer) AddRemoteICE(init webrtc.ICECandidateInit) {
	p.mu.Lock()
	if p.ctx.Err() != nil || p.pc == nil {
		p.mu.Unlock()
		return
	}
	if !p.remoteDescSet {
		if len(p.pendingICE) < 64 {
			p.pendingICE = append(p.pendingICE, init)
		}
		p.mu.Unlock()
		return
	}
	pc := p.pc
	p.mu.Unlock()
	_ = pc.AddICECandidate(init)
}

func (p *nativeWebRTCPeer) EnqueueFrame(f nativeFrame) {
	if f.Codec != remoteCodecH264 || !p.connected.Load() || p.ctx.Err() != nil {
		return
	}
	if f.IsKey {
		// Keyframe resets any delta drop gap cleanly
		for len(p.frameCh) > 0 {
			select {
			case <-p.frameCh:
			default:
			}
		}
		select {
		case p.frameCh <- f:
			p.needKey.Store(false)
		default:
		}
		return
	}
	if p.needKey.Load() {
		return
	}
	select {
	case p.frameCh <- f:
	default:
		// Channel full: require clean IDR so decoder never sees broken P-frame references
		p.needKey.Store(true)
		p.requestKeyFrameDebounced()
	}
}

func (p *nativeWebRTCPeer) EnqueueAudio(a nativeAudioFrame) {
	if p.audioTrack == nil || !p.connected.Load() || !p.audioEnabled.Load() || p.ctx.Err() != nil || len(a.Data) == 0 {
		return
	}
	select {
	case p.audioCh <- a:
	default:
		// Drop oldest buffered audio packet to prevent latency accumulation
		select {
		case <-p.audioCh:
		default:
		}
		select {
		case p.audioCh <- a:
		default:
		}
	}
}

func (p *nativeWebRTCPeer) audioWriteLoop() {
	var lastAudioAt time.Time
	for {
		select {
		case <-p.ctx.Done():
			return
		case a := <-p.audioCh:
			if !p.connected.Load() || !p.audioEnabled.Load() || len(a.Data) == 0 || p.audioTrack == nil {
				continue
			}
			dur := a.Duration
			if dur <= 0 {
				dur = remoteAudioDuration
			}
			now := time.Now()
			// Advance RTP timestamp cleanly across silence-gate or mute gaps so WebRTC NetEQ never spikes
			if !lastAudioAt.IsZero() {
				if gap := now.Sub(lastAudioAt) - dur; gap > 60*time.Millisecond {
					if gap > 10*time.Second {
						gap = 10 * time.Second
					}
					_ = p.audioTrack.WriteSample(media.Sample{Data: nil, Duration: gap})
				}
			}
			lastAudioAt = now
			if err := p.audioTrack.WriteSample(media.Sample{
				Data:     a.Data,
				Duration: dur,
			}); err != nil {
				return
			}
		}
	}
}

func (p *nativeWebRTCPeer) writeLoop() {
	for {
		select {
		case <-p.ctx.Done():
			return
		case f := <-p.frameCh:
			if !p.connected.Load() || len(f.Data) == 0 {
				continue
			}
			now := time.Now()
			p.mu.Lock()
			var dur time.Duration
			if p.lastFrameAt.IsZero() {
				dur = 16667 * time.Microsecond
			} else {
				dur = now.Sub(p.lastFrameAt)
				if dur < 4*time.Millisecond {
					dur = 4 * time.Millisecond
				} else if dur > 500*time.Millisecond {
					dur = 500 * time.Millisecond
				}
			}
			p.lastFrameAt = now
			p.mu.Unlock()

			if err := p.track.WriteSample(media.Sample{
				Data:     f.Data,
				Duration: dur,
			}); err != nil {
				log.Printf("native-remote: WebRTC WriteSample failed (sid=%s): %v", p.sid, err)
				go p.Close()
				return
			}
		}
	}
}

func (p *nativeWebRTCPeer) readRTCP(sender *webrtc.RTPSender) {
	for {
		pkts, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, pkt := range pkts {
			switch pkt.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				p.requestKeyFrameDebounced()
			}
		}
	}
}

func (p *nativeWebRTCPeer) requestKeyFrameDebounced() {
	now := time.Now()
	p.mu.Lock()
	if now.Sub(p.lastPLIAt) < 250*time.Millisecond {
		p.mu.Unlock()
		return
	}
	p.lastPLIAt = now
	p.mu.Unlock()
	p.host.driver.ForceKeyFrame()
}

func (p *nativeWebRTCPeer) onGCCBitrateChange(bps int) {
	if bps <= 0 || p.ctx.Err() != nil {
		return
	}
	kbps := bps / 1000
	if kbps < 1200 {
		kbps = 1200
	}
	p.mu.Lock()
	p.bweKbps = kbps
	p.mu.Unlock()
	p.host.applyAdaptiveBitrateKbps()
}

func (p *nativeWebRTCPeer) CurrentBWEKbps() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.bweKbps
}

func (p *nativeWebRTCPeer) detectSelectedNetLabel() string {
	if p.pc == nil || p.pc.SCTP() == nil || p.pc.SCTP().Transport() == nil || p.pc.SCTP().Transport().ICETransport() == nil {
		return "UDP WebRTC"
	}
	pair, err := p.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil || pair.Local == nil || pair.Remote == nil {
		return "UDP WebRTC"
	}
	lt := pair.Local.Typ
	rt := pair.Remote.Typ
	if lt == webrtc.ICECandidateTypeRelay || rt == webrtc.ICECandidateTypeRelay {
		return "UDP 国内中继"
	}
	if lt == webrtc.ICECandidateTypeHost && rt == webrtc.ICECandidateTypeHost {
		return "UDP 局域网直连"
	}
	return "UDP P2P 直连"
}

func (p *nativeWebRTCPeer) Close() {
	p.closeOnce.Do(func() {
		p.connected.Store(false)
		p.cancel()
		if p.pc != nil {
			_ = p.pc.Close()
		}
	})
}
