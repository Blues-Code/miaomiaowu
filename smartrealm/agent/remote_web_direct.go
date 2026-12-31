package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"
)

// hostWebDirectSession handles a mobile/web browser viewer connected directly through
// sr-signal (?role=viewer&target=<CODE>&mode=web), with:
//  1. Authentication via either same-account Ed25519 web ticket or 6-char temp / permanent code
//  2. Primary path: Direct browser WebRTC (H.264/H.265 RTP + Opus Audio + sr-ctrl & sr-move DataChannels)
//  3. Automatic fallback: 443 WSS /relay carrying nativeRemoteHost adaptive JPEG/Tile frames + control JSON
type hostWebDirectSession struct {
	sid       string
	relayTok  string
	viewerIP  string
	host      *nativeRemoteHost
	remoteMgr *RemoteManager
	sigSend   func(pubSignalMsg)
	onClose   func(sid string)
	createdAt time.Time

	mu         sync.Mutex
	closed     bool
	authing    bool
	authed     bool
	inRelay    bool
	sess       *nativeViewerSession
	relayConn  *websocket.Conn
	pendingICE []webrtc.ICECandidateInit
	pake       *pakeHostRun   // 尚未使用的一次口令校验
	secure     *pakeWebSecure // 登录后的会话密钥,登录前为 nil
	offerSDP   string
	closeOnce  sync.Once
}

func (w *hostWebDirectSession) close() {
	w.closeWithNotify(false, "")
}

func (w *hostWebDirectSession) closeWithNotify(notifyViewer bool, errMsg string) {
	w.closeOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		sess := w.sess
		w.sess = nil
		rc := w.relayConn
		w.relayConn = nil
		cb := w.onClose
		w.mu.Unlock()

		if notifyViewer && w.sigSend != nil {
			w.sigSend(pubSignalMsg{Type: "close", SessionID: w.sid, Error: errMsg})
		}
		if rc != nil {
			_ = rc.Close(websocket.StatusNormalClosure, "closed")
		}
		if sess != nil && w.host != nil {
			w.host.removeSession(sess.id)
		}
		if cb != nil {
			cb(w.sid)
		}
	})
}

func (w *hostWebDirectSession) addRemoteICE(init webrtc.ICECandidateInit) {
	w.mu.Lock()
	if w.closed || !w.authed {
		w.mu.Unlock()
		return
	}
	sess := w.sess
	if sess == nil {
		if len(w.pendingICE) < 64 {
			w.pendingICE = append(w.pendingICE, init)
		}
		w.mu.Unlock()
		return
	}
	w.mu.Unlock()
	sess.queueOrAddRTCICE(init)
}

func (p *PublicRemoteManager) registerHostWebDirectSession(ctx context.Context, inc pubSignalMsg, sendMsg func(pubSignalMsg)) {
	if p.remoteMgr == nil || p.remoteMgr.host == nil || !p.remoteMgr.IsRunning() {
		sendMsg(pubSignalMsg{Type: "error", SessionID: inc.SessionID, Error: "目标设备尚未开启远程被控"})
		return
	}
	if g := p.remoteMgr.host.guard; g != nil && g.mode() != "assist" {
		sendMsg(pubSignalMsg{Type: "error", SessionID: inc.SessionID, Error: "网页仅支持临时协助，请使用已受信任的桌面客户端"})
		return
	}
	p.mu.Lock()
	evict, errMsg := p.admitHostSessionLocked(inc.ViewerIP)
	if errMsg != "" {
		p.mu.Unlock()
		sendMsg(pubSignalMsg{Type: "error", SessionID: inc.SessionID, Error: errMsg})
		return
	}
	var ws *hostWebDirectSession
	ws = &hostWebDirectSession{
		sid:       inc.SessionID,
		relayTok:  inc.RelayToken,
		viewerIP:  inc.ViewerIP,
		host:      p.remoteMgr.host,
		remoteMgr: p.remoteMgr,
		sigSend:   sendMsg,
		onClose: func(sid string) {
			p.mu.Lock()
			if cur, ok := p.webSess[sid]; ok && cur == ws {
				delete(p.webSess, sid)
			}
			p.mu.Unlock()
		},
		createdAt: time.Now(),
	}
	p.webSess[inc.SessionID] = ws
	p.mu.Unlock()
	if evict != nil {
		evict()
	}

	// Safety cleanup if client never completes web_auth within 100s (notify viewer before closing!)
	go func() {
		select {
		case <-ctx.Done():
			ws.closeWithNotify(true, "目标电脑远程服务已关闭")
		case <-time.After(100 * time.Second):
			ws.mu.Lock()
			unauthed := !ws.closed && !ws.authed
			ws.mu.Unlock()
			if unauthed {
				sendMsg(pubSignalMsg{Type: "error", SessionID: ws.sid, Error: "验证超时，请重新连接"})
				ws.close()
			}
		}
	}()
}

func (p *PublicRemoteManager) handleHostWebAuth(ctx context.Context, ws *hostWebDirectSession, m pubSignalMsg) {
	ws.mu.Lock()
	if ws.closed || ws.authed || ws.authing {
		ws.mu.Unlock()
		return
	}
	ws.authing = true
	ws.mu.Unlock()
	defer func() {
		ws.mu.Lock()
		ws.authing = false
		ws.mu.Unlock()
	}()

	var req struct {
		Code   string           `json:"code"`
		Ticket *webRemoteTicket `json:"ticket"`
		PAKE   *pakeMessage     `json:"pake"`
	}
	if len(m.Payload) > 0 {
		_ = json.Unmarshal(m.Payload, &req)
	}
	if req.Code == "" && m.Code != "" {
		req.Code = m.Code
	}

	clientKey := publicClientKey(ws.viewerIP)
	if clientKey == "" {
		clientKey = "web"
	}

	authed := false
	authMode := ""
	errMsg := "请输入 6 位临时验证码或永久访问密码"
	remaining := 0
	lockedSecs := 0
	needCode := true
	var secure *pakeWebSecure
	var pakeRes *pakeResult
	var ticketProof *webTicketProof

	// 新版网页:先请求 offer,验证码不经过信令服务器
	if req.PAKE != nil && req.PAKE.Nonce != "" {
		run, offer, err := ws.remoteMgr.beginAccessPAKE(req.PAKE.pakeHello, pakeChannelWeb, []byte(ws.sid))
		reply := map[string]any{"needCode": true}
		if err != nil {
			errMsg = err.Error()
			reply["error"] = errMsg
		} else {
			errMsg = ""
			reply["pake"] = offer
			ws.mu.Lock()
			ws.pake = run
			ws.authing = false // 回复一发出,网页就可能提交 reply
			ws.mu.Unlock()
		}
		payload, _ := json.Marshal(reply)
		ws.sigSend(pubSignalMsg{Type: "web_auth_err", SessionID: ws.sid, Error: errMsg, Payload: payload})
		return
	}

	// 1. Try same-account Ed25519 web ticket first (zero password typing on user's own devices)
	if req.Ticket != nil && req.Ticket.Sig != "" {
		if ws.remoteMgr.VerifyWebRemoteTicket(clientKey, *req.Ticket) {
			sec, proof, err := ws.remoteMgr.newWebTicketSession(*req.Ticket, ws.sid)
			if err != nil {
				ws.closeWithNotify(true, "建立加密会话失败，请重试")
				return
			}
			secure, ticketProof = sec, &proof
			authed = true
			authMode = "same-account-web"
			needCode = false
		} else if strings.TrimSpace(req.Code) == "" {
			if ws.remoteMgr.RequireCode() {
				errMsg = "目标电脑已关闭同账号免密，请输入 6 位验证码或永久密码"
			} else {
				errMsg = "同账号票据已过期或校验未通过，请输入 6 位验证码或重试"
			}
		}
	}

	// 2. Manual 6-char temporary code or permanent password. Only through PAKE: a plain code (older web pages) has
	// already been seen by the signaling server.
	if !authed && req.PAKE == nil && strings.TrimSpace(req.Code) != "" {
		errMsg = errPlainCodeRefused
	}
	if !authed && req.PAKE != nil {
		ws.mu.Lock()
		run := ws.pake
		ws.pake = nil
		ws.mu.Unlock()
		att, res, isk := ws.remoteMgr.finishAccessPAKE(ctx, clientKey, run, pakeReply{Version: req.PAKE.Version, Temp: req.PAKE.Temp, Perm: req.PAKE.Perm})
		if att.ok {
			var err error
			if secure, err = newPAKEWebSecure(isk); err != nil {
				ws.closeWithNotify(true, "建立加密会话失败，请重试")
				return
			}
			pakeRes = &res
			authed = true
			authMode = "code"
			needCode = false
		} else {
			remaining = att.remaining
			lockedSecs = att.lockedSecs
			errMsg = att.message()
		}
	}

	if !authed {
		payload, _ := json.Marshal(map[string]any{
			"error":      errMsg,
			"needCode":   needCode,
			"remaining":  remaining,
			"lockedSecs": lockedSecs,
		})
		ws.sigSend(pubSignalMsg{
			Type:      "web_auth_err",
			SessionID: ws.sid,
			Error:     errMsg,
			Payload:   payload,
		})
		return
	}

	// Create direct nativeRemoteHost external session bridging signaling JSON over sr-signal
	extSend := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			return
		}
		var hdr struct {
			Type      string          `json:"type"`
			SDP       string          `json:"sdp"`
			Codec     string          `json:"codec"`
			Candidate json.RawMessage `json:"candidate"`
			Error     string          `json:"error"`
		}
		_ = json.Unmarshal(raw, &hdr)
		switch hdr.Type {
		case "rtc_answer":
			msg := pubSignalMsg{
				Type:      "answer",
				SessionID: ws.sid,
				SDP:       hdr.SDP,
				Codec:     hdr.Codec,
			}
			if secure != nil {
				ws.mu.Lock()
				offerSDP := ws.offerSDP
				ws.mu.Unlock()
				msg.Payload, _ = json.Marshal(map[string]string{"mac": secure.answerMAC(offerSDP, hdr.SDP, hdr.Codec)})
			}
			ws.sigSend(msg)
		case "rtc_ice":
			ws.sigSend(pubSignalMsg{
				Type:      "ice",
				SessionID: ws.sid,
				Candidate: string(hdr.Candidate),
			})
		case "rtc_renegotiate":
			ws.sigSend(pubSignalMsg{
				Type:      "renegotiate",
				SessionID: ws.sid,
				Codec:     hdr.Codec,
				Payload:   raw,
			})
		case "ice_config":
			ws.sigSend(pubSignalMsg{
				Type:      "ice_config",
				SessionID: ws.sid,
				Payload:   raw,
			})
		case "rtc_error":
			ws.sigSend(pubSignalMsg{
				Type:      "error",
				SessionID: ws.sid,
				Error:     hdr.Error,
			})
		case "hello", "rtc_state":
			ws.sigSend(pubSignalMsg{
				Type:      "hello",
				SessionID: ws.sid,
				Payload:   raw,
			})
		}
	}

	sess, err := ws.host.AddExternalWebSession(ctx, "web:"+clientKey, extSend, func() {
		ws.mu.Lock()
		inRel := ws.inRelay
		closed := ws.closed
		ws.mu.Unlock()
		if !inRel && !closed {
			ws.closeWithNotify(true, "目标电脑已断开远程连接")
		}
	})
	if err != nil {
		ws.sigSend(pubSignalMsg{
			Type:      "error",
			SessionID: ws.sid,
			Error:     "启动远程画面采集失败: " + err.Error(),
		})
		ws.close()
		return
	}

	ws.mu.Lock()
	if ws.closed || ws.authed {
		ws.mu.Unlock()
		ws.host.removeSession(sess.id)
		return
	}
	ws.authed = true
	ws.secure = secure
	ws.sess = sess
	queuedICE := ws.pendingICE
	ws.pendingICE = nil
	ws.mu.Unlock()

	for _, c := range queuedICE {
		sess.queueOrAddRTCICE(c)
	}

	hello := ws.host.buildHelloPayload(sess)
	hello["authMode"] = authMode
	if pakeRes != nil {
		hello["pake"] = pakeRes
	}
	if ticketProof != nil {
		hello["ticketProof"] = ticketProof
	}
	helloRaw, _ := json.Marshal(hello)
	ws.sigSend(pubSignalMsg{
		Type:      "web_auth_ok",
		SessionID: ws.sid,
		Payload:   helloRaw,
	})
	log.Printf("public-remote: web direct session authenticated (sid=%s mode=%s viewer=%s)", ws.sid, authMode, clientKey)
	go ws.reapWhenPeerGone(sess)
}

// webPeerGoneTimeout 是浏览器会话没有任何可用 WebRTC 连接时的最长保留时间;测试中会缩短。
var webPeerGoneTimeout = 60 * time.Second

// reapWhenPeerGone 回收浏览器端已离开的会话。正常情况下由信令服务器转发 close,
// 但信令重启或主机断网重连后,服务器已不认识旧会话,必须由主机自行发现并清理,
// 否则屏幕采集、静音、分辨率与自动锁屏都不会恢复。
func (w *hostWebDirectSession) reapWhenPeerGone(sess *nativeViewerSession) {
	tk := time.NewTicker(max(webPeerGoneTimeout/12, 20*time.Millisecond))
	defer tk.Stop()
	lastAlive := time.Now()
	for {
		select {
		case <-sess.ctx.Done():
			w.mu.Lock()
			current := !w.closed && w.sess == sess
			w.mu.Unlock()
			if current {
				w.closeWithNotify(true, "远程会话已结束")
			}
			return
		case <-tk.C:
		}
		w.mu.Lock()
		done := w.closed || w.inRelay || w.sess != sess
		w.mu.Unlock()
		if done {
			return
		}
		if p := sess.getRTCPeer(); p != nil && p.connected.Load() {
			lastAlive = time.Now()
		} else if time.Since(lastAlive) >= webPeerGoneTimeout {
			log.Printf("public-remote: web session reaped, viewer gone (sid=%s)", w.sid)
			w.closeWithNotify(true, "连接已中断，请重新连接")
			return
		}
	}
}

func (p *PublicRemoteManager) handleHostWebOffer(ctx context.Context, ws *hostWebDirectSession, sdpStr, codecPref string, payload json.RawMessage) {
	if sdpStr == "" {
		return
	}
	ws.mu.Lock()
	if ws.closed || !ws.authed || ws.sess == nil || ws.inRelay {
		ws.mu.Unlock()
		return
	}
	if ws.secure != nil {
		var auth struct {
			MAC string `json:"mac"`
		}
		_ = json.Unmarshal(payload, &auth)
		if !ws.secure.verifyOffer(sdpStr, codecPref, auth.MAC) {
			ws.mu.Unlock()
			log.Printf("public-remote: web offer rejected, SDP was altered in transit (sid=%s)", ws.sid)
			ws.closeWithNotify(true, "连接数据在传输途中被改动，已中止连接")
			return
		}
	}
	ws.offerSDP = sdpStr
	sess := ws.sess
	ws.mu.Unlock()

	raw, _ := json.Marshal(map[string]any{
		"type":  "rtc_offer",
		"sdp":   sdpStr,
		"codec": codecPref,
	})
	offerCtx := ctx
	if sess.ctx != nil {
		offerCtx = sess.ctx
	}
	ws.host.handleViewerMessage(offerCtx, sess, raw)
}

func (p *PublicRemoteManager) startHostWebRelayFallback(ctx context.Context, ws *hostWebDirectSession) {
	ws.mu.Lock()
	if ws.closed || !ws.authed || ws.inRelay {
		ws.mu.Unlock()
		return
	}
	ws.inRelay = true
	oldSess := ws.sess
	ws.sess = nil
	ws.mu.Unlock()

	// Release WebRTC-only external session before switching to 443 WSS relay session
	if oldSess != nil && ws.host != nil {
		ws.host.removeSession(oldSess.id)
	}

	relayURL := fmt.Sprintf("%s/relay?sid=%s&role=host",
		p.wsBaseURL(),
		url.QueryEscape(ws.sid),
	)
	hdr := p.relayAuthHeaders(http.Header{"X-SR-Relay-Token": []string{ws.relayTok}})
	dctx, dcancel := context.WithTimeout(ctx, 15*time.Second)
	conn, _, err := websocket.Dial(dctx, relayURL, &websocket.DialOptions{HTTPHeader: hdr, HTTPClient: directWSHTTPClient()})
	dcancel()
	if err != nil {
		log.Printf("public-remote: web 443 relay dial failed (sid=%s): %s", ws.sid, sanitizeDialErr(err))
		ws.close()
		return
	}

	ws.mu.Lock()
	if ws.closed {
		ws.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
		return
	}
	ws.relayConn = conn
	secure := ws.secure
	ws.mu.Unlock()

	log.Printf("public-remote: web 443 WSS relay established (sid=%s viewer=%s)", ws.sid, ws.viewerIP)
	var relay viewerWSConn = conn
	if secure != nil {
		relay = &sealedRelayWS{Conn: conn, s: secure.sealer}
	}
	ws.host.ServeAuthenticatedRelayWS(ctx, relay, "web-relay:"+ws.viewerIP)
	ws.close()
}
