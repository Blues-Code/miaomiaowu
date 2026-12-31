package handler

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"

	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/notify"
	"miaomiaowu/internal/storage"
)

type subAuthInfoCtxKey struct{}

// subAuthInfo tracks how a subscription request was authenticated and its security evaluation outcome.
type subAuthInfo struct {
	AuthKind    string // desktop_device | mobile_device | user_token | short_link | session
	DeviceID    string
	DeviceLabel string
	XuiUUID     string
	AllowedFID  int64 // when non-zero, restricts request strictly to this subscribe_file ID
	VisitStatus string
	VisitReason string
}

func withSubAuthInfo(ctx context.Context, info subAuthInfo) context.Context {
	return context.WithValue(ctx, subAuthInfoCtxKey{}, info)
}

func subAuthInfoFromContext(ctx context.Context) subAuthInfo {
	if v, ok := ctx.Value(subAuthInfoCtxKey{}).(subAuthInfo); ok {
		return v
	}
	return subAuthInfo{AuthKind: "user_token", VisitStatus: "ok"}
}

// desktopRegistryEntry 与 smartrealm_devices.py 写入的只读视图 /run/smartrealm-follow/devices.json 对应。
type desktopRegistryEntry struct {
	Public   string `json:"public"`
	FID      string `json:"fid"`
	Label    string `json:"label"`
	OS       string `json:"os"`
	Hostname string `json:"hostname"`
	Owner    string `json:"owner"`
	Source   string `json:"source"`
}

func desktopDevicesRegistryPath() string {
	if p := strings.TrimSpace(os.Getenv("SMARTREALM_DEVICES_FILE")); p != "" {
		return p
	}
	return "/run/smartrealm-follow/devices.json"
}

func loadDesktopDevicesRegistry() (map[string]desktopRegistryEntry, bool) {
	raw, err := os.ReadFile(desktopDevicesRegistryPath())
	if err != nil {
		return nil, false
	}
	var reg map[string]desktopRegistryEntry
	if err := json.Unmarshal(raw, &reg); err != nil {
		return nil, false
	}
	return reg, true
}

func deviceSubSigningSecret() []byte {
	if s := strings.TrimSpace(os.Getenv("SMARTREALM_DEVICE_SUB_SECRET")); s != "" {
		return []byte(s)
	}
	if s := strings.TrimSpace(os.Getenv("SMARTREALM_MESH_API_KEY")); s != "" {
		return []byte("sr-device-sub-v1:" + s)
	}
	return nil
}

// SignDesktopDeviceSubParams builds the deterministic HMAC-SHA256 signature verified by verifyDesktopDeviceSubAuth.
func SignDesktopDeviceSubParams(secret []byte, devID, fidStr, username string, exp int64) string {
	mac := hmac.New(sha256.New, secret)
	payload := fmt.Sprintf("v1|%s|%s|%s|%d", devID, fidStr, username, exp)
	_, _ = mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

var (
	errDesktopSubNotPresent = errors.New("not a device-signed request")
	errDesktopSubInvalid    = errors.New("设备订阅签名无效或已过期，请刷新客户端状态")
	errDesktopSubRevoked    = errors.New("该桌面设备授权已被吊销")
)

// verifyDesktopDeviceSubAuth checks HMAC-signed per-device subscription URLs issued to Ed25519-authenticated desktop agents.
func verifyDesktopDeviceSubAuth(r *http.Request) (username string, info subAuthInfo, err error) {
	q := r.URL.Query()
	devID := strings.TrimSpace(q.Get("dev"))
	sigHex := strings.TrimSpace(q.Get("sig"))
	if devID == "" && sigHex == "" {
		return "", subAuthInfo{}, errDesktopSubNotPresent
	}
	secret := deviceSubSigningSecret()
	if len(secret) == 0 {
		return "", subAuthInfo{}, errDesktopSubInvalid
	}
	fidStr := strings.TrimSpace(q.Get("fid"))
	user := strings.TrimSpace(q.Get("user"))
	expStr := strings.TrimSpace(q.Get("exp"))
	if devID == "" || fidStr == "" || user == "" || expStr == "" || sigHex == "" {
		return "", subAuthInfo{}, errDesktopSubInvalid
	}
	fid, perr := strconv.ParseInt(fidStr, 10, 64)
	if perr != nil || fid <= 0 {
		return "", subAuthInfo{}, errDesktopSubInvalid
	}
	exp, eerr := strconv.ParseInt(expStr, 10, 64)
	if eerr != nil || exp < time.Now().Unix() {
		return "", subAuthInfo{}, errDesktopSubInvalid
	}
	expected := SignDesktopDeviceSubParams(secret, devID, fidStr, user, exp)
	gotBytes, derr := hex.DecodeString(sigHex)
	expBytes, _ := hex.DecodeString(expected)
	if derr != nil || len(gotBytes) != len(expBytes) || !hmac.Equal(gotBytes, expBytes) {
		return "", subAuthInfo{}, errDesktopSubInvalid
	}

	label := ""
	// If runtime desktop registry is mounted, verify device is still active (instant revocation!) and matches fid.
	if reg, ok := loadDesktopDevicesRegistry(); ok {
		entry, exists := reg[devID]
		if !exists {
			return "", subAuthInfo{}, errDesktopSubRevoked
		}
		if strings.TrimSpace(entry.FID) != "" && strings.TrimSpace(entry.FID) != fidStr {
			return "", subAuthInfo{}, errDesktopSubRevoked
		}
		label = strings.TrimSpace(entry.Label)
		if label == "" {
			label = strings.TrimSpace(entry.Hostname)
		}
	}

	return user, subAuthInfo{
		AuthKind:    "desktop_device",
		DeviceID:    devID,
		DeviceLabel: label,
		AllowedFID:  fid,
		VisitStatus: "ok",
	}, nil
}

// desktopDevicesByUser 按归属人列出桌面设备。规则与灵域后端的 smartrealm_access.py 一致,两边统计的名额才对得上:
// 有归属记录的归登记人(改过名的换算成现用名);没有归属记录的,仅当订阅恰好只分配给一个普通用户时归该用户。
func desktopDevicesByUser(ctx context.Context, repo *storage.TrafficRepository) map[string][]string {
	out := make(map[string][]string)
	reg, ok := loadDesktopDevicesRegistry()
	if !ok || len(reg) == 0 {
		return out
	}
	renames := map[string]string{}
	if repo != nil {
		m, err := repo.UsernameRenames(ctx)
		if err != nil {
			logger.Warn("[SubSecurity] 读取改名记录失败,桌面设备归属可能不准", "error", err)
		} else {
			renames = m
		}
	}
	for devID, entry := range reg {
		owner := strings.TrimSpace(entry.Owner)
		if current, ok := renames[owner]; ok {
			owner = current
		}
		if owner == "" && repo != nil {
			if fid, err := strconv.ParseInt(strings.TrimSpace(entry.FID), 10, 64); err == nil {
				owner, _ = repo.SoleSubscriptionUser(ctx, fid)
			}
		}
		if owner == "" {
			continue
		}
		out[owner] = append(out[owner], devID)
	}
	return out
}

// usernameOwnsDesktopDevices 判断登记表里是否还有挂在这个名字下的桌面设备。
// 删除账号不会清理登记表(由灵域后端维护),这样的名字分配给别人,新账号会连同设备一起接手。
func usernameOwnsDesktopDevices(username string) bool {
	reg, _ := loadDesktopDevicesRegistry()
	for _, entry := range reg {
		if strings.TrimSpace(entry.Owner) == username {
			return true
		}
	}
	return false
}

var errUsernameOwnsDesktopDevices = errors.New("该用户名下仍有已登记的电脑，请先由管理员吊销这些电脑，或换一个用户名")

// subAlertDedup rate-limits security anomaly notifications per (username, reasonKey) to once per 15 minutes.
var (
	subAlertMu   sync.Mutex
	subAlertLast = make(map[string]int64)
)

func notifySubscriptionSecurityAlert(repo *storage.TrafficRepository, username, title, msg, dedupKey string) {
	now := time.Now().Unix()
	subAlertMu.Lock()
	if last, ok := subAlertLast[dedupKey]; ok && now-last < 900 {
		subAlertMu.Unlock()
		return
	}
	subAlertLast[dedupKey] = now
	subAlertMu.Unlock()

	logger.Warn("[SubSecurity] "+title, "user", username, "detail", msg)
	go EmitSystemNotification(repo, username, "security", "warn", title, msg, "/subscribe-files")
	if n := GetNotifier(); n != nil {
		go n.Send(context.Background(), notify.Event{
			Type:    notify.EventSubscribeFetch,
			Title:   "⚠️ " + title,
			Message: msg,
		})
	}
}

func isPublicIPStr(raw string) bool {
	addr, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	return !addr.IsLoopback() && !addr.IsPrivate() && !addr.IsLinkLocalUnicast() && !addr.IsUnspecified()
}

// enforceSubscriptionSecurityPolicy evaluates per-user strict mode & 24h multi-IP limits.
// Returns (updatedAuthInfo, allowed). If not allowed, it writes the 403 response and records the blocked visit.
func (h *SubscriptionHandler) enforceSubscriptionSecurityPolicy(
	w http.ResponseWriter,
	r *http.Request,
	username string,
	fid int64,
	displayName string,
) (subAuthInfo, bool) {
	info := subAuthInfoFromContext(r.Context())
	if info.VisitStatus == "" {
		info.VisitStatus = "ok"
	}
	if h == nil || h.repo == nil || strings.TrimSpace(username) == "" {
		return info, true
	}

	// Device-signed desktop agent must strictly match its authorized subscription file ID.
	if info.AllowedFID > 0 && fid > 0 && info.AllowedFID != fid {
		info.VisitStatus = "blocked_revoked"
		info.VisitReason = "设备订阅文件不匹配"
		h.recordVisitWithInfo(r, fid, username, info)
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "该设备无权访问此订阅文件", http.StatusForbidden)
		return info, false
	}

	// Authorized desktop agents & registered mobile devices bypass naked-link strict blocking & IP quota.
	if info.AuthKind == "desktop_device" || info.AuthKind == "mobile_device" {
		return info, true
	}

	policy, err := h.repo.GetUserSubscriptionPolicy(r.Context(), username)
	if err != nil {
		return info, true
	}
	now := time.Now().Unix()
	ip := GetClientIP(r)
	client := detectClientTypeFromUA(r.UserAgent())
	if client == "" {
		client = "未知客户端"
	}

	// 1. Strict device-authorization mode: reject naked links unless inside explicit temporary allow window.
	if policy.SubAuthMode == storage.SubAuthModeStrict {
		if policy.NakedAllowUntil > now {
			info.VisitStatus = "ok"
			info.VisitReason = "严格模式 · 临时放行窗口内"
			return info, true
		}
		info.VisitStatus = "blocked_strict"
		info.VisitReason = "严格模式已禁止裸订阅链接，请使用已授权的灵域客户端或手机专属链接"
		h.recordVisitWithInfo(r, fid, username, info)
		notifySubscriptionSecurityAlert(
			h.repo,
			username,
			"订阅拦截：未授权裸链拉取",
			fmt.Sprintf("用户 `%s` 的订阅 `%s` 处于严格设备授权模式，已拦截未授权拉取\n来源 IP: %s\n客户端: %s", username, displayName, ip, client),
			"strict:"+username+":"+ip,
		)
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "该账号已开启严格设备授权模式，禁止直接使用裸订阅链接；请通过已授权的灵域客户端或手机扫码专属链接接入。", http.StatusForbidden)
		return info, false
	}

	// 2. Monitored mode: track 24h distinct public IPs for sharing detection / optional auto-block.
	if policy.MaxIPs24h > 0 && isPublicIPStr(ip) {
		stats, serr := h.repo.GetUserVisitStats24h(r.Context(), username, now-86400)
		if serr == nil {
			alreadySeen := false
			for _, ex := range stats.UniqueIPs {
				if ex == ip {
					alreadySeen = true
					break
				}
			}
			if !alreadySeen && stats.UniqueIPCount >= policy.MaxIPs24h {
				nextCount := stats.UniqueIPCount + 1
				if policy.AutoBlockExcess {
					info.VisitStatus = "blocked_quota"
					info.VisitReason = fmt.Sprintf("24h 来源 IP 超限自动拦截 (%d/%d)", nextCount, policy.MaxIPs24h)
					h.recordVisitWithInfo(r, fid, username, info)
					notifySubscriptionSecurityAlert(
						h.repo,
						username,
						"订阅拦截：疑似多人共享（24h IP 超限）",
						fmt.Sprintf("用户 `%s` 的订阅 `%s` 24小时内已从 %d 个不同公网 IP 拉取（上限 %d），已自动拦截新 IP `%s`（%s）", username, displayName, nextCount, policy.MaxIPs24h, ip, client),
						"quota:"+username+":"+ip,
					)
					w.Header().Set("Cache-Control", "no-store")
					http.Error(w, "该订阅 24 小时内使用 IP 数已超过安全配额，已自动拦截；如为本人设备请联系管理员。", http.StatusForbidden)
					return info, false
				}
				info.VisitStatus = "alert_multi_ip"
				info.VisitReason = fmt.Sprintf("24h 来源 IP 超出警戒值 (%d/%d)", nextCount, policy.MaxIPs24h)
				notifySubscriptionSecurityAlert(
					h.repo,
					username,
					"订阅异常预警：24h 多 IP 拉取",
					fmt.Sprintf("用户 `%s` 的订阅 `%s` 24小时内出现第 %d 个不同公网 IP `%s`（警戒值 %d，客户端 %s），请核实是否存在链接外泄", username, displayName, nextCount, ip, policy.MaxIPs24h, client),
					"multiip:"+username+":"+ip,
				)
			}
		}
	}

	return info, true
}

// isLandingProxy 判断是否为 SmartRealm 落地节点:只有它们使用 3X-UI 凭证。
func isLandingProxy(name, typ, server string) bool {
	if !strings.EqualFold(strings.TrimSpace(typ), "vless") {
		return false
	}
	exitIP := strings.TrimSpace(os.Getenv("SMARTREALM_EXIT_IP"))
	return (exitIP != "" && strings.TrimSpace(server) == exitIP) || strings.Contains(strings.ToLower(name), "smartrealm")
}

// overrideDeviceCredential 对单个节点做同样的替换,供模板直出(Surge / Loon / QX / sing-box)在渲染前使用。
func overrideDeviceCredential(proxy map[string]any, xuiUUID string) {
	uid := strings.TrimSpace(xuiUUID)
	if uid == "" {
		return
	}
	name, _ := proxy["name"].(string)
	typ, _ := proxy["type"].(string)
	server, _ := proxy["server"].(string)
	if _, ok := proxy["uuid"]; ok && isLandingProxy(name, typ, server) {
		proxy["uuid"] = uid
	}
}

// landingUUIDs 从节点表收集落地节点的共享 UUID。同一个 UUID 也用在其他服务器上时不收录,换掉会让那些节点失效。
func (h *SubscriptionHandler) landingUUIDs(ctx context.Context) ([]string, error) {
	admin, err := h.repo.GetAdminUsername(ctx)
	if err != nil {
		return nil, err
	}
	nodes, err := h.repo.ListNodes(ctx, admin)
	if err != nil {
		return nil, err
	}
	landing := map[string]bool{}
	for _, node := range nodes {
		var p struct{ Type, Server, UUID string }
		if json.Unmarshal([]byte(node.ClashConfig), &p) != nil || p.UUID == "" {
			continue
		}
		if isLandingProxy(node.NodeName, p.Type, p.Server) {
			if _, shared := landing[p.UUID]; !shared {
				landing[p.UUID] = true
			}
		} else {
			landing[p.UUID] = false
		}
	}
	out := []string{}
	for id, ok := range landing {
		if ok {
			out = append(out, id)
		}
	}
	return out, nil
}

// overrideRawCredential 处理"原始输出"的订阅文件。内容可以是任意客户端格式:
// Clash YAML 按节点替换;其他格式(含整体 base64 的链接列表)按节点表里已知的落地 UUID 做文本替换。
func (h *SubscriptionHandler) overrideRawCredential(ctx context.Context, data []byte, xuiUUID string) []byte {
	uid := strings.TrimSpace(xuiUUID)
	if uid == "" {
		return data
	}
	data = applyDeviceCredentialOverride(data, uid)
	shared, err := h.landingUUIDs(ctx)
	if err != nil {
		logger.Warn("[SubSecurity] 读取落地节点失败,原始输出未替换设备凭证", "error", err)
		return data
	}
	replace := func(b []byte) []byte {
		for _, id := range shared {
			b = bytes.ReplaceAll(b, []byte(id), []byte(uid))
		}
		return b
	}
	if decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(data))); err == nil && len(decoded) > 0 {
		if replaced := replace(decoded); !bytes.Equal(replaced, decoded) {
			return []byte(base64.StdEncoding.EncodeToString(replaced))
		}
		return data
	}
	return replace(data)
}

// applyDeviceCredentialOverride replaces the VLESS UUID ONLY on the SmartRealm landing proxy
// when serving a subscription to an authorized device that has a dedicated 3X-UI credential.
func applyDeviceCredentialOverride(data []byte, xuiUUID string) []byte {
	uid := strings.TrimSpace(xuiUUID)
	if uid == "" || len(data) == 0 {
		return data
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(data, &doc); err != nil || len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return data
	}
	root := doc.Content[0]
	changed := false

	for i := 0; i < len(root.Content)-1; i += 2 {
		if root.Content[i].Value != "proxies" || root.Content[i+1].Kind != yaml.SequenceNode {
			continue
		}
		for _, proxyNode := range root.Content[i+1].Content {
			if proxyNode.Kind != yaml.MappingNode {
				continue
			}
			var pName, pType, pServer string
			var uuidValNode *yaml.Node
			for j := 0; j < len(proxyNode.Content)-1; j += 2 {
				k := proxyNode.Content[j].Value
				v := proxyNode.Content[j+1]
				switch k {
				case "name":
					pName = v.Value
				case "type":
					pType = v.Value
				case "server":
					pServer = v.Value
				case "uuid":
					uuidValNode = v
				}
			}
			if uuidValNode == nil || !isLandingProxy(pName, pType, pServer) {
				continue
			}
			if uuidValNode.Value != uid {
				uuidValNode.Value = uid
				changed = true
			}
		}
	}
	if !changed {
		return data
	}
	out, err := yaml.Marshal(&doc)
	if err != nil || len(out) == 0 {
		return data
	}
	return out
}

// NewUserSubscriptionPolicyHandler POST /api/admin/users/subscription-policy
func NewUserSubscriptionPolicyHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("user subscription policy handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}
		var payload struct {
			Username         string `json:"username"`
			SubAuthMode      string `json:"sub_auth_mode"`
			MaxDevices       *int   `json:"max_devices"`
			MaxIPs24h        *int   `json:"max_ips_24h"`
			AutoBlockExcess  *bool  `json:"auto_block_excess"`
			NakedOpenSeconds *int64 `json:"naked_open_seconds"` // >0 opens temporary window; 0 clears it
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		username := strings.TrimSpace(payload.Username)
		if username == "" {
			writeError(w, http.StatusBadRequest, errors.New("username 必填"))
			return
		}
		cur, err := repo.GetUserSubscriptionPolicy(r.Context(), username)
		if err != nil {
			if errors.Is(err, storage.ErrUserNotFound) {
				writeError(w, http.StatusNotFound, errors.New("用户不存在"))
				return
			}
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		if strings.TrimSpace(payload.SubAuthMode) != "" {
			cur.SubAuthMode = storage.NormalizeSubAuthMode(payload.SubAuthMode)
		}
		if payload.MaxDevices != nil {
			cur.MaxDevices = *payload.MaxDevices
		}
		if payload.MaxIPs24h != nil {
			cur.MaxIPs24h = *payload.MaxIPs24h
		}
		if payload.AutoBlockExcess != nil {
			cur.AutoBlockExcess = *payload.AutoBlockExcess
		}
		if payload.NakedOpenSeconds != nil {
			sec := *payload.NakedOpenSeconds
			if sec == 0 {
				cur.NakedAllowUntil = 0
			} else if sec < 60 || sec > 7*86400 {
				writeError(w, http.StatusBadRequest, errors.New("临时放行时长须在 60 秒到 7 天之间"))
				return
			} else {
				cur.NakedAllowUntil = time.Now().Unix() + sec
			}
		}
		updated, err := repo.SetUserSubscriptionPolicy(r.Context(), cur)
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		logger.Info("[SubSecurity] 管理员更新用户订阅安全策略",
			"username", username,
			"mode", updated.SubAuthMode,
			"max_devices", updated.MaxDevices,
			"max_ips_24h", updated.MaxIPs24h,
			"auto_block", updated.AutoBlockExcess,
			"naked_allow_until", updated.NakedAllowUntil,
		)
		respondJSON(w, http.StatusOK, updated)
	})
}

// NewAdminResetUserTokenHandler POST /api/admin/users/reset-token {username}
// Rotates a user's naked subscription token so leaked links die immediately without affecting authorized desktop/mobile devices.
func NewAdminResetUserTokenHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("admin reset user token handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}
		var payload struct {
			Username string `json:"username"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		username := strings.TrimSpace(payload.Username)
		if username == "" {
			writeError(w, http.StatusBadRequest, errors.New("username 必填"))
			return
		}
		if _, err := repo.GetUser(r.Context(), username); err != nil {
			writeError(w, http.StatusNotFound, errors.New("用户不存在"))
			return
		}
		if _, err := repo.ResetUserToken(r.Context(), username); err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		logger.Info("[SubSecurity] 管理员重置用户订阅 Token（旧裸链已作废）", "username", username)
		respondJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"username": username,
			"message":  "已重置该用户的明文订阅链接 Token（旧链接立即失效，已授权灵域桌面端与手机专属设备不受影响）",
		})
	})
}

type userSecuritySummary struct {
	Username               string   `json:"username"`
	SubAuthMode            string   `json:"sub_auth_mode"`
	MaxDevices             int      `json:"max_devices"`
	MaxIPs24h              int      `json:"max_ips_24h"`
	AutoBlockExcess        bool     `json:"auto_block_excess"`
	NakedAllowUntil        int64    `json:"naked_allow_until,omitempty"`
	SubscriptionFetch      string   `json:"subscription_fetch"`
	SubscriptionFetchUntil int64    `json:"subscription_fetch_until,omitempty"`
	AuthorizedDesktopCount int      `json:"authorized_desktop_count"`
	AuthorizedMobileCount  int      `json:"authorized_mobile_count"`
	UniqueIPs24h           []string `json:"unique_ips_24h"`
	UniqueIPCount24h       int      `json:"unique_ip_count_24h"`
	UnverifiedPulls24h     int      `json:"unverified_pulls_24h"`
	BlockedPulls24h        int      `json:"blocked_pulls_24h"`
	AlertPulls24h          int      `json:"alert_pulls_24h"`
	RiskLevel              string   `json:"risk_level"` // ok | warn | high
	RiskReasons            []string `json:"risk_reasons"`
}

func computeUserRisk(p storage.UserSubscriptionPolicy, desktopCnt, mobileCnt int, st storage.UserVisitStats24h) (string, []string) {
	level := "ok"
	reasons := []string{}
	totalDev := desktopCnt + mobileCnt
	if p.MaxDevices > 0 && totalDev > p.MaxDevices {
		level = "warn"
		reasons = append(reasons, fmt.Sprintf("授权设备超额 (%d/%d)", totalDev, p.MaxDevices))
	}
	if p.MaxIPs24h > 0 && st.UniqueIPCount > p.MaxIPs24h {
		level = "high"
		reasons = append(reasons, fmt.Sprintf("24h 多 IP 拉取 (%d/%d)", st.UniqueIPCount, p.MaxIPs24h))
	}
	if st.BlockedPulls > 0 {
		if level != "high" {
			level = "warn"
		}
		reasons = append(reasons, fmt.Sprintf("24h 拦截 %d 次异常拉取", st.BlockedPulls))
	}
	if st.AlertPulls > 0 && level == "ok" {
		level = "warn"
		reasons = append(reasons, fmt.Sprintf("24h 触发 %d 次异常预警", st.AlertPulls))
	}
	return level, reasons
}

// NewSubscriptionSecurityOverviewHandler GET /api/admin/subscription-security
func NewSubscriptionSecurityOverviewHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("subscription security overview handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only GET is supported"))
			return
		}
		ctx := r.Context()
		users, err := repo.ListUsers(ctx, 1000)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		policies, _ := repo.ListUserSubscriptionPolicies(ctx)
		fetchMap, _ := repo.ListUserSubscriptionFetch(ctx)
		mobileCounts, _ := repo.CountActiveMobileDevicesByOwner(ctx)
		desktopMap := desktopDevicesByUser(ctx, repo)
		since := time.Now().Unix() - 86400
		statsMap, _ := repo.ListUserVisitStats24h(ctx, since)
		visits, _ := repo.SubscriptionVisits(ctx)
		now := subscriptionFetchNow()

		summaries := make([]userSecuritySummary, 0, len(users))
		for _, u := range users {
			p, ok := policies[u.Username]
			if !ok {
				p = storage.UserSubscriptionPolicy{
					Username:    u.Username,
					SubAuthMode: storage.SubAuthModeMonitored,
					MaxDevices:  storage.DefaultMaxDevices,
					MaxIPs24h:   storage.DefaultMaxIPs24h,
				}
			}
			sf := storage.SubscriptionFetchStatus{State: storage.SubscriptionFetchOn}
			if raw, ok := fetchMap[u.Username]; ok {
				sf = raw.Effective(now)
			}
			st := statsMap[u.Username]
			if st.UniqueIPs == nil {
				st.UniqueIPs = []string{}
			}
			dCnt := len(desktopMap[u.Username])
			mCnt := mobileCounts[u.Username]
			riskLvl, riskReasons := computeUserRisk(p, dCnt, mCnt, st)
			summaries = append(summaries, userSecuritySummary{
				Username:               u.Username,
				SubAuthMode:            p.SubAuthMode,
				MaxDevices:             p.MaxDevices,
				MaxIPs24h:              p.MaxIPs24h,
				AutoBlockExcess:        p.AutoBlockExcess,
				NakedAllowUntil:        p.NakedAllowUntil,
				SubscriptionFetch:      sf.State,
				SubscriptionFetchUntil: sf.Until,
				AuthorizedDesktopCount: dCnt,
				AuthorizedMobileCount:  mCnt,
				UniqueIPs24h:           st.UniqueIPs,
				UniqueIPCount24h:       st.UniqueIPCount,
				UnverifiedPulls24h:     st.UnverifiedPulls,
				BlockedPulls24h:        st.BlockedPulls,
				AlertPulls24h:          st.AlertPulls,
				RiskLevel:              riskLvl,
				RiskReasons:            riskReasons,
			})
		}

		respondJSON(w, http.StatusOK, map[string]any{
			"users":  summaries,
			"visits": visits,
		})
	})
}
