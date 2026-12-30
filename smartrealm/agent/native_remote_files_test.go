package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"
)

func TestH265AnnexBInspectAndParamSetPrepend(t *testing.T) {
	// HEVC NALU header: forbidden_zero=0, nal_unit_type (6 bits) << 1
	// VPS = 32 -> 0x40, 0x01; SPS = 33 -> 0x42, 0x01; PPS = 34 -> 0x44, 0x01; IDR_W_RADL = 19 -> 0x26, 0x01; TRAIL_R = 1 -> 0x02, 0x01
	vps := []byte{0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01, 0xff}
	sps := []byte{0, 0, 0, 1, 0x42, 0x01, 0x01, 0x01, 0x60}
	pps := []byte{0, 0, 0, 1, 0x44, 0x01, 0xc0, 0xf2, 0x30}
	idr := []byte{0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x11, 0x22}
	delta := []byte{0, 0, 0, 1, 0x02, 0x01, 0x88, 0x99}

	fullKey := append(append(append(append([]byte{}, vps...), sps...), pps...), idr...)
	out1, isKey1, cVPS, cSPS, cPPS := ensureH265AnnexBKeyHasParamSets(fullKey, nil, nil, nil)
	if !isKey1 || len(cVPS) == 0 || len(cSPS) == 0 || len(cPPS) == 0 {
		t.Fatalf("expected full HEVC keyframe with cached VPS/SPS/PPS, got key=%v vps=%d sps=%d pps=%d", isKey1, len(cVPS), len(cSPS), len(cPPS))
	}
	if !bytes.Equal(out1, fullKey) {
		t.Fatalf("expected already-complete HEVC keyframe unchanged")
	}

	// Bare IDR must have cached VPS+SPS+PPS prepended automatically
	out2, isKey2, _, _, _ := ensureH265AnnexBKeyHasParamSets(idr, cVPS, cSPS, cPPS)
	if !isKey2 {
		t.Fatalf("expected bare HEVC IDR detected as keyframe")
	}
	info2 := inspectH265AnnexB(out2)
	if !info2.HasVPS || !info2.HasSPS || !info2.HasPPS || !info2.HasIRAP {
		t.Fatalf("expected VPS+SPS+PPS+IRAP after prepend, got %+v", info2)
	}

	// Partial param-set frame ([SPS][IDR]) must be rebuilt in strict canonical VPS -> SPS -> PPS -> IDR order!
	partial := append(append([]byte{}, sps...), idr...)
	outPartial, isKeyPartial, _, _, _ := ensureH265AnnexBKeyHasParamSets(partial, cVPS, cSPS, cPPS)
	if !isKeyPartial {
		t.Fatalf("expected partial HEVC keyframe detected")
	}
	wantCanonical := append(append(append(append([]byte{}, vps...), sps...), pps...), idr...)
	if !bytes.Equal(outPartial, wantCanonical) {
		t.Fatalf("expected canonical VPS->SPS->PPS->IDR order, got %x want %x", outPartial, wantCanonical)
	}

	// Non-key delta frame must NOT be flagged as keyframe or prepended
	out3, isKey3, _, _, _ := ensureH265AnnexBKeyHasParamSets(delta, cVPS, cSPS, cPPS)
	if isKey3 || !bytes.Equal(out3, delta) {
		t.Fatalf("expected delta frame untouched and isKey=false")
	}
}

func TestSDPSupportsH265Main(t *testing.T) {
	safariSDP := "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 116 102\r\na=rtpmap:116 H265/90000\r\na=rtpmap:102 H264/90000\r\n"
	if !sdpSupportsH265Main(safariSDP) {
		t.Fatalf("expected Safari H265 SDP without fmtp to match Main profile")
	}
	chromeSDP := "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 116\r\na=rtpmap:116 H265/90000\r\na=fmtp:116 level-id=120;profile-id=1;tier-flag=0;tx-mode=SRST\r\n"
	if !sdpSupportsH265Main(chromeSDP) {
		t.Fatalf("expected Chromium H265 Main SDP to match")
	}
	tenBitOnly := "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 116\r\na=rtpmap:116 H265/90000\r\na=fmtp:116 level-id=120;profile-id=2;tier-flag=0;tx-mode=SRST\r\n"
	if sdpSupportsH265Main(tenBitOnly) {
		t.Fatalf("expected 10-bit-only profile-id=2 SDP to be rejected")
	}
	h264Only := "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n"
	if sdpSupportsH265Main(h264Only) {
		t.Fatalf("expected H264-only SDP to return false")
	}
}

func TestNativeRemoteWebRTCH265NegotiationAndStream(t *testing.T) {
	prevLoop := testAllowLoopbackICE.Swap(true)
	defer testAllowLoopbackICE.Store(prevLoop)

	drv := &mockRTCRemoteDriver{allowH265: true}
	h := newNativeRemoteHost()
	h.driver = drv
	h.SetICEServerProvider(func() []pubSignalICEServer { return nil })

	if _, err := h.Start(28987); err != nil {
		t.Fatalf("host start: %v", err)
	}
	defer h.Stop()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get("http://127.0.0.1:28987/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem ticket: %v", err)
	}
	resp.Body.Close()

	// Build a viewer PeerConnection advertising H.265 + H.264
	viewerME := &webrtc.MediaEngine{}
	if err := viewerME.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH265, ClockRate: 90000},
		PayloadType:        116,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		t.Fatalf("register viewer h265: %v", err)
	}
	if err := viewerME.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"},
		PayloadType:        102,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		t.Fatalf("register viewer h264: %v", err)
	}
	se := webrtc.SettingEngine{}
	se.SetIncludeLoopbackCandidate(true)
	viewerPC, err := webrtc.NewAPI(webrtc.WithMediaEngine(viewerME), webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("viewer pc: %v", err)
	}
	defer viewerPC.Close()
	if _, err := viewerPC.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatalf("add video transceiver: %v", err)
	}
	if _, err := viewerPC.CreateDataChannel("sr-ctrl", nil); err != nil {
		t.Fatalf("create dc: %v", err)
	}

	gotH265RTP := make(chan string, 1)
	viewerPC.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if strings.EqualFold(tr.Codec().MimeType, webrtc.MimeTypeH265) {
			buf := make([]byte, 1500)
			if n, _, rerr := tr.Read(buf); rerr == nil && n > 0 {
				select {
				case gotH265RTP <- tr.Codec().MimeType:
				default:
				}
			}
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsConn, _, err := websocket.Dial(ctx, "ws://127.0.0.1:28987/api/ws", &websocket.DialOptions{HTTPClient: cli})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	offer, err := viewerPC.CreateOffer(nil)
	if err != nil {
		t.Fatalf("create offer: %v", err)
	}
	gatherDone := webrtc.GatheringCompletePromise(viewerPC)
	if err := viewerPC.SetLocalDescription(offer); err != nil {
		t.Fatalf("set local offer: %v", err)
	}
	<-gatherDone

	offerPayload, _ := json.Marshal(map[string]any{
		"type":  "rtc_offer",
		"sdp":   viewerPC.LocalDescription().SDP,
		"codec": "auto",
	})
	if err := wsConn.Write(ctx, websocket.MessageText, offerPayload); err != nil {
		t.Fatalf("send rtc_offer: %v", err)
	}

	var negCodec string
	connectedCh := make(chan struct{}, 1)
	go func() {
		for {
			mt, data, rerr := wsConn.Read(ctx)
			if rerr != nil {
				return
			}
			if mt != websocket.MessageText {
				continue
			}
			var m map[string]any
			if json.Unmarshal(data, &m) != nil {
				continue
			}
			switch m["type"] {
			case "rtc_answer":
				if c, ok := m["codec"].(string); ok {
					negCodec = c
				}
				if sdp, ok := m["sdp"].(string); ok {
					_ = viewerPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp})
				}
			case "rtc_ice":
				if raw, ok := m["candidate"]; ok {
					b, _ := json.Marshal(raw)
					var cand webrtc.ICECandidateInit
					if json.Unmarshal(b, &cand) == nil {
						_ = viewerPC.AddICECandidate(cand)
					}
				}
			case "rtc_state":
				if m["state"] == "connected" {
					select {
					case connectedCh <- struct{}{}:
					default:
					}
				}
			}
		}
	}()

	select {
	case <-connectedCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for H.265 WebRTC connection")
	}
	if negCodec != "h265" {
		t.Fatalf("expected negotiated codec h265, got %q", negCodec)
	}

	// Emit a synthetic Annex-B HEVC keyframe (VPS+SPS+PPS+IDR_W_RADL) and verify RTP receipt
	hevcKey := []byte{
		0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00,
		0, 0, 0, 1, 0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00,
		0, 0, 0, 1, 0x44, 0x01, 0xc0, 0xf2, 0x30,
		0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x08, 0x42, 0x10, 0x84, 0x21,
	}
	for i := 0; i < 6; i++ {
		drv.emit(nativeFrame{
			Codec:       remoteCodecH265,
			IsKey:       true,
			Width:       1920,
			Height:      1080,
			TimestampUs: uint64(time.Now().UnixMicro()),
			Data:        hevcKey,
		})
		select {
		case mime := <-gotH265RTP:
			if !strings.EqualFold(mime, webrtc.MimeTypeH265) {
				t.Fatalf("unexpected received RTP mime: %s", mime)
			}
			// 编码切换在另一个协程里，画面可能先到，等它切完
			lc := ""
			for deadline := time.Now().Add(2 * time.Second); lc != "h265" && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
				drv.mu.Lock()
				lc = drv.lastCodec
				drv.mu.Unlock()
			}
			if lc != "h265" {
				t.Fatalf("expected host capture codec reconciled to h265, got %q", lc)
			}
			return
		case <-time.After(80 * time.Millisecond):
		}
	}
	t.Fatalf("timed out waiting for H.265 RTP packet on viewer track")
}

func TestNativeRemoteFileTransferHostOpsAndDisplayRestore(t *testing.T) {
	// Point HOME to a clean temp dir so upload/list/download never touch user's real Desktop
	tmpHome := t.TempDir()
	desktopDir := filepath.Join(tmpHome, "Desktop")
	if err := os.MkdirAll(desktopDir, 0o755); err != nil {
		t.Fatalf("mkdir desktop: %v", err)
	}
	outsideFile := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outsideFile, []byte("top-secret"), 0o600)
	escapeLink := filepath.Join(desktopDir, "escape.txt")
	_ = os.Symlink(outsideFile, escapeLink)

	t.Setenv("HOME", tmpHome)

	drv := &mockRTCRemoteDriver{allowH265: true}
	h := newNativeRemoteHost()
	h.driver = drv
	if _, err := h.Start(28988); err != nil {
		t.Fatalf("host start: %v", err)
	}
	defer h.Stop()

	// Unauthenticated upload/list/download/host-op MUST return 401
	for _, ep := range []string{"/api/files/list", "/api/files/download?path=Desktop/a.txt"} {
		r, err := http.Get("http://127.0.0.1:28988" + ep)
		if err != nil {
			t.Fatalf("GET %s: %v", ep, err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 on %s, got %d", ep, r.StatusCode)
		}
	}

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get("http://127.0.0.1:28988/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem ticket: %v", err)
	}
	resp.Body.Close()

	// 1. Multipart upload with traversal characters in filename must sanitize safely onto Desktop
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "../../evil:report.txt")
	_, _ = fw.Write([]byte("hello cloudrealm transfer"))
	mw.Close()
	req, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1:28988/api/files/upload?dir=desktop", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	upResp, err := cli.Do(req)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	var upRes struct {
		OK   bool   `json:"ok"`
		Name string `json:"name"`
		Path string `json:"path"`
		Size int64  `json:"size"`
	}
	_ = json.NewDecoder(upResp.Body).Decode(&upRes)
	upResp.Body.Close()
	if upResp.StatusCode != http.StatusOK || !upRes.OK || upRes.Name != "evil_report.txt" || upRes.Size != 25 {
		t.Fatalf("unexpected upload response status=%d res=%+v", upResp.StatusCode, upRes)
	}

	// 2. Duplicate upload must auto-dedup to "evil_report (1).txt"
	var body2 bytes.Buffer
	mw2 := multipart.NewWriter(&body2)
	fw2, _ := mw2.CreateFormFile("file", "evil_report.txt")
	_, _ = fw2.Write([]byte("second copy"))
	mw2.Close()
	req2, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1:28988/api/files/upload?dir=desktop", &body2)
	req2.Header.Set("Content-Type", mw2.FormDataContentType())
	upResp2, err := cli.Do(req2)
	if err != nil {
		t.Fatalf("upload 2: %v", err)
	}
	var upRes2 struct {
		OK   bool   `json:"ok"`
		Name string `json:"name"`
	}
	_ = json.NewDecoder(upResp2.Body).Decode(&upRes2)
	upResp2.Body.Close()
	if !upRes2.OK || upRes2.Name != "evil_report (1).txt" {
		t.Fatalf("expected deduplicated filename, got %+v", upRes2)
	}

	// 3. List Desktop must show uploaded files and hide escaping symlink
	listResp, err := cli.Get("http://127.0.0.1:28988/api/files/list?dir=desktop")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	var listRes struct {
		OK      bool              `json:"ok"`
		Entries []remoteFileEntry `json:"entries"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listRes)
	listResp.Body.Close()
	if !listRes.OK || len(listRes.Entries) != 2 {
		t.Fatalf("expected 2 safe files on Desktop (symlink filtered), got %+v", listRes)
	}

	// 4. Download uploaded file succeeds, while symlink escape / outside path returns 403
	dlResp, err := cli.Get("http://127.0.0.1:28988/api/files/download?path=" + url.QueryEscape(upRes.Path))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	dlBytes, _ := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK || string(dlBytes) != "hello cloudrealm transfer" {
		t.Fatalf("unexpected download status=%d body=%q", dlResp.StatusCode, string(dlBytes))
	}

	for _, bad := range []string{outsideFile, escapeLink, "/etc/passwd", ".ssh/id_rsa", `\\evil-smb\share\secret.txt`} {
		badResp, err := cli.Get("http://127.0.0.1:28988/api/files/download?path=" + url.QueryEscape(bad))
		if err != nil {
			t.Fatalf("bad download %s: %v", bad, err)
		}
		badResp.Body.Close()
		if badResp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for outside/dot/UNC path %q, got %d", bad, badResp.StatusCode)
		}
	}

	// Cross-port Origin CSRF on /sr-host-op MUST be rejected with 403
	csrfReq, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1:28988/sr-host-op", strings.NewReader(`{"op":"lock"}`))
	csrfReq.Header.Set("Content-Type", "application/json")
	csrfReq.Header.Set("Origin", "http://127.0.0.1:9999")
	csrfResp, err := cli.Do(csrfReq)
	if err != nil {
		t.Fatalf("csrf req: %v", err)
	}
	csrfResp.Body.Close()
	if csrfResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-port Origin CSRF, got %d", csrfResp.StatusCode)
	}

	// Windows reserved filenames must be neutralized
	if got := sanitizeRemoteFilename("NUL.txt"); got != "_NUL.txt" {
		t.Fatalf("expected _NUL.txt, got %q", got)
	}
	if got := sanitizeRemoteFilename("CON"); got != "_CON" {
		t.Fatalf("expected _CON, got %q", got)
	}

	// 5. /sr-host-op lock / mute / unmute
	postJSON := func(path string, payload any) *http.Response {
		b, _ := json.Marshal(payload)
		r, perr := cli.Post("http://127.0.0.1:28988"+path, "application/json", bytes.NewReader(b))
		if perr != nil {
			t.Fatalf("POST %s: %v", path, perr)
		}
		return r
	}
	rLock := postJSON("/sr-host-op", map[string]string{"op": "lock"})
	rLock.Body.Close()
	if rLock.StatusCode != http.StatusOK || drv.lockedCount.Load() != 1 {
		t.Fatalf("expected lock op 200 and lockedCount=1, got status=%d cnt=%d", rLock.StatusCode, drv.lockedCount.Load())
	}
	// 静音与分辨率切换仅在有观看端在线时允许(断开后会自动还原)
	rNoViewer := postJSON("/sr-host-op", map[string]string{"op": "mute"})
	rNoViewer.Body.Close()
	if rNoViewer.StatusCode != http.StatusConflict || drv.mutedState.Load() {
		t.Fatalf("expected mute without live viewer to be refused, got %d", rNoViewer.StatusCode)
	}
	if _, err := h.AddExternalWebSession(context.Background(), "test", func(any) {}, nil); err != nil {
		t.Fatalf("attach viewer: %v", err)
	}
	rMute := postJSON("/sr-host-op", map[string]string{"op": "mute"})
	rMute.Body.Close()
	if rMute.StatusCode != http.StatusOK || !drv.mutedState.Load() {
		t.Fatalf("expected mute op 200 and muted=true")
	}
	rUnmute := postJSON("/sr-host-op", map[string]string{"op": "unmute"})
	rUnmute.Body.Close()
	if rUnmute.StatusCode != http.StatusOK || drv.mutedState.Load() {
		t.Fatalf("expected unmute op 200 and muted=false")
	}

	// 6. Display modes enrichment in /api/status + SetDisplayMode + restore=true
	stResp, err := cli.Get("http://127.0.0.1:28988/api/status")
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	var stBody struct {
		H265     bool            `json:"h265"`
		Displays []nativeDisplay `json:"displays"`
	}
	_ = json.NewDecoder(stResp.Body).Decode(&stBody)
	stResp.Body.Close()
	if !stBody.H265 || len(stBody.Displays) != 1 || len(stBody.Displays[0].Modes) != 2 || stBody.Displays[0].PixelWidth != 2560 || stBody.Displays[0].Width != 1280 {
		t.Fatalf("expected enriched display modes & h265=true, got %+v", stBody)
	}

	rMode := postJSON("/api/displays/1/mode", map[string]any{"width": 1920, "height": 1080, "refreshHz": 60, "hiDPI": false})
	rMode.Body.Close()
	if rMode.StatusCode != http.StatusOK || drv.lastMode.Width != 1920 {
		t.Fatalf("expected set mode 1920x1080, got status=%d mode=%+v", rMode.StatusCode, drv.lastMode)
	}
	rRestore := postJSON("/api/displays/1/mode", map[string]any{"restore": true})
	rRestore.Body.Close()
	if rRestore.StatusCode != http.StatusOK || drv.lastMode.Width != 1280 || !drv.lastMode.HiDPI {
		t.Fatalf("expected restore to original 1280x800 HiDPI, got status=%d mode=%+v", rRestore.StatusCode, drv.lastMode)
	}
}
