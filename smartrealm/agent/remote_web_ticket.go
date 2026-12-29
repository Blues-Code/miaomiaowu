package main

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha512"
	"errors"
	"fmt"
	"strings"
)

// 浏览器同账号免密登录。面板签发的票据绑定浏览器的一次性 X25519 公钥,目标电脑用设备私钥签名自己的
// 一次性公钥,浏览器再用面板给出的设备公钥核对。双方得出的密钥与验证码登录一样用于校验 SDP 和加密
// 443 中继,因此只转发消息的信令服务器无法冒用票据,也无法居中。
//
// 浏览器端实现在 miaomiaowu/src/lib/remote-pake.ts。

type webRemoteTicket struct {
	DeviceID  string `json:"deviceId"`
	User      string `json:"user"`
	Exp       int64  `json:"exp"`
	Nonce     string `json:"nonce"`
	ViewerKey string `json:"viewerKey"`
	Sig       string `json:"sig"`
}

// webRemoteTicketMessage 必须与 smartrealm-overview.py 的 issue_web_remote_ticket 一致。
func webRemoteTicketMessage(deviceID, user string, exp int64, nonce, viewerKey string) string {
	return fmt.Sprintf("sr-web-remote-v2:%s:%s:%d:%s:%s", deviceID, user, exp, nonce, viewerKey)
}

// webTicketProof 是目标电脑的应答:一次性公钥与设备签名。
type webTicketProof struct {
	Key string `json:"key"`
	Sig string `json:"sig"`
}

func webTicketTranscript(deviceID, sid, nonce string, viewerPub, hostPub []byte) []byte {
	return cpaceLVCat([]byte("sr-web-ticket-v2"), []byte(strings.ToLower(deviceID)), []byte(sid), []byte(nonce), viewerPub, hostPub)
}

func webTicketKey(transcript, shared []byte) []byte {
	sum := sha512.Sum512(cpaceLVCat([]byte("sr-web-ticket-v2-key"), transcript, shared))
	return sum[:]
}

// newWebTicketSession 在票据通过校验后调用。
func (r *RemoteManager) newWebTicketSession(t webRemoteTicket, sid string) (*pakeWebSecure, webTicketProof, error) {
	eph, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, webTicketProof{}, err
	}
	return r.webTicketSessionWith(t, sid, eph)
}

func (r *RemoteManager) webTicketSessionWith(t webRemoteTicket, sid string, eph *ecdh.PrivateKey) (*pakeWebSecure, webTicketProof, error) {
	r.mu.Lock()
	cfg := r.cfg
	r.mu.Unlock()
	if cfg == nil {
		return nil, webTicketProof{}, errors.New("设备尚未配对")
	}
	device, err := cfg.privKey()
	if err != nil {
		return nil, webTicketProof{}, err
	}
	raw, err := pakeDecode(t.ViewerKey, 32)
	if err != nil {
		return nil, webTicketProof{}, err
	}
	viewer, err := ecdh.X25519().NewPublicKey(raw)
	if err != nil {
		return nil, webTicketProof{}, err
	}
	shared, err := eph.ECDH(viewer) // 低阶点会返回错误
	if err != nil {
		return nil, webTicketProof{}, err
	}
	hostPub := eph.PublicKey().Bytes()
	transcript := webTicketTranscript(strings.TrimSpace(cfg.DeviceID), sid, t.Nonce, raw, hostPub)
	secure, err := newPAKEWebSecure(webTicketKey(transcript, shared))
	if err != nil {
		return nil, webTicketProof{}, err
	}
	return secure, webTicketProof{Key: pakeEncode(hostPub), Sig: pakeEncode(ed25519.Sign(device, transcript))}, nil
}
