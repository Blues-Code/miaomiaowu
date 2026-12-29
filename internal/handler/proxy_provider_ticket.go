package handler

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// 代理集合(proxy-provider)的下发凭证。
//
// 订阅文件里引用代理集合的地址是 /api/proxy-provider/{id}。早期由前端把编辑者的用户 token 直接写进文件,
// 于是拿到这份订阅的每台设备都拿到了别人的主 token。现在改为下发时逐个签发票据:
// 票据只能取这一个代理集合,并绑定到本次请求的身份——设备被吊销、用户 token 重置后随即失效。

const (
	proxyProviderPath      = "/api/proxy-provider/"
	proxyProviderTicketKey = "proxy_provider_ticket_key"

	providerKindDesktop = "desktop"
	providerKindMobile  = "mobile"
	providerKindLink    = "link" // 裸订阅链接、短链接、面板会话:按裸链接执行安全策略
)

var proxyProviderURLPattern = regexp.MustCompile(`(https?://[^\s"'<>]*?)?` + proxyProviderPath + `(\d+)(\?[^\s"'<>,]*)?`)

var errProviderTicketInvalid = errors.New("invalid token")

type providerGrant struct {
	configID int64
	fid      int64
	kind     string
	user     string
	device   string
	exp      int64 // 仅桌面设备:与其签名订阅链接同时到期,0 表示不限
}

// credential 返回票据绑定的凭证。凭证变化(吊销、重置)后旧票据自然验不过。
func (g providerGrant) credential(ctx context.Context, repo *storage.TrafficRepository) (string, error) {
	switch g.kind {
	case providerKindMobile:
		d, err := repo.GetMobileDevice(ctx, g.device)
		if err != nil {
			return "", err
		}
		if d.Revoked || d.Token == "" || d.FID != g.fid {
			return "", errProviderTicketInvalid
		}
		return d.Token, nil
	case providerKindDesktop:
		if g.exp < time.Now().Unix() {
			return "", errProviderTicketInvalid
		}
		if reg, ok := loadDesktopDevicesRegistry(); ok {
			entry, exists := reg[g.device]
			if fid := strings.TrimSpace(entry.FID); !exists || (fid != "" && fid != strconv.FormatInt(g.fid, 10)) {
				return "", errProviderTicketInvalid
			}
		}
		return "", nil
	case providerKindLink:
		current, err := repo.ResolveUsername(ctx, g.user)
		if err != nil {
			return "", err
		}
		// 校验时 user 来自请求参数,只能查询,不能顺手给不存在的用户建 token。
		return repo.UserToken(ctx, current)
	}
	return "", errProviderTicketInvalid
}

func (g providerGrant) sign(ctx context.Context, repo *storage.TrafficRepository) ([]byte, error) {
	cred, err := g.credential(ctx, repo)
	if err != nil {
		return nil, err
	}
	key, err := repo.SystemSecret(ctx, proxyProviderTicketKey)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, []byte(key))
	fmt.Fprintf(mac, "pp-v1|%d|%d|%s|%q|%q|%d|%q", g.configID, g.fid, g.kind, g.user, g.device, g.exp, cred)
	return mac.Sum(nil), nil
}

func (g providerGrant) query(sig []byte) string {
	q := url.Values{}
	q.Set("fid", strconv.FormatInt(g.fid, 10))
	q.Set("kind", g.kind)
	q.Set("user", g.user)
	if g.device != "" {
		q.Set("device", g.device)
	}
	if g.exp > 0 {
		q.Set("exp", strconv.FormatInt(g.exp, 10))
	}
	q.Set("ticket", hex.EncodeToString(sig))
	return q.Encode()
}

// verifyProviderTicket 校验请求携带的票据,返回当前用户名、设备身份和所属订阅。
func verifyProviderTicket(r *http.Request, repo *storage.TrafficRepository, configID int64) (string, subAuthInfo, int64, error) {
	fail := func() (string, subAuthInfo, int64, error) { return "", subAuthInfo{}, 0, errProviderTicketInvalid }
	q := r.URL.Query()
	fid, err := strconv.ParseInt(q.Get("fid"), 10, 64)
	if err != nil || fid <= 0 {
		return fail()
	}
	g := providerGrant{configID: configID, fid: fid, kind: q.Get("kind"), user: q.Get("user"), device: q.Get("device")}
	if raw := q.Get("exp"); raw != "" {
		if g.exp, err = strconv.ParseInt(raw, 10, 64); err != nil {
			return fail()
		}
	}
	got, err := hex.DecodeString(q.Get("ticket"))
	if err != nil {
		return fail()
	}
	want, err := g.sign(r.Context(), repo)
	if err != nil || !hmac.Equal(got, want) {
		return fail()
	}
	username, err := repo.ResolveUsername(r.Context(), g.user)
	if err != nil {
		return fail()
	}
	info := subAuthInfo{AuthKind: "user_token", VisitStatus: "ok", VisitReason: "代理集合"}
	switch g.kind {
	case providerKindMobile:
		d, err := repo.GetMobileDevice(r.Context(), g.device)
		if err != nil {
			return fail()
		}
		info.AuthKind, info.DeviceID, info.DeviceLabel, info.XuiUUID, info.AllowedFID = "mobile_device", d.ID, d.Label, d.XuiUUID, d.FID
	case providerKindDesktop:
		info.AuthKind, info.DeviceID, info.AllowedFID = "desktop_device", g.device, fid
	}
	return username, info, fid, nil
}

// signProxyProviderURLs 把下发内容里引用本站代理集合的地址换成带票据的地址,去掉其中的用户 token。
//
// 只在以下情况签发,否则去掉 token、不给票据:代理集合属于请求者;原地址带着代理集合所有者的有效 token;
// 或订阅文件本身(由管理员维护)引用了它。个人默认模板和覆写脚本由普通用户自己写,
// 里面出现别人的代理集合编号不代表有权访问。
// 指向其他站点的地址原样保留:既不是本站的代理集合,也不能把凭证发给第三方。
func (h *SubscriptionHandler) signProxyProviderURLs(r *http.Request, data []byte, filePath, username string, fid int64) []byte {
	info := subAuthInfoFromContext(r.Context())
	isDevice := info.AuthKind == "mobile_device" || info.AuthKind == "desktop_device"
	ctx := r.Context()

	if bytes.Contains(data, []byte(proxyProviderPath)) {
		inFile := map[string]bool{}
		if original, err := os.ReadFile(filePath); err == nil {
			for _, m := range proxyProviderURLPattern.FindAllSubmatch(original, -1) {
				inFile[string(m[2])] = true
			}
		}
		grant := providerGrant{fid: fid, kind: providerKindLink, user: username}
		switch info.AuthKind {
		case "mobile_device":
			grant.kind, grant.device = providerKindMobile, info.DeviceID
		case "desktop_device":
			grant.kind, grant.device = providerKindDesktop, info.DeviceID
			grant.exp, _ = strconv.ParseInt(r.URL.Query().Get("exp"), 10, 64)
		default:
			// 只用短链接或面板的用户可能还没有 token,票据要绑定它,先建好。
			if username != "" {
				if _, err := h.repo.GetOrCreateUserToken(ctx, username); err != nil {
					logger.Warn("[ProxyProvider] 读取用户 token 失败", "user", username, "error", err)
				}
			}
		}
		self := requestOrigin(r)

		data = proxyProviderURLPattern.ReplaceAllFunc(data, func(match []byte) []byte {
			m := proxyProviderURLPattern.FindSubmatch(match)
			origin, id := string(m[1]), string(m[2])
			tokenOwner := ""
			if q, err := url.ParseQuery(strings.TrimPrefix(string(m[3]), "?")); err == nil && q.Get("token") != "" {
				tokenOwner, _ = h.repo.ValidateUserToken(ctx, q.Get("token"))
			}
			if origin == "" {
				origin = self
			} else if u, err := url.Parse(origin); tokenOwner == "" && (err != nil || !strings.EqualFold(u.Host, requestHost(r))) {
				return match
			}
			bare := []byte(origin + proxyProviderPath + id)
			grant.configID, _ = strconv.ParseInt(id, 10, 64)
			config, err := h.repo.GetProxyProviderConfig(ctx, grant.configID)
			if err != nil || config == nil || username == "" || fid <= 0 ||
				(config.Username != username && config.Username != tokenOwner && !inFile[id]) {
				return bare
			}
			sig, err := grant.sign(ctx, h.repo)
			if err != nil {
				logger.Warn("[ProxyProvider] 签发票据失败", "config_id", grant.configID, "user", username, "error", err)
				return bare
			}
			return append(append(bare, '?'), grant.query(sig)...)
		})
	}

	// 兜底:设备配置里不允许出现任何用户 token,例如有人把自己的裸订阅链接当远程集合写进了文件。
	if isDevice {
		tokens, err := h.repo.ListUserTokens(ctx)
		if err != nil {
			logger.Warn("[Subscription] 检查下发内容中的用户 token 失败", "error", err)
		}
		for _, token := range tokens {
			if bytes.Contains(data, []byte(token)) {
				logger.Warn("[Subscription] 设备订阅内容夹带用户 token,已移除", "fid", fid, "device_id", info.DeviceID)
				data = bytes.ReplaceAll(data, []byte(token), []byte("removed"))
			}
		}
	}
	return data
}

// removeProviderTokens 在保存订阅文件前,把引用本站代理集合的地址改成相对路径并去掉用户 token。
// 下发时 signProxyProviderURLs 会补全域名并签发票据;指向其他站点的地址原样保留。
func removeProviderTokens(r *http.Request, repo *storage.TrafficRepository, data []byte) []byte {
	if !bytes.Contains(data, []byte(proxyProviderPath)) {
		return data
	}
	return proxyProviderURLPattern.ReplaceAllFunc(data, func(match []byte) []byte {
		m := proxyProviderURLPattern.FindSubmatch(match)
		q, err := url.ParseQuery(strings.TrimPrefix(string(m[3]), "?"))
		if err != nil || !q.Has("token") {
			return match
		}
		if u, err := url.Parse(string(m[1])); err != nil || (u.Host != "" && !strings.EqualFold(u.Host, requestHost(r))) {
			// 域名不同也可能是本站的另一个入口:带着本站有效 token 就按本站处理。
			if _, err := repo.ValidateUserToken(r.Context(), q.Get("token")); err != nil {
				return match
			}
		}
		return []byte(proxyProviderPath + string(m[2]))
	})
}

func requestHost(r *http.Request) string {
	if host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); host != "" {
		return host
	}
	return strings.TrimSpace(r.Host)
}

// requestOrigin 还原客户端访问本站用的地址。反代没有传协议时,域名按 https、IP 和 localhost 按 http 处理。
func requestOrigin(r *http.Request) string {
	host := requestHost(r)
	scheme := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
	if scheme == "" {
		u := url.URL{Host: host}
		_, ipErr := netip.ParseAddr(u.Hostname())
		if r.TLS == nil && (ipErr == nil || u.Hostname() == "localhost") {
			scheme = "http"
		} else {
			scheme = "https"
		}
	}
	return scheme + "://" + host
}
