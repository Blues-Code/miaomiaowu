package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/cookiejar"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"
)

type mockRTCRemoteDriver struct {
	mu           sync.Mutex
	onFrame      func(nativeFrame)
	onAudio      func(nativeAudioFrame)
	forceKeys    atomic.Int32
	lastBitrate  atomic.Int32
	mouseEvents  atomic.Int32
	lastMouseNX  float64
	lastMouseNY  float64
	active       bool
	audioActive  bool
	allowH265    bool
	lastCodec    string
	clipText     string
	lockedCount      atomic.Int32
	mutedState       atomic.Bool
	releaseCount     atomic.Int32
	restoreMuteCount atomic.Int32
	modes            []nativeDisplayMode
	lastMode     nativeDisplayMode
}

func (d *mockRTCRemoteDriver) Platform() string                         { return "macos" }
func (d *mockRTCRemoteDriver) SupportsH264() bool                       { return true }
func (d *mockRTCRemoteDriver) SupportsH265() bool                       { return d.allowH265 }
func (d *mockRTCRemoteDriver) CheckPermissions() nativePermStatus       { return nativePermStatus{true, true} }
func (d *mockRTCRemoteDriver) RequestPermission(string)                 {}
func (d *mockRTCRemoteDriver) ListDisplays() []nativeDisplay {
	return []nativeDisplay{{ID: "1", Name: "Mock", Width: 2560, Height: 1600, LogWidth: 1280, LogHeight: 800, RefreshHz: 60, IsPrimary: true}}
}
func (d *mockRTCRemoteDriver) ListDisplayModes(string) []nativeDisplayMode {
	if len(d.modes) > 0 {
		return d.modes
	}
	return []nativeDisplayMode{
		{Width: 1280, Height: 800, RefreshHz: 60, HiDPI: true},
		{Width: 1920, Height: 1080, RefreshHz: 60, HiDPI: false},
	}
}
func (d *mockRTCRemoteDriver) SetDisplayMode(_ string, w, h, hz int, hi bool) error {
	d.mu.Lock()
	d.lastMode = nativeDisplayMode{Width: w, Height: h, RefreshHz: hz, HiDPI: hi}
	d.mu.Unlock()
	return nil
}
func (d *mockRTCRemoteDriver) CreateVirtualDisplay(w, h, hz int, hi, _ bool, _ string) (string, error) {
	d.mu.Lock()
	d.lastMode = nativeDisplayMode{Width: w, Height: h, RefreshHz: hz, HiDPI: hi}
	d.mu.Unlock()
	return "virt-1", nil
}
func (d *mockRTCRemoteDriver) DestroyVirtualDisplay() error { return nil }
func (d *mockRTCRemoteDriver) StartCapture(cfg nativeCaptureConfig, onFrame func(nativeFrame)) error {
	d.mu.Lock()
	d.onFrame = onFrame
	d.lastCodec = cfg.Codec
	d.active = true
	d.mu.Unlock()
	return nil
}
func (d *mockRTCRemoteDriver) UpdateCapture(cfg nativeCaptureConfig) error {
	d.mu.Lock()
	d.lastCodec = cfg.Codec
	d.mu.Unlock()
	return nil
}
func (d *mockRTCRemoteDriver) SetBitrateKbps(kbps int)                 { d.lastBitrate.Store(int32(kbps)) }
func (d *mockRTCRemoteDriver) ForceKeyFrame()                          { d.forceKeys.Add(1) }
func (d *mockRTCRemoteDriver) StopCapture() {
	d.mu.Lock()
	d.active = false
	d.onFrame = nil
	d.mu.Unlock()
}
func (d *mockRTCRemoteDriver) StartAudio(onAudio func(nativeAudioFrame)) error {
	d.mu.Lock()
	d.onAudio = onAudio
	d.audioActive = true
	d.mu.Unlock()
	return nil
}
func (d *mockRTCRemoteDriver) StopAudio() {
	d.mu.Lock()
	d.audioActive = false
	d.onAudio = nil
	d.mu.Unlock()
}
func (d *mockRTCRemoteDriver) emitAudio(a nativeAudioFrame) {
	d.mu.Lock()
	cb := d.onAudio
	d.mu.Unlock()
	if cb != nil {
		cb(a)
	}
}
func (d *mockRTCRemoteDriver) InjectMouse(_ string, ev nativeMouseEvent) {
	d.mu.Lock()
	d.lastMouseNX = ev.NX
	d.lastMouseNY = ev.NY
	d.mu.Unlock()
	d.mouseEvents.Add(1)
}
func (d *mockRTCRemoteDriver) InjectWheel(string, nativeWheelEvent) {}
func (d *mockRTCRemoteDriver) InjectKey(nativeKeyEvent)             {}
func (d *mockRTCRemoteDriver) InjectText(string)                    {}
func (d *mockRTCRemoteDriver) ReleaseAllInputs() {
	d.releaseCount.Add(1)
}
func (d *mockRTCRemoteDriver) GetClipboard() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.clipText != "" {
		return d.clipText
	}
	return "mock-clip"
}
func (d *mockRTCRemoteDriver) SetClipboard(txt string) {
	d.mu.Lock()
	d.clipText = txt
	d.mu.Unlock()
}
func (d *mockRTCRemoteDriver) CanLockScreen() bool { return true }

func (d *mockRTCRemoteDriver) LockScreen() error {
	d.lockedCount.Add(1)
	return nil
}
func (d *mockRTCRemoteDriver) SetHostMuted(muted bool) error {
	d.mutedState.Store(muted)
	return nil
}
func (d *mockRTCRemoteDriver) RestoreHostMute() error {
	d.restoreMuteCount.Add(1)
	d.mutedState.Store(false)
	return nil
}

func (d *mockRTCRemoteDriver) emit(f nativeFrame) {
	d.mu.Lock()
	cb := d.onFrame
	d.mu.Unlock()
	if cb != nil {
		cb(f)
	}
}

func TestNativeRemoteWebRTCRTPAndDualDataChannels(t *testing.T) {
	prevLoop := testAllowLoopbackICE.Swap(true)
	defer testAllowLoopbackICE.Store(prevLoop)

	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	h.SetICEServerProvider(func() []pubSignalICEServer { return nil })

	if _, err := h.Start(28981); err != nil {
		t.Fatalf("host start: %v", err)
	}
	defer h.Stop()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get("http://127.0.0.1:28981/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem ticket: %v", err)
	}
	resp.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	wsConn, _, err := websocket.Dial(ctx, "ws://127.0.0.1:28981/api/ws", &websocket.DialOptions{HTTPClient: cli})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	// Read host hello and verify webrtc=true
	_, rawHello, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read hello: %v", err)
	}
	var hello map[string]any
	if err := json.Unmarshal(rawHello, &hello); err != nil {
		t.Fatalf("parse hello: %v", err)
	}
	if hello["webrtc"] != true {
		t.Fatalf("expected hello.webrtc=true, got %v", hello["webrtc"])
	}

	// Build viewer-side WebRTC PeerConnection with H.264 recvonly + TWCC + sr-ctrl & sr-move DataChannels
	viewerAPI, err := newMediaWebRTCAPI(remoteCodecH264, true, 6_000_000, 1_200_000, 12_000_000, nil, nil)
	if err != nil {
		t.Fatalf("viewer api: %v", err)
	}
	vpc, err := viewerAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("viewer pc: %v", err)
	}
	defer vpc.Close()

	if _, err := vpc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionRecvonly,
	}); err != nil {
		t.Fatalf("add video transceiver: %v", err)
	}

	rtpReceived := make(chan struct{}, 1)
	vpc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if !strings.EqualFold(tr.Codec().MimeType, webrtc.MimeTypeH264) {
			return
		}
		buf := make([]byte, 1500)
		if n, _, rerr := tr.Read(buf); rerr == nil && n > 0 {
			select {
			case rtpReceived <- struct{}{}:
			default:
			}
		}
	})

	ctrlOpen := make(chan struct{}, 1)
	pongCh := make(chan float64, 1)
	ctrlDC, err := vpc.CreateDataChannel("sr-ctrl", nil)
	if err != nil {
		t.Fatalf("create sr-ctrl: %v", err)
	}
	ctrlDC.OnOpen(func() {
		select {
		case ctrlOpen <- struct{}{}:
		default:
		}
	})
	ctrlDC.OnMessage(func(m webrtc.DataChannelMessage) {
		var msg map[string]any
		if json.Unmarshal(m.Data, &msg) == nil && msg["type"] == "pong" {
			if tv, ok := msg["t"].(float64); ok {
				select {
				case pongCh <- tv:
				default:
				}
			}
		}
	})

	ordered := false
	maxRetx := uint16(0)
	moveOpen := make(chan struct{}, 1)
	moveDC, err := vpc.CreateDataChannel("sr-move", &webrtc.DataChannelInit{
		Ordered:        &ordered,
		MaxRetransmits: &maxRetx,
	})
	if err != nil {
		t.Fatalf("create sr-move: %v", err)
	}
	moveDC.OnOpen(func() {
		select {
		case moveOpen <- struct{}{}:
		default:
		}
	})

	vpc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		b, _ := json.Marshal(map[string]any{"type": "rtc_ice", "candidate": c.ToJSON()})
		_ = wsConn.Write(ctx, websocket.MessageText, b)
	})

	offer, err := vpc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("create offer: %v", err)
	}
	if err := vpc.SetLocalDescription(offer); err != nil {
		t.Fatalf("set local offer: %v", err)
	}
	offerPayload, _ := json.Marshal(map[string]any{"type": "rtc_offer", "sdp": offer.SDP})
	if err := wsConn.Write(ctx, websocket.MessageText, offerPayload); err != nil {
		t.Fatalf("send offer: %v", err)
	}

	wsBinaryAfterActive := atomic.Int32{}
	rtcActivated := atomic.Bool{}
	rtcConnected := make(chan string, 1)

	go func() {
		for {
			mt, raw, rerr := wsConn.Read(ctx)
			if rerr != nil {
				return
			}
			if mt == websocket.MessageBinary {
				if rtcActivated.Load() {
					wsBinaryAfterActive.Add(1)
				}
				continue
			}
			var m struct {
				Type      string          `json:"type"`
				SDP       string          `json:"sdp"`
				Candidate json.RawMessage `json:"candidate"`
				State     string          `json:"state"`
				NetType   string          `json:"netType"`
			}
			if json.Unmarshal(raw, &m) != nil {
				continue
			}
			switch m.Type {
			case "rtc_answer":
				_ = vpc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.SDP})
			case "rtc_ice":
				var cand webrtc.ICECandidateInit
				if json.Unmarshal(m.Candidate, &cand) == nil {
					_ = vpc.AddICECandidate(cand)
				}
			case "rtc_state":
				if m.State == "connected" {
					select {
					case rtcConnected <- m.NetType:
					default:
					}
				}
			}
		}
	}()

	select {
	case netLabel := <-rtcConnected:
		if netLabel == "" {
			t.Fatalf("expected non-empty netType label")
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for WebRTC PeerConnection connected")
	}

	select {
	case <-ctrlOpen:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for sr-ctrl open")
	}
	select {
	case <-moveOpen:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for sr-move open")
	}

	// Confirm rtc_active=true suppresses duplicate WS binary frames
	actBytes, _ := json.Marshal(map[string]any{"type": "rtc_active", "active": true})
	if err := wsConn.Write(ctx, websocket.MessageText, actBytes); err != nil {
		t.Fatalf("send rtc_active: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	rtcActivated.Store(true)

	// Emit synthetic Annex-B H.264 SPS + PPS + IDR frame -> must arrive over UDP RTP, NOT WS!
	sampleH264 := []byte{
		0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xe4,
		0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
		0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x33, 0xff,
	}
	for i := 0; i < 4; i++ {
		drv.emit(nativeFrame{
			Codec:       remoteCodecH264,
			IsKey:       true,
			Width:       1920,
			Height:      1080,
			TimestampUs: uint64((i + 1) * 16667),
			Data:        sampleH264,
		})
		time.Sleep(20 * time.Millisecond)
	}

	select {
	case <-rtpReceived:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for H.264 RTP packet on viewer WebRTC track")
	}

	if got := wsBinaryAfterActive.Load(); got != 0 {
		t.Fatalf("expected 0 duplicate WS binary frames after rtc_active=true, got %d", got)
	}

	// Verify sr-ctrl DataChannel ping/pong
	if err := ctrlDC.SendText(`{"type":"ping","t":123456}`); err != nil {
		t.Fatalf("send sr-ctrl ping: %v", err)
	}
	select {
	case pv := <-pongCh:
		if int64(pv) != 123456 {
			t.Fatalf("unexpected pong timestamp: %v", pv)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for sr-ctrl pong")
	}

	// Verify sr-move unordered DataChannel delivers mouse motion directly to driver
	if err := moveDC.SendText(`{"type":"mouse","ev":"move","nx":0.42,"ny":0.73,"btn":0}`); err != nil {
		t.Fatalf("send sr-move: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && drv.mouseEvents.Load() == 0 {
		time.Sleep(15 * time.Millisecond)
	}
	if drv.mouseEvents.Load() == 0 {
		t.Fatalf("expected mouse move via sr-move DataChannel")
	}
	drv.mu.Lock()
	nx, ny := drv.lastMouseNX, drv.lastMouseNY
	drv.mu.Unlock()
	if nx != 0.42 || ny != 0.73 {
		t.Fatalf("unexpected mouse coords: (%.2f, %.2f)", nx, ny)
	}

	// Verify GCC adaptive bitrate callback smoothly updates driver bitrate within configured bounds
	h.mu.Lock()
	var activePeer *nativeWebRTCPeer
	for _, s := range h.sessions {
		activePeer = s.getRTCPeer()
		break
	}
	h.mu.Unlock()
	if activePeer == nil {
		t.Fatalf("expected active WebRTC peer on host session")
	}
	// 线路干净（没有重传请求）时，估计低于起步码率也不会把编码码率压到起步码率以下，见 remoteEffectiveBWEKbps。
	activePeer.onGCCBitrateChange(4_500_000)
	if got := drv.lastBitrate.Load(); got != remoteCleanFloorKbps {
		t.Fatalf("clean line: expected bitrate floored to %d kbps, got %d", remoteCleanFloorKbps, got)
	}
	// 一旦出现丢包迹象，立即完全听 GCC 的估计。
	activePeer.quality.lossAt.Store(time.Now().UnixNano())
	h.mu.Lock()
	h.lastAdaptAt = time.Time{} // bypass debounce for unit test
	h.mu.Unlock()
	activePeer.onGCCBitrateChange(4_400_000)
	if got := drv.lastBitrate.Load(); got != 4400 {
		t.Fatalf("expected adaptive bitrate 4400 kbps after loss, got %d", got)
	}
	// Clamped floor at 1200 kbps on severe congestion
	h.mu.Lock()
	h.lastAdaptAt = time.Time{} // bypass debounce for unit test
	h.mu.Unlock()
	activePeer.onGCCBitrateChange(300_000)
	if got := drv.lastBitrate.Load(); got != 1200 {
		t.Fatalf("expected floored adaptive bitrate 1200 kbps, got %d", got)
	}
}

func TestNativeRemoteWebRTCFallbackWithoutTWCC(t *testing.T) {
	prevLoop := testAllowLoopbackICE.Swap(true)
	defer testAllowLoopbackICE.Store(prevLoop)

	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	h.SetICEServerProvider(func() []pubSignalICEServer { return nil })

	if _, err := h.Start(28982); err != nil {
		t.Fatalf("host start: %v", err)
	}
	defer h.Stop()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get("http://127.0.0.1:28982/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem ticket: %v", err)
	}
	resp.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	wsConn, _, err := websocket.Dial(ctx, "ws://127.0.0.1:28982/api/ws", &websocket.DialOptions{HTTPClient: cli})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	_, _, _ = wsConn.Read(ctx) // hello

	// Viewer explicitly WITHOUT TWCC extension (simulates older WebView/browser)
	viewerAPI, err := newMediaWebRTCAPI(remoteCodecH264, false, 6_000_000, 1_200_000, 12_000_000, nil, nil)
	if err != nil {
		t.Fatalf("viewer api: %v", err)
	}
	vpc, err := viewerAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("viewer pc: %v", err)
	}
	defer vpc.Close()

	if _, err := vpc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionRecvonly,
	}); err != nil {
		t.Fatalf("add video transceiver: %v", err)
	}

	rtpReceived := make(chan struct{}, 1)
	vpc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		buf := make([]byte, 1500)
		if n, _, rerr := tr.Read(buf); rerr == nil && n > 0 {
			select {
			case rtpReceived <- struct{}{}:
			default:
			}
		}
	})

	vpc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		b, _ := json.Marshal(map[string]any{"type": "rtc_ice", "candidate": c.ToJSON()})
		_ = wsConn.Write(ctx, websocket.MessageText, b)
	})

	offer, err := vpc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("create offer: %v", err)
	}
	if strings.Contains(offer.SDP, "transport-wide-cc-extensions-01") {
		t.Fatalf("expected non-TWCC offer SDP")
	}
	if err := vpc.SetLocalDescription(offer); err != nil {
		t.Fatalf("set local offer: %v", err)
	}
	offerPayload, _ := json.Marshal(map[string]any{"type": "rtc_offer", "sdp": offer.SDP})
	_ = wsConn.Write(ctx, websocket.MessageText, offerPayload)

	rtcConnected := make(chan struct{}, 1)
	go func() {
		for {
			mt, raw, rerr := wsConn.Read(ctx)
			if rerr != nil {
				return
			}
			if mt != websocket.MessageText {
				continue
			}
			var m struct {
				Type      string          `json:"type"`
				SDP       string          `json:"sdp"`
				Candidate json.RawMessage `json:"candidate"`
				State     string          `json:"state"`
			}
			if json.Unmarshal(raw, &m) != nil {
				continue
			}
			switch m.Type {
			case "rtc_answer":
				_ = vpc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.SDP})
			case "rtc_ice":
				var cand webrtc.ICECandidateInit
				if json.Unmarshal(m.Candidate, &cand) == nil {
					_ = vpc.AddICECandidate(cand)
				}
			case "rtc_state":
				if m.State == "connected" {
					select {
					case rtcConnected <- struct{}{}:
					default:
					}
				}
			}
		}
	}()

	select {
	case <-rtcConnected:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for non-TWCC WebRTC connected")
	}
	// 没有带宽反馈就不会自动上调，建连后必须直接用固定上限，不能停在 6 Mbps 起步码率。
	for deadline := time.Now().Add(2 * time.Second); drv.lastBitrate.Load() != remoteNoFeedbackMbpsCap*1000; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("非 TWCC 会话码率为 %d，应为 %d", drv.lastBitrate.Load(), remoteNoFeedbackMbpsCap*1000)
		}
	}

	sampleH264 := []byte{
		0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xe4,
		0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
		0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x33, 0xff,
	}
	for i := 0; i < 4; i++ {
		drv.emit(nativeFrame{Codec: remoteCodecH264, IsKey: true, Width: 1280, Height: 720, TimestampUs: uint64((i + 1) * 16667), Data: sampleH264})
		time.Sleep(20 * time.Millisecond)
	}

	select {
	case <-rtpReceived:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for H.264 RTP packet on non-TWCC viewer")
	}
}

func TestNativeRemoteWebRTCOpusAudioLoopbackAndMute(t *testing.T) {
	prevLoop := testAllowLoopbackICE.Swap(true)
	defer testAllowLoopbackICE.Store(prevLoop)

	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	h.SetICEServerProvider(func() []pubSignalICEServer { return nil })

	port := freeLoopbackPort(t)
	if _, err := h.Start(port); err != nil {
		t.Fatalf("host start: %v", err)
	}
	defer h.Stop()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get(fmt.Sprintf("http://127.0.0.1:%d/t/%s", port, ticket))
	if err != nil {
		t.Fatalf("redeem ticket: %v", err)
	}
	resp.Body.Close()

	var cookieHdr string
	for _, c := range jar.Cookies(resp.Request.URL) {
		cookieHdr += c.Name + "=" + c.Value + "; "
	}

	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()

	wsConn, _, err := websocket.Dial(ctx, fmt.Sprintf("ws://127.0.0.1:%d/api/ws", port), &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": {cookieHdr}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	viewerAPI, err := newMediaWebRTCAPI(remoteCodecH264, true, 6_000_000, 1_200_000, 12_000_000, nil, nil)
	if err != nil {
		t.Fatalf("viewer api: %v", err)
	}
	vpc, err := viewerAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("viewer pc: %v", err)
	}
	defer vpc.Close()

	if _, err := vpc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatalf("add video transceiver: %v", err)
	}
	if _, err := vpc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatalf("add audio transceiver: %v", err)
	}
	ctrlDC, _ := vpc.CreateDataChannel("sr-ctrl", nil)
	ctrlOpen := make(chan struct{})
	ctrlDC.OnOpen(func() { close(ctrlOpen) })

	audioRTPCh := make(chan int, 8)
	vpc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if remote.Kind() != webrtc.RTPCodecTypeAudio {
			return
		}
		buf := make([]byte, 1500)
		for {
			n, _, rerr := remote.Read(buf)
			if rerr != nil {
				return
			}
			if n > 0 {
				select {
				case audioRTPCh <- n:
				default:
				}
			}
		}
	})

	offer, err := vpc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("create offer: %v", err)
	}
	// Send the offer with all candidates in it: a trickled candidate could overtake the offer and be dropped.
	gathered := webrtc.GatheringCompletePromise(vpc)
	if err := vpc.SetLocalDescription(offer); err != nil {
		t.Fatalf("set local offer: %v", err)
	}
	<-gathered
	offerPayload, _ := json.Marshal(map[string]any{"type": "rtc_offer", "sdp": vpc.LocalDescription().SDP})
	_ = wsConn.Write(ctx, websocket.MessageText, offerPayload)

	rtcConnected := make(chan struct{}, 1)
	go func() {
		for {
			mt, raw, rerr := wsConn.Read(ctx)
			if rerr != nil {
				return
			}
			if mt != websocket.MessageText {
				continue
			}
			var m struct {
				Type      string          `json:"type"`
				SDP       string          `json:"sdp"`
				Candidate json.RawMessage `json:"candidate"`
				State     string          `json:"state"`
			}
			if json.Unmarshal(raw, &m) != nil {
				continue
			}
			switch m.Type {
			case "rtc_answer":
				_ = vpc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.SDP})
			case "rtc_ice":
				var cand webrtc.ICECandidateInit
				if json.Unmarshal(m.Candidate, &cand) == nil {
					_ = vpc.AddICECandidate(cand)
				}
			case "rtc_state":
				if m.State == "connected" {
					select {
					case rtcConnected <- struct{}{}:
					default:
					}
				}
			}
		}
	}()

	select {
	case <-rtcConnected:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for audio+video WebRTC connected")
	}

	// Produce real 48kHz stereo Opus packets using nativeOpusAudioEncoder and stream over live WebRTC UDP RTP
	opusEnc, err := newNativeOpusAudioEncoder(func(af nativeAudioFrame) {
		drv.emitAudio(af)
	})
	if err != nil {
		t.Fatalf("newNativeOpusAudioEncoder: %v", err)
	}
	tone := make([]float32, 960*2*5)
	for i := 0; i < 960*5; i++ {
		s := float32(0.4 * math.Sin(2*math.Pi*440*float64(i)/48000.0))
		tone[i*2] = s
		tone[i*2+1] = s
	}
	// "connected" is the host's view; RTP sent before the viewer finished its DTLS side is lost, so keep playing.
	for got := false; !got; {
		opusEnc.PushFloat32(48000, 2, false, tone)
		select {
		case pktLen := <-audioRTPCh:
			if pktLen <= 12 {
				t.Fatalf("expected valid Opus RTP packet (>12B), got %dB", pktLen)
			}
			got = true
		case <-time.After(100 * time.Millisecond):
		case <-ctx.Done():
			t.Fatalf("timed out waiting for live Opus RTP packet over WebRTC")
		}
	}

	// Verify muting via ctrl DataChannel suppresses further Opus RTP transmission
	select {
	case <-ctrlOpen:
	case <-ctx.Done():
		t.Fatalf("control channel never opened")
	}
	_ = ctrlDC.SendText(`{"type":"audio","enabled":false}`)
	time.Sleep(120 * time.Millisecond)
	for len(audioRTPCh) > 0 {
		<-audioRTPCh
	}
	opusEnc.PushFloat32(48000, 2, false, tone[:960*2*2])
	select {
	case <-audioRTPCh:
		t.Fatalf("expected 0 Opus RTP packets while viewer audio is muted")
	case <-time.After(180 * time.Millisecond):
	}
}

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}
