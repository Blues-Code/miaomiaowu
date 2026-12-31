package handler

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// 首次在客户端登录时，客户端已经为即将激活的设备生成了密钥。
// 只记公钥；未完成登记、已撤销或被换过密钥的设备仍无法使用它。
func rememberLoginDesktop(r *http.Request, repo *storage.TrafficRepository, user storage.User) {
	public := r.Header.Get("X-SR-Login-Public")
	if public == "" || r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" {
		return
	}
	if key, err := base64.StdEncoding.DecodeString(public); err == nil && len(key) == ed25519.PublicKeySize {
		if err := repo.RememberDesktopLoginKey(r.Context(), user, public); err != nil {
			logger.Warn("无法记录客户端公钥，首次授权网页时需重新验证", "error", err)
		}
	}
}

// 授权只认显式归属。不能使用订阅唯一成员、管理员身份或客户端自报的用户名推断。
type desktopIdentity struct {
	device, public, username, fid string
}

func (h *desktopLogin) identity(ctx context.Context, device string) (desktopIdentity, storage.User, bool) {
	reg, ok := loadDesktopDevicesRegistry()
	d := reg[device]
	fid, err := strconv.ParseInt(d.FID, 10, 64)
	if !ok || err != nil || fid <= 0 || d.Public == "" || strings.TrimSpace(d.Owner) == "" {
		return desktopIdentity{}, storage.User{}, false
	}
	name, err := h.repo.ResolveUsername(ctx, d.Owner)
	if err != nil {
		return desktopIdentity{}, storage.User{}, false
	}
	user, err := h.repo.GetUser(ctx, name)
	if err != nil || !user.IsActive {
		return desktopIdentity{}, storage.User{}, false
	}
	if _, err := h.repo.GetSubscribeFileByID(ctx, fid); err != nil {
		return desktopIdentity{}, storage.User{}, false
	}
	if allowed, err := h.repo.UserHasAccessToSubscribeFile(ctx, name, fid); err != nil || !allowed {
		return desktopIdentity{}, storage.User{}, false
	}
	return desktopIdentity{device, d.Public, name, d.FID}, user, true
}

// 确认和领取都重新查登记表与账号，避免在等待期间撤销设备或改密后仍能登录。
// 只有原本就要求验证密码的确认步骤，才允许尚未获得本人授权的公钥。
func (h *desktopLogin) revalidate(ctx context.Context, f *desktopFlow) (storage.User, bool) {
	d, user, ok := h.identity(ctx, f.identity.device)
	if !ok || d != f.identity || user.TOTPEnabled != f.totp {
		return storage.User{}, false
	}
	if f.state == "pending" && f.password {
		return user, true
	}
	known, err := h.repo.DesktopLoginKeyKnown(ctx, d.username, d.public)
	return user, err == nil && known
}

// 与 smartrealm/agent/console_login.go 对应。确认签名包含浏览器就绪后才发出的挑战，
// 不能把设备上报、轮询、其他请求或另一个站点上的签名当成同意。
func (d desktopIdentity) verifies(origin string, in desktopRequest) bool {
	key, err := base64.StdEncoding.DecodeString(d.public)
	if err != nil || len(key) != ed25519.PublicKeySize || d.device != in.Device {
		return false
	}
	sig, err := base64.StdEncoding.DecodeString(in.Signature)
	message := fmt.Sprintf("sr-console-v1\n%s\n%s\n%s\n%s\n%d\n%s\n%s",
		origin, in.Device, in.Action, in.ID, in.Time, in.Path, in.Challenge)
	return err == nil && ed25519.Verify(key, []byte(message), sig)
}

// 只有请求着陆到浏览器、且浏览器同意换号之后，桌面端才会拿到确认所需的信息。
func (h *desktopLogin) device(w http.ResponseWriter, r *http.Request, f *desktopFlow, in desktopRequest) {
	if in.Action == "watch" {
		if f.state != "pending" {
			desktopReply(w, f.state)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"state": "pending", "username": f.identity.username, "browser": f.browser, "number": f.number,
			"challenge": f.challenge, "needsPassword": f.password, "needsCode": f.totp,
		})
		return
	}
	if in.Action == "deny" && f.state != "done" {
		f.state = "denied"
		desktopReply(w, f.state)
		return
	}
	if f.state != "pending" || f.challenge == "" || in.Challenge != f.challenge {
		writeError(w, 409, errors.New("授权请求已失效"))
		return
	}

	user, ok := h.revalidate(r.Context(), f)
	if !ok {
		f.state = "denied"
		writeError(w, 403, errors.New("设备或账号状态已变化，请重新登录"))
		return
	}
	if f.password {
		// 旧设备、代激活和重置密码后的设备需要重新证明账号身份。
		ip := GetClientIP(r)
		if err := h.limiter.Attempt(ip, user.Username); err != nil {
			writeError(w, 429, errors.New("登录尝试过多，请稍后重试"))
			return
		}
		if valid, err := h.manager.Authenticate(r.Context(), user.Username, in.Password); err != nil || !valid {
			writeError(w, 401, errors.New("账号密码不正确"))
			return
		}
		h.limiter.RecordSuccess(ip, user.Username)
	}
	if f.totp {
		if f.secondFactor == "" {
			token, err := h.factors.Issue(user.Username, false)
			if err != nil {
				writeError(w, 500, errors.New("暂时无法验证，请稍后再试"))
				return
			}
			f.secondFactor = token
		}
		attempt, err := h.factors.Attempt(f.secondFactor)
		if err != nil {
			f.state = "denied"
			writeTwoFactorAttemptError(w, err)
			return
		}
		if !auth.ValidateTOTPCode(user.TOTPSecret, strings.TrimSpace(in.Code)) {
			if attempt.Last {
				f.state = "denied"
			}
			writeError(w, 401, errors.New("两步验证码不正确"))
			return
		}
		if !h.factors.Consume(f.secondFactor) {
			f.state = "denied"
			writeTwoFactorAttemptError(w, auth.ErrTwoFactorTokenInvalid)
			return
		}
	}
	if !h.now().Before(f.expires) {
		desktopReply(w, "expired")
		return
	}
	if f.password {
		if err := h.repo.RememberDesktopLoginKey(r.Context(), user, f.identity.public); err != nil {
			f.state = "denied"
			writeError(w, 503, errors.New("无法保存设备授权，请重新登录"))
			return
		}
	}
	f.state = "approved"
	desktopReply(w, f.state)
}
