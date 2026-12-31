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
//   - Video RTP/SRTP over UDP (H.265/HEVC or H.264 with NACK, PLI/FIR, TWCC, and GCC send-side BWE)
//   - Audio RTP/SRTP over UDP (Opus 48kHz stereo system audio loopback with zero-overhead silence gate)
//   - Control DataChannel ("sr-ctrl", ordered & reliable for clicks, keyboard, config, clipboard, ping)
//   - Mouse Move DataChannel ("sr-move", unordered, maxRetransmits=0 for zero-HoL cursor tracking)
type nativeWebRTCPeer struct {
	sid        string
	host       *nativeRemoteHost
	sess       *nativeViewerSession
	pc         *webrtc.PeerConnection
	track      *webrtc.TrackLocalStaticSample
	audioTrack *webrtc.TrackLocalStaticSample
	videoCodec uint8 // remoteCodecH265 or remoteCodecH264
	frameCh    chan nativeFrame
	audioCh    chan nativeAudioFrame
	ctx        context.Context
	cancel     context.CancelFunc
	closeOnce  sync.Once

	mu             sync.Mutex
	ctrlDC         *webrtc.DataChannel
	remoteDescSet  bool
	pendingICE     []webrtc.ICECandidateInit
	lastFrameAt    time.Time
	lastPLIAt      time.Time
	lastNetType    string
	bweKbps        int
	cleanFloorKbps int          // 线路干净时的码率下限，0 表示不启用；只在真实会话里设置，见 remoteEffectiveBWEKbps
	pacer          *remotePacer // 发送节奏控制；非 TWCC 会话不经过它

	quality peerQuality // 会话质量计数，每 30 秒写一行日志，见 native_remote_quality.go

	connected    atomic.Bool
	needKey      atomic.Bool
	audioEnabled atomic.Bool
	renegotSent  atomic.Bool
}

var testAllowLoopbackICE atomic.Bool

func (p *nativeWebRTCPeer) codecName() string {
	if p != nil && p.videoCodec == remoteCodecH265 {
		return "h265"
	}
	return "h264"
}

// sdpSupportsH265Main checks whether the m=video section of a viewer's SDP Offer advertises
// RFC 7798 H265/90000 compatible with Main 8-bit profile (profile-id=1 or omitted, tier-flag=0, tx-mode=SRST).
func sdpSupportsH265Main(offerSDP string) bool {
	inVideo := false
	h265PTs := map[string]bool{}
	fmtps := map[string]string{}
	for _, rawLine := range strings.Split(offerSDP, "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "m=") {
			inVideo = strings.HasPrefix(line, "m=video ")
			continue
		}
		if !inVideo {
			continue
		}
		if strings.HasPrefix(line, "a=rtpmap:") {
			rest := strings.TrimPrefix(line, "a=rtpmap:")
			parts := strings.SplitN(rest, " ", 2)
			if len(parts) == 2 {
				enc := strings.ToUpper(strings.TrimSpace(parts[1]))
				if strings.HasPrefix(enc, "H265/90000") {
					h265PTs[strings.TrimSpace(parts[0])] = true
				}
			}
		} else if strings.HasPrefix(line, "a=fmtp:") {
			rest := strings.TrimPrefix(line, "a=fmtp:")
			parts := strings.SplitN(rest, " ", 2)
			if len(parts) == 2 {
				fmtps[strings.TrimSpace(parts[0])] = strings.TrimSpace(parts[1])
			}
		}
	}
	for pt := range h265PTs {
		line := fmtps[pt]
		if line == "" {
			return true
		}
		ok := true
		for _, kv := range strings.Split(line, ";") {
			kv = strings.TrimSpace(kv)
			if kv == "" {
				continue
			}
			pair := strings.SplitN(kv, "=", 2)
			if len(pair) != 2 {
				continue
			}
			k := strings.ToLower(strings.TrimSpace(pair[0]))
			v := strings.TrimSpace(pair[1])
			switch k {
			case "profile-id":
				if v != "1" {
					ok = false
				}
			case "tier-flag":
				if v != "0" {
					ok = false
				}
			case "tx-mode":
				if !strings.EqualFold(v, "SRST") {
					ok = false
				}
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func newMediaWebRTCAPI(videoCodec uint8, enableTWCC bool, initBps, minBps, maxBps int, pacer *remotePacer, onBWE func(bps int)) (*webrtc.API, error) {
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
	if videoCodec == remoteCodecH265 {
		// Register RFC 7798 H.265/HEVC Main profile (Pion H265FMTP defaults profile-id=1, tier-flag=0, tx-mode=SRST
		// and ignores level-id per W3C correction 52, matching both Apple WKWebView and Chromium WebView2).
		if err := me.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType:     webrtc.MimeTypeH265,
				ClockRate:    90000,
				RTCPFeedback: rtcpFeedback,
			},
			PayloadType: 116,
		}, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, err
		}
	} else {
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
		// Google Congestion Control (GCC) 发送端带宽估计，配自研的同步令牌桶 pacer（见 native_remote_pacer.go）：
		// 把关键帧等大帧的 RTP 包摊开到线路能承受的速率，消除瞬时突发造成的丢包；
		// 令牌速率是目标码率的 2.5 倍且整帧最多摊开约 100ms，普通帧基本零等待。
		// pacer 由调用方传入，发送循环才能在每帧开始前告知帧大小；每个 API 只创建一个 PeerConnection。
		// IMPORTANT: Add ccFactory BEFORE ConfigureTWCCHeaderExtensionSender so the TWCC
		// header extension interceptor wraps ccFactory and stamps the TWCC sequence number
		// on outgoing RTP headers BEFORE GCC's FeedbackAdapter inspects them.
		if initBps <= 0 {
			initBps = remoteStartMbpsCap * 1_000_000
		}
		if minBps < 800_000 {
			minBps = 1_200_000
		}
		// 用户把上限设到 1 Mbps 时，起步值和下限都不能高过它。
		minBps = min(minBps, initBps)
		if maxBps < initBps {
			maxBps = initBps
		}
		if pacer == nil {
			pacer = newRemotePacer(initBps)
		}
		pacer.SetTargetBitrate(initBps)
		ccFactory, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
			return gcc.NewSendSideBWE(
				gcc.SendSideBWEInitialBitrate(initBps),
				gcc.SendSideBWEMinBitrate(minBps),
				gcc.SendSideBWEMaxBitrate(maxBps),
				gcc.SendSideBWEPacer(pacer),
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

func (h *nativeRemoteHost) startWebRTCPeer(parentCtx context.Context, sess *nativeViewerSession, offerSDP string, codecPref string, offerSeq uint64) (string, string, error) {
	if offerSDP == "" {
		return "", "", errors.New("empty SDP offer")
	}
	pref := strings.ToLower(strings.TrimSpace(codecPref))
	tryH265 := (pref == "" || pref == "auto" || pref == "h265" || pref == "hevc") &&
		h.driver.SupportsH265() &&
		sdpSupportsH265Main(offerSDP) &&
		!h.hasOtherNonH265Session(sess.id)

	if tryH265 {
		ans, err := h.startWebRTCPeerWithCodec(parentCtx, sess, offerSDP, remoteCodecH265, offerSeq)
		if err == nil {
			return ans, "h265", nil
		}
		if errors.Is(err, errStaleRTCOffer) {
			return "", "", err
		}
		log.Printf("native-remote: H.265 WebRTC negotiation fell back to H.264 (sid=%s): %v", sess.id, err)
	}
	ans, err := h.startWebRTCPeerWithCodec(parentCtx, sess, offerSDP, remoteCodecH264, offerSeq)
	if err != nil {
		return "", "", err
	}
	return ans, "h264", nil
}

var errStaleRTCOffer = errors.New("stale rtc offer superseded by newer offer")

func (h *nativeRemoteHost) startWebRTCPeerWithCodec(parentCtx context.Context, sess *nativeViewerSession, offerSDP string, videoCodec uint8, offerSeq uint64) (string, error) {
	h.mu.Lock()
	maxMbps := h.capCfg.MaxMbps
	h.mu.Unlock()
	if maxMbps <= 0 {
		maxMbps = 28
	}
	if maxMbps > 50 {
		maxMbps = 50
	}
	// GCC 起步估计与编码器起步码率保持一致（remoteStartMbpsCap），之后由 GCC 逐步上调。
	// 观看端 SDP 没声明 transport-wide-cc 时不能挂 TWCC/GCC（Pion 会拒绝 WriteSample），改用固定码率。
	enableTWCC := strings.Contains(offerSDP, "transport-wide-cc-extensions-01")
	initKbps := remoteInitialPeerKbps(maxMbps, enableTWCC)

	pctx, cancel := context.WithCancel(parentCtx)
	peer := &nativeWebRTCPeer{
		sid:        sess.id,
		host:       h,
		sess:       sess,
		videoCodec: videoCodec,
		// 帧队列放宽到 12 帧（60fps 下约 200ms）：pacer 摊开关键帧时 writeLoop 会短暂等待，
		// 队列太浅会在每个关键帧后溢出、触发 needKey 再要一个关键帧，形成关键帧风暴。
		frameCh:        make(chan nativeFrame, 12),
		audioCh:        make(chan nativeAudioFrame, 12),
		ctx:            pctx,
		cancel:         cancel,
		bweKbps:        initKbps,
		cleanFloorKbps: min(maxMbps*1000, remoteCleanFloorKbps),
		pacer:          newRemotePacer(initKbps * 1000),
	}
	peer.needKey.Store(true)
	peer.audioEnabled.Store(h.permits(sess, "audio"))

	api, err := newMediaWebRTCAPI(
		videoCodec,
		enableTWCC,
		initKbps*1000,
		1_200_000,
		maxMbps*1_000_000,
		peer.pacer,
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

	mimeType := webrtc.MimeTypeH264
	if videoCodec == remoteCodecH265 {
		mimeType = webrtc.MimeTypeH265
	}
	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{MimeType: mimeType},
		"video",
		"smartrealm-screen",
	)
	if err != nil {
		_ = pc.Close()
		cancel()
		return "", fmt.Errorf("create %s track: %w", peer.codecName(), err)
	}
	peer.track = track

	rtpSender, err := pc.AddTrack(track)
	if err != nil {
		_ = pc.Close()
		cancel()
		return "", fmt.Errorf("add %s track: %w", peer.codecName(), err)
	}

	// Read incoming RTCP feedback (PLI/FIR) on the video sender so packet loss recovers in 1 RTT
	go peer.readRTCP(rtpSender)

	// Attach Opus stereo audio track on the same MediaStream whenever the viewer advertises m=audio
	if peer.audioEnabled.Load() && strings.Contains(offerSDP, "m=audio") {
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
		if offerSeq != 0 && sess.offerSeq.Load() != offerSeq {
			return
		}
		h.sendSessionJSON(pctx, sess, map[string]any{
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
		if label == "sr-ctrl" {
			peer.mu.Lock()
			peer.ctrlDC = dc
			peer.mu.Unlock()
			dc.OnClose(func() {
				peer.mu.Lock()
				if peer.ctrlDC == dc {
					peer.ctrlDC = nil
				}
				peer.mu.Unlock()
			})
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
			log.Printf("native-remote: WebRTC UDP RTP connected (sid=%s codec=%s transport=%s)", sess.id, peer.codecName(), netLabel)
			peer.startQualityLoop()
			h.sendSessionJSON(pctx, sess, map[string]any{
				"type":        "rtc_state",
				"state":       "connected",
				"codec":       peer.codecName(),
				"netType":     netLabel,
				"bitrateKbps": kbps,
			})
			// Ensure host capture codec matches this peer and emit an instant IDR/IRAP keyframe
			h.reconcileCaptureCodec()
			h.reapplyBitrate()
			h.driver.ForceKeyFrame()
			time.AfterFunc(180*time.Millisecond, func() {
				if pctx.Err() == nil && peer.connected.Load() {
					h.driver.ForceKeyFrame()
				}
			})
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			peer.connected.Store(false)
			if sess.clearRTCPeerIf(peer) {
				sess.rtcVideoActive.Store(false)
				// Use parentCtx (WS session context) rather than pctx so writeLoop->peer.Close() still notifies viewer!
				if parentCtx.Err() == nil && !sess.closed.Load() {
					h.sendSessionJSON(parentCtx, sess, map[string]any{
						"type":  "rtc_state",
						"state": st.String(),
					})
				}
				// Reconcile capture codec back to H.264 immediately so WS fallback paints cleanly when UDP is blocked!
				go func() {
					h.reconcileCaptureCodec()
					h.reapplyBitrate()
				}()
			}
			go peer.Close()
		case webrtc.PeerConnectionStateDisconnected:
			peer.connected.Store(false)
			if pctx.Err() == nil {
				h.sendSessionJSON(pctx, sess, map[string]any{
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
	// Check stale offer BEFORE SetLocalDescription so a superseded offer never sprays ICE candidates
	if offerSeq != 0 && sess.offerSeq.Load() != offerSeq {
		peer.Close()
		return "", errStaleRTCOffer
	}
	if err := pc.SetLocalDescription(ans); err != nil {
		peer.Close()
		return "", fmt.Errorf("set local answer: %w", err)
	}

	// Atomically attach peer under sess.rtcMu only if this offerSeq is still current (closing any previous peer cleanly).
	// Deliberately wait until PeerConnectionStateConnected before switching host encoder to H.265
	// so WS H.264 fallback keeps painting smoothly during ICE negotiation or on UDP-blocked networks.
	if !sess.setRTCPeerIfSeq(peer, offerSeq) {
		return "", errStaleRTCOffer
	}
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
	if f.Codec != p.videoCodec || !p.connected.Load() || p.ctx.Err() != nil {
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
			if !p.connected.Load() || !p.audioEnabled.Load() || len(a.Data) == 0 || p.audioTrack == nil || !p.host.permits(p.sess, "audio") {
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

// rtpAdvance 返回发送新一帧之前 RTP 时钟应前进的时长,等于距上一帧的真实间隔。
// 时间戳必须和真实间隔一致:桌面画面的帧间隔忽长忽短,一旦对不上,接收端会当成网络抖动而加大缓冲,画面就会拖后。
func rtpAdvance(last, now time.Time) time.Duration {
	if last.IsZero() {
		return 0
	}
	return min(max(now.Sub(last), time.Millisecond), 10*time.Second)
}

func (p *nativeWebRTCPeer) writeLoop() {
	for {
		select {
		case <-p.ctx.Done():
			return
		case f := <-p.frameCh:
			if !p.connected.Load() || len(f.Data) == 0 || !p.host.live(p.sess) {
				continue
			}
			now := time.Now()
			p.mu.Lock()
			advance := rtpAdvance(p.lastFrameAt, now)
			p.lastFrameAt = now
			p.mu.Unlock()

			// WriteSample 的 Duration 是「写完本帧之后」才计入时钟的,所以先用空样本把时钟推到当前时刻,再发本帧
			if advance > 0 {
				_ = p.track.WriteSample(media.Sample{Duration: advance})
			}
			// 先告知帧大小和积压帧数，pacer 据此保证整帧按时发完、积压越多发得越快。
			p.pacer.BeginFrame(len(f.Data), len(p.frameCh))
			if err := p.track.WriteSample(media.Sample{Data: f.Data}); err != nil {
				log.Printf("native-remote: WebRTC WriteSample failed (sid=%s): %v", p.sid, err)
				go p.Close()
				return
			}
			p.quality.bytes.Add(int64(len(f.Data)))
			p.quality.frames.Add(1)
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
			p.quality.observeRTCP(pkt)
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

// CurrentBWEKbps 返回交给编码器的码率：GCC 的估计，外加线路干净时的下限保护。
func (p *nativeWebRTCPeer) CurrentBWEKbps() int {
	p.mu.Lock()
	raw, floor := p.bweKbps, p.cleanFloorKbps
	p.mu.Unlock()
	return remoteEffectiveBWEKbps(raw, floor, p.sinceLoss())
}

// rawBWEKbps 返回 GCC 的原始估计，日志里和有效码率对照用。
func (p *nativeWebRTCPeer) rawBWEKbps() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.bweKbps
}

// sinceLoss 距最近一次丢包迹象过去多久；从未有过则视为很久。
func (p *nativeWebRTCPeer) sinceLoss() time.Duration {
	at := p.quality.lossAt.Load()
	if at == 0 {
		return time.Hour
	}
	return time.Since(time.Unix(0, at))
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

func (p *nativeWebRTCPeer) SendCtrlJSON(v any) bool {
	if p == nil || !p.connected.Load() || p.ctx.Err() != nil {
		return false
	}
	p.mu.Lock()
	dc := p.ctrlDC
	p.mu.Unlock()
	if dc == nil || dc.ReadyState() != webrtc.DataChannelStateOpen {
		return false
	}
	b, err := json.Marshal(v)
	if err != nil {
		return false
	}
	return dc.SendText(string(b)) == nil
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
