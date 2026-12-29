package storage

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"miaomiaowu/internal/devicedb"
)

// 手机设备(mobile_devices)存储层。
//
// 一台手机 = 一条记录 = 一个设备级 token。手机订阅链接形如 /api/mobile/sub/<token>,
// 链接里不带用户 token,所以"吊销某台手机"只需让这个 token 失效,不影响用户主链接和其他设备
// (决策见 docs/decisions.md)。
//
// 记录有三种来源,行为差异集中在这里,handler 不需要关心:
//   - 扫码配对(pair):创建时 status=pending、platform 为空,10 分钟内必须被手机首次访问认领,
//     过期未认领的记录在列表查询时顺手清理;
//   - 手动登记(manual):创建即 active,平台由管理员选定,适合复制链接手动导入,不设过期;
//   - UA 自动发现(auto-前缀 id):用户用普通订阅链接拉取时按 UA 记一笔,仅用于展示,
//     没有 token,不能用来鉴权,"吊销"即删除记录(下次拉取会重新出现)。

const mobileDevicesSchema = `
CREATE TABLE IF NOT EXISTS mobile_devices (
	id TEXT PRIMARY KEY,
	fid INTEGER NOT NULL,
	owner TEXT NOT NULL DEFAULT '',
	label TEXT NOT NULL DEFAULT '',
	platform TEXT NOT NULL DEFAULT 'android',
	client_hint TEXT NOT NULL DEFAULT 'auto',
	client TEXT NOT NULL DEFAULT '',
	user_agent TEXT NOT NULL DEFAULT '',
	last_ip TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL DEFAULT 0,
	last_seen INTEGER NOT NULL DEFAULT 0,
	pull_count INTEGER NOT NULL DEFAULT 0,
	revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mobile_devices_fid ON mobile_devices(fid);
`

// mobileDeviceColumns 是在初版表结构之上追加的列。线上库可能已由旧版本建过表,
// 所以逐列 ALTER 补齐,而不是改 CREATE 语句。
var mobileDeviceColumns = []struct{ name, def string }{
	{"token", "TEXT NOT NULL DEFAULT ''"},
	{"status", "TEXT NOT NULL DEFAULT 'active'"},
	{"model", "TEXT NOT NULL DEFAULT ''"},
	{"os_version", "TEXT NOT NULL DEFAULT ''"},
	{"screen", "TEXT NOT NULL DEFAULT ''"},
	{"expires_at", "INTEGER NOT NULL DEFAULT 0"},
	{"enrolled_at", "INTEGER NOT NULL DEFAULT 0"},
	// details 存登记页采集的扩展信息(JSON,结构见 MobileDeviceDetails)。
	// 用一列 JSON 而不是每项一列:这些字段只用于展示、不参与查询,且随浏览器能力增减,
	// 加字段不必再做表结构迁移。
	{"details", "TEXT NOT NULL DEFAULT '{}'"},
	{"xui_uuid", "TEXT NOT NULL DEFAULT ''"},
	{"xui_email", "TEXT NOT NULL DEFAULT ''"},
	{"xui_last_online", "INTEGER NOT NULL DEFAULT 0"},
	{"xui_up", "INTEGER NOT NULL DEFAULT 0"},
	{"xui_down", "INTEGER NOT NULL DEFAULT 0"},
}

const (
	MobileStatusPending = "pending"
	MobileStatusActive  = "active"

	// MobilePairTTL 扫码/微信转发手机专属配对码的有效期: 24 小时内首次打开登记页或导入客户端即自动锁定为该手机(active),
	// 既方便微信发给本人/好友导入,又仍严格保持一机一码、随时可单台吊销。
	MobilePairTTL = 24 * time.Hour

	mobileAutoIDPrefix = "auto-"
	mobileUAMaxLen     = 180
)

var (
	ErrMobileDeviceNotFound = errors.New("手机设备不存在")
	ErrMobileDeviceRevoked  = errors.New("该手机订阅已被吊销")
	ErrMobileDeviceExpired  = errors.New("配对二维码已过期，请在面板重新生成")
	// ErrMobileDeviceClaimed 表示链接已被另一种平台的手机认领,防止同一个二维码被多台手机复用登记。
	ErrMobileDeviceClaimed = errors.New("该二维码已被其他手机使用")
	ErrMobileDeviceInvalid = errors.New("手机设备参数无效")
	ErrMobileDeviceQuota   = errors.New("已达到该账号授权设备上限")
)

// MobileQuotaError 携带当前占用数,errors.Is(err, ErrMobileDeviceQuota) 为真。
type MobileQuotaError struct{ Used, Max int }

func (e *MobileQuotaError) Error() string {
	return fmt.Sprintf("已达到该账号授权设备上限（%d / %d 台），请先吊销闲置设备或联系管理员扩容", e.Used, e.Max)
}

func (e *MobileQuotaError) Unwrap() error { return ErrMobileDeviceQuota }

// MobileDevice 是对外(管理 API、登记页)暴露的设备视图,JSON 字段名与前端 MobileDeviceRecord 对齐。
type MobileDevice struct {
	ID         string `json:"id"`
	FID        int64  `json:"fid"`
	Owner      string `json:"owner"`
	Label      string `json:"label"`
	Platform   string `json:"platform"`
	ClientHint string `json:"clientHint"`
	Client     string `json:"client"`
	UserAgent  string `json:"userAgent"`
	LastIP     string `json:"lastIp"`
	CreatedAt  int64  `json:"createdAt"`
	LastSeen   int64  `json:"lastSeen"`
	PullCount  int64  `json:"pullCount"`
	Revoked    bool   `json:"revoked"`
	Token      string `json:"token,omitempty"`
	Status     string `json:"status"`
	Model      string `json:"model"`
	OSVersion  string `json:"osVersion"`
	Screen     string `json:"screen"`
	ExpiresAt  int64  `json:"expiresAt"`
	EnrolledAt int64  `json:"enrolledAt"`
	// Verified=false 表示仅凭 UA 自动发现,UA 可伪造,只能作展示参考。
	Verified bool `json:"verified"`
	// Details 登记页采集的扩展信息;从未在浏览器打开过的设备为零值。
	Details MobileDeviceDetails `json:"details"`
	// LastIPVia 说明 LastIP 的来源类别(devicedb.IPVia*):local-proxy 表示经本机节点,
	// 看到的是容器地址而不是手机真实 IP。读取时按 LastIP 现算,不落库。
	LastIPVia string `json:"lastIpVia,omitempty"`
	// LastVpnPing / VpnOnline 由服务端内存 204 心跳或 3X-UI 专属凭证实时填充。
	LastVpnPing int64 `json:"lastVpnPing,omitempty"`
	VpnOnline   bool  `json:"vpnOnline"`
	// 3X-UI 手机专属落地凭证与实时在线/流量统计（XuiUUID 不对外暴露给前端）
	XuiUUID       string `json:"-"`
	XuiEmail      string `json:"xuiEmail,omitempty"`
	XuiLastOnline int64  `json:"xuiLastOnline,omitempty"`
	XuiUp         int64  `json:"xuiUp,omitempty"`
	XuiDown       int64  `json:"xuiDown,omitempty"`
}

// MobileDeviceDetails 是浏览器登记页能拿到的全部扩展信息(无需任何授权弹窗)。
// 所有字段都可能缺失:不同浏览器开放的能力不同(例如 iPhone 不提供内存和电量,
// 微信内置浏览器不提供 UA-CH),展示层按“有什么显示什么”处理。
type MobileDeviceDetails struct {
	// 产品信息:安卓由型号代码查 Google Play 设备清单得到;iPhone 由屏幕和系统版本推断,
	// ProductCandidates 是同尺寸的候选机型,Product 是给人看的一行摘要。
	Brand             string   `json:"brand,omitempty"`
	Product           string   `json:"product,omitempty"`
	ProductCandidates []string `json:"productCandidates,omitempty"`
	// 硬件
	Arch        string  `json:"arch,omitempty"`        // CPU 架构,如 arm
	Bitness     string  `json:"bitness,omitempty"`     // 64 / 32
	CPUCores    int     `json:"cpuCores,omitempty"`    // 逻辑核数
	MemoryGB    float64 `json:"memoryGB,omitempty"`    // 浏览器给的内存档位,上限 8,仅 Chromium 提供
	GPU         string  `json:"gpu,omitempty"`         // WebGL 渲染器,如 Adreno (TM) 750
	TouchPoints int     `json:"touchPoints,omitempty"` // 最大触点数
	ColorDepth  int     `json:"colorDepth,omitempty"`
	// 系统与环境
	Language string `json:"language,omitempty"`
	Timezone string `json:"timezone,omitempty"`
	DarkMode *bool  `json:"darkMode,omitempty"`
	// 浏览器(服务端按 UA 识别)
	Browser        string `json:"browser,omitempty"`
	BrowserVersion string `json:"browserVersion,omitempty"`
	InApp          string `json:"inApp,omitempty"` // 在哪个 App 的内置浏览器里打开,如“微信”
	// 状态(上报那一刻的快照,仅安卓 Chromium 提供)
	Network  string `json:"network,omitempty"`  // wifi / cellular / 4g 等
	Battery  *int   `json:"battery,omitempty"`  // 电量百分比
	Charging *bool  `json:"charging,omitempty"` // 是否在充电
	// ReportedAt 最近一次登记页上报时间(unix 秒)
	ReportedAt int64 `json:"reportedAt,omitempty"`
}

// displayModel 是命名和展示时用的机型:有翻译出的产品名就用产品名,否则用原始型号代码。
func (d MobileDevice) displayModel() string {
	return firstNonEmpty(d.Details.Product, d.Model)
}

// MobileDeviceCreate 是创建设备的入参;Pair=true 走扫码配对(待认领、限时),否则为手动登记。
type MobileDeviceCreate struct {
	FID        int64
	Owner      string
	Label      string
	Platform   string
	ClientHint string
	Pair       bool
	// MaxDevices 账号授权设备上限,0 表示不限;OtherDevices 是手机以外(桌面端)已占用的名额。
	// 放在入参里由存储层在同一事务内核对,避免并发创建越过上限。
	MaxDevices   int
	OtherDevices int
}

// MobileDeviceSighting 是一次"手机出现"的观测数据:登记页上报或客户端拉订阅时采集。
// Platform 只能是 android/ios,由 handler 按 UA 判定,不信任页面自报。
type MobileDeviceSighting struct {
	Platform  string
	Client    string
	Model     string
	OSVersion string
	Screen    string
	UserAgent string
	IP        string
	// FromPage=true 表示来自浏览器登记页(带机型信息,且要做平台一致性校验);
	// false 表示 VPN 客户端拉订阅,只刷新活跃信息、不因平台不同而拒绝拉取。
	FromPage bool
	// Details 登记页上报的扩展信息;为 nil 表示本次没有(客户端拉取)。
	// 与已有信息合并:本次有值的字段覆盖旧值,本次缺失的字段保留旧值
	// (例如先用 Chrome 上报过内存,后来用微信打开时拿不到内存,不应把它清空)。
	Details *MobileDeviceDetails
}

const mobileDeviceSelect = `SELECT id, fid, owner, label, platform, client_hint, client, user_agent, last_ip,
	created_at, last_seen, pull_count, revoked, token, status, model, os_version, screen, expires_at, enrolled_at, details,
	xui_uuid, xui_email, xui_last_online, xui_up, xui_down
	FROM mobile_devices`

func (r *TrafficRepository) migrateMobileDevices() error {
	if _, err := r.db.Exec(mobileDevicesSchema); err != nil {
		return fmt.Errorf("migrate mobile_devices: %w", err)
	}
	existing, err := r.tableColumns("mobile_devices")
	if err != nil {
		return err
	}
	for _, c := range mobileDeviceColumns {
		if existing[c.name] {
			continue
		}
		if _, err := r.db.Exec(fmt.Sprintf("ALTER TABLE mobile_devices ADD COLUMN %s %s", c.name, c.def)); err != nil {
			return fmt.Errorf("add mobile_devices.%s: %w", c.name, err)
		}
	}
	// 部分唯一索引:自动发现的记录 token 为空,不参与唯一约束。
	if _, err := r.db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_devices_token ON mobile_devices(token) WHERE token != ''`); err != nil {
		return fmt.Errorf("index mobile_devices.token: %w", err)
	}
	return r.migrateLegacyAutoDevices()
}

// tableColumns 返回表的现有列名集合(小写),用于幂等地补列。
func (r *TrafficRepository) tableColumns(table string) (map[string]bool, error) {
	rows, err := r.db.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return nil, fmt.Errorf("%s table info: %w", table, err)
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var (
			cid        int
			name, typ  string
			notNull    int
			defaultVal sql.NullString
			pk         int
		)
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultVal, &pk); err != nil {
			return nil, fmt.Errorf("scan %s table info: %w", table, err)
		}
		cols[strings.ToLower(name)] = true
	}
	return cols, rows.Err()
}

func scanMobileDevice(s rowScanner) (MobileDevice, error) {
	var d MobileDevice
	var revoked int
	var details string
	err := s.Scan(&d.ID, &d.FID, &d.Owner, &d.Label, &d.Platform, &d.ClientHint, &d.Client, &d.UserAgent, &d.LastIP,
		&d.CreatedAt, &d.LastSeen, &d.PullCount, &revoked, &d.Token, &d.Status, &d.Model, &d.OSVersion, &d.Screen,
		&d.ExpiresAt, &d.EnrolledAt, &details, &d.XuiUUID, &d.XuiEmail, &d.XuiLastOnline, &d.XuiUp, &d.XuiDown)
	d.Revoked = revoked != 0
	d.Verified = !strings.HasPrefix(d.ID, mobileAutoIDPrefix)
	// 扩展信息只用于展示,坏数据不应让整台设备读不出来,解析失败按空处理。
	_ = json.Unmarshal([]byte(details), &d.Details)
	d.LastIPVia = devicedb.ClassifyIP(d.LastIP)
	if d.XuiLastOnline > 0 {
		if d.XuiLastOnline > d.LastVpnPing {
			d.LastVpnPing = d.XuiLastOnline
		}
		if time.Now().Unix()-d.XuiLastOnline <= 120 {
			d.VpnOnline = true
		}
	}
	return d, err
}

// mergeMobileDetails 把本次上报叠加到已有信息上:本次非空的字段覆盖,缺失的保留。
// 借 JSON 的 omitempty 做“非空字段”判断,新增字段无需改这里。
func mergeMobileDetails(old MobileDeviceDetails, next *MobileDeviceDetails) (MobileDeviceDetails, error) {
	if next == nil {
		return old, nil
	}
	merged := map[string]json.RawMessage{}
	for _, v := range []any{old, *next} {
		b, err := json.Marshal(v)
		if err != nil {
			return old, err
		}
		layer := map[string]json.RawMessage{}
		if err := json.Unmarshal(b, &layer); err != nil {
			return old, err
		}
		for k, raw := range layer {
			merged[k] = raw
		}
	}
	b, err := json.Marshal(merged)
	if err != nil {
		return old, err
	}
	var out MobileDeviceDetails
	err = json.Unmarshal(b, &out)
	return out, err
}

func randomToken(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func normalizeMobilePlatform(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "ios":
		return "ios"
	case "android":
		return "android"
	case "harmonyos", "openharmony":
		return "harmonyos"
	default:
		return ""
	}
}

func truncateRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > max {
		return string(r[:max])
	}
	return s
}

// CreateMobileDevice 签发一台新手机的设备 token。
func (r *TrafficRepository) CreateMobileDevice(ctx context.Context, in MobileDeviceCreate) (MobileDevice, error) {
	if r == nil || r.db == nil {
		return MobileDevice{}, errors.New("traffic repository not initialized")
	}
	label := truncateRunes(in.Label, 40)
	platform := normalizeMobilePlatform(in.Platform)
	if in.FID <= 0 || strings.TrimSpace(in.Owner) == "" {
		return MobileDevice{}, ErrMobileDeviceInvalid
	}
	// 手动登记没有手机来上报机型,名称和平台必须由管理员给出;扫码配对两者都可以留空,认领时补全。
	if !in.Pair && (label == "" || platform == "") {
		return MobileDevice{}, ErrMobileDeviceInvalid
	}
	idRaw := make([]byte, 8)
	if _, err := rand.Read(idRaw); err != nil {
		return MobileDevice{}, err
	}
	token, err := randomToken(24)
	if err != nil {
		return MobileDevice{}, err
	}
	now := time.Now().Unix()
	owner := strings.TrimSpace(in.Owner)
	status, expires := MobileStatusActive, int64(0)
	if in.Pair {
		status, expires = MobileStatusPending, now+int64(MobilePairTTL/time.Second)
	}
	hint := truncateRunes(in.ClientHint, 32)
	if hint == "" {
		hint = "auto"
	}
	var device MobileDevice
	err = r.inTx(ctx, "create mobile device", func(tx *sql.Tx) error {
		// 扫码配对复用:订阅页默认就展示一个待扫码的二维码,每次打开/刷新页面都会请求配对,
		// 同一用户同一订阅已有足够有效期的待扫码记录时直接复用,避免堆出一串没人扫的记录。
		// 必须先于上限检查:待扫码记录本身占名额,否则名额刚好用满时连自己的二维码都打不开。
		if in.Pair {
			d, err := reusablePair(ctx, tx, in.FID, owner)
			if err == nil {
				device = d
				return nil
			}
			if !errors.Is(err, ErrMobileDeviceNotFound) {
				return err
			}
		}
		// 创建新配对前顺手清理过期未认领记录（仅在写路径清理，避免 GET 列表触发写锁）
		if _, err := tx.ExecContext(ctx, `DELETE FROM mobile_devices WHERE status = ? AND expires_at > 0 AND expires_at < ?`,
			MobileStatusPending, now); err != nil {
			return fmt.Errorf("prune expired pairs: %w", err)
		}
		if in.MaxDevices > 0 {
			mobile, err := countActiveMobileDevices(ctx, tx, owner)
			if err != nil {
				return fmt.Errorf("count mobile devices: %w", err)
			}
			if used := mobile + in.OtherDevices; used >= in.MaxDevices {
				return &MobileQuotaError{Used: used, Max: in.MaxDevices}
			}
		}
		id := "m-" + hex.EncodeToString(idRaw)
		if _, err := tx.ExecContext(ctx, `INSERT INTO mobile_devices
			(id, fid, owner, label, platform, client_hint, client, created_at, token, status, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
			id, in.FID, owner, label, platform, hint, now, token, status, expires); err != nil {
			return fmt.Errorf("create mobile device: %w", err)
		}
		var err error
		device, err = scanMobileDevice(tx.QueryRowContext(ctx, mobileDeviceSelect+` WHERE id = ?`, id))
		return err
	})
	return device, err
}

// mobilePairReuseMinLeft 复用待扫码记录时要求的最短剩余有效期:快过期的码展示出来
// 没扫完就失效,体验更差,不如直接换新。
const mobilePairReuseMinLeft = 10 * time.Minute

// reusablePair 查找可复用的待扫码记录(同一用户、同一订阅、未吊销、剩余有效期足够)。
func reusablePair(ctx context.Context, tx *sql.Tx, fid int64, owner string) (MobileDevice, error) {
	minExpiry := time.Now().Add(mobilePairReuseMinLeft).Unix()
	d, err := scanMobileDevice(tx.QueryRowContext(ctx, mobileDeviceSelect+`
		WHERE fid = ? AND owner = ? AND status = ? AND revoked = 0 AND expires_at > ?
		ORDER BY created_at DESC LIMIT 1`, fid, owner, MobileStatusPending, minExpiry))
	if errors.Is(err, sql.ErrNoRows) {
		return MobileDevice{}, ErrMobileDeviceNotFound
	}
	return d, err
}

// SoleSubscriptionUser 返回某订阅唯一绑定的非管理员用户名。
// 当订阅未分配给任何普通用户，或同时分配给多个普通用户时返回空串。
func (r *TrafficRepository) SoleSubscriptionUser(ctx context.Context, fid int64) (string, error) {
	if r == nil || r.db == nil || fid <= 0 {
		return "", nil
	}
	rows, err := r.db.QueryContext(ctx, `
		SELECT us.username
		FROM user_subscriptions us
		INNER JOIN users u ON u.username = us.username
		WHERE us.subscription_id = ? AND u.role != ?
		ORDER BY us.created_at ASC
		LIMIT 2`, fid, RoleAdmin)
	if err != nil {
		return "", fmt.Errorf("query sole subscription user: %w", err)
	}
	defer rows.Close()
	var users []string
	for rows.Next() {
		var u string
		if err := rows.Scan(&u); err != nil {
			return "", err
		}
		if u = strings.TrimSpace(u); u != "" {
			users = append(users, u)
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if len(users) == 1 {
		return users[0], nil
	}
	return "", nil
}

// GetMobileDevice 按 id 读取设备。
func (r *TrafficRepository) GetMobileDevice(ctx context.Context, id string) (MobileDevice, error) {
	d, err := scanMobileDevice(r.db.QueryRowContext(ctx, mobileDeviceSelect+` WHERE id = ?`, strings.TrimSpace(id)))
	if errors.Is(err, sql.ErrNoRows) {
		return MobileDevice{}, ErrMobileDeviceNotFound
	}
	return d, err
}

// ListMobileDevices 列出设备,按最近活跃倒序。fid<=0 表示不限订阅,owner 为空表示不限归属
// (管理员视图);普通用户视图必须传自己的用户名。纯只读查询（过滤掉过期未认领配对），
// 避免在 GET 列表接口里执行写操作导致与定时任务/并发写入争抢 SQLite 写锁。
func (r *TrafficRepository) ListMobileDevices(ctx context.Context, fid int64, owner string) ([]MobileDevice, error) {
	if r == nil || r.db == nil {
		return nil, errors.New("traffic repository not initialized")
	}
	now := time.Now().Unix()
	query := mobileDeviceSelect + ` WHERE revoked = 0 AND NOT (status = ? AND expires_at > 0 AND expires_at < ?)`
	args := []any{MobileStatusPending, now}
	if fid > 0 {
		query += ` AND fid = ?`
		args = append(args, fid)
	}
	if owner = strings.TrimSpace(owner); owner != "" {
		query += ` AND owner = ?`
		args = append(args, owner)
	}
	query += ` ORDER BY last_seen DESC, created_at DESC`
	rows, err := r.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list mobile devices: %w", err)
	}
	defer rows.Close()
	out := []MobileDevice{}
	for rows.Next() {
		d, err := scanMobileDevice(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// RenameMobileDevice 修改设备显示名。
func (r *TrafficRepository) RenameMobileDevice(ctx context.Context, id, label string) error {
	label = truncateRunes(label, 40)
	if label == "" {
		return ErrMobileDeviceInvalid
	}
	res, err := r.db.ExecContext(ctx, `UPDATE mobile_devices SET label = ? WHERE id = ? AND revoked = 0`, label, strings.TrimSpace(id))
	if err != nil {
		return fmt.Errorf("rename mobile device: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrMobileDeviceNotFound
	}
	return nil
}

// RevokeMobileDevice 吊销设备。带 token 的设备标记 revoked 并保留记录,使其链接此后返回 403
// (而不是 404 计入暴力探测);自动发现的记录没有凭证可吊销,直接删除。
func (r *TrafficRepository) RevokeMobileDevice(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	stmt := `UPDATE mobile_devices SET revoked = 1 WHERE id = ? AND revoked = 0`
	if strings.HasPrefix(id, mobileAutoIDPrefix) {
		stmt = `DELETE FROM mobile_devices WHERE id = ?`
	}
	res, err := r.db.ExecContext(ctx, stmt, id)
	if err != nil {
		return fmt.Errorf("revoke mobile device: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrMobileDeviceNotFound
	}
	return nil
}

// CancelPendingMobileDevice 作废一个还没被扫的配对码,返回是否真的作废了。
// 判断和修改是同一条语句:手机抢先完成认领时这里不命中,已登记的手机不受影响。
func (r *TrafficRepository) CancelPendingMobileDevice(ctx context.Context, id string) (bool, error) {
	res, err := r.db.ExecContext(ctx, `UPDATE mobile_devices SET revoked = 1 WHERE id = ? AND status = ? AND revoked = 0`,
		strings.TrimSpace(id), MobileStatusPending)
	if err != nil {
		return false, fmt.Errorf("cancel pending mobile device: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// GetMobileDeviceByToken 按设备 token 查找并校验可用性(存在、未吊销、未过期)。
func (r *TrafficRepository) GetMobileDeviceByToken(ctx context.Context, token string) (MobileDevice, error) {
	token = strings.TrimSpace(token)
	if token == "" || len(token) > 64 {
		return MobileDevice{}, ErrMobileDeviceNotFound
	}
	d, err := scanMobileDevice(r.db.QueryRowContext(ctx, mobileDeviceSelect+` WHERE token = ?`, token))
	if errors.Is(err, sql.ErrNoRows) {
		return MobileDevice{}, ErrMobileDeviceNotFound
	}
	if err != nil {
		return MobileDevice{}, err
	}
	switch {
	case d.Revoked:
		return d, ErrMobileDeviceRevoked
	case d.Status == MobileStatusPending && d.ExpiresAt > 0 && time.Now().Unix() > d.ExpiresAt:
		return d, ErrMobileDeviceExpired
	}
	return d, nil
}

// RecordMobileSighting 记录手机的一次出现,必要时完成认领(pending → active)。
//
// 认领规则:
//   - pending 设备第一次被有明确平台的手机访问即认领,平台从此固定;
//   - 已认领设备再从登记页上报时,平台必须一致,否则视为二维码被另一台手机复用,返回 ErrMobileDeviceClaimed;
//   - 客户端拉订阅不做平台校验(部分客户端 UA 不含平台),只刷新活跃信息。
//
// 并发:认领用带条件的 UPDATE,两台手机同时扫同一个码时只有一台能命中 pending 条件。
func (r *TrafficRepository) RecordMobileSighting(ctx context.Context, token string, s MobileDeviceSighting) (MobileDevice, error) {
	d, err := r.GetMobileDeviceByToken(ctx, token)
	if err != nil {
		return d, err
	}
	platform := normalizeMobilePlatform(s.Platform)
	if s.FromPage && d.Platform != "" && platform != "" && d.Platform != platform {
		return d, ErrMobileDeviceClaimed
	}
	now := time.Now().Unix()
	model := truncateRunes(s.Model, 64)
	osVersion := preferBetterOSVersion(d.OSVersion, truncateRunes(s.OSVersion, 32))
	details, err := mergeMobileDetails(d.Details, s.Details)
	if err != nil {
		return d, fmt.Errorf("merge mobile details: %w", err)
	}
	effectivePlatform := firstNonEmpty(d.Platform, platform)
	effectiveScreen := firstNonEmpty(s.Screen, d.Screen)
	if effectivePlatform == "ios" && effectiveScreen != "" && osVersion != "" {
		if cands := devicedb.GuessIPhone(effectiveScreen, osVersion); len(cands) > 0 {
			details.Brand = "Apple"
			details.ProductCandidates = cands
			details.Product = devicedb.IPhoneDisplay(cands)
		}
	}
	detailsJSON, err := json.Marshal(details)
	if err != nil {
		return d, fmt.Errorf("encode mobile details: %w", err)
	}
	// 名称仍是自动生成的(没人手动改过)时,随信息变完整一起升级:
	// 例如客户端先拉取得到 "Android · v2rayng",随后登记页报上机型,应变成 "Android · Xiaomi 14"。
	// 判断“是否自动生成”要用旧信息重算一次默认名,所以新旧两侧都按同一规则取展示机型。
	client := truncateRunes(s.Client, 32)
	label := d.Label
	if label == "" || label == defaultMobileLabel(d.Platform, d.displayModel(), d.OSVersion, d.Client) {
		label = defaultMobileLabel(firstNonEmpty(d.Platform, platform), firstNonEmpty(details.Product, model, d.Model),
			firstNonEmpty(osVersion, d.OSVersion), firstNonEmpty(client, d.Client))
	}
	res, err := r.db.ExecContext(ctx, `UPDATE mobile_devices SET
			status = ?, expires_at = 0,
			enrolled_at = CASE WHEN enrolled_at = 0 THEN ? ELSE enrolled_at END,
			platform = CASE WHEN platform = '' THEN ? ELSE platform END,
			label = ?,
			model = CASE WHEN ? != '' THEN ? ELSE model END,
			os_version = CASE WHEN ? != '' THEN ? ELSE os_version END,
			screen = CASE WHEN ? != '' THEN ? ELSE screen END,
			client = CASE WHEN ? != '' THEN ? ELSE client END,
			details = ?,
			user_agent = ?, last_ip = ?, last_seen = ?,
			pull_count = pull_count + ?
		WHERE id = ? AND revoked = 0 AND (status = ? OR platform = '' OR platform = ? OR ? = 0)`,
		MobileStatusActive, now, platform, label,
		model, model, osVersion, osVersion,
		truncateRunes(s.Screen, 32), truncateRunes(s.Screen, 32),
		client, client,
		string(detailsJSON),
		truncateRunes(s.UserAgent, mobileUAMaxLen), strings.TrimSpace(s.IP), now,
		boolToInt(!s.FromPage),
		d.ID, MobileStatusPending, platform, boolToInt(s.FromPage))
	if err != nil {
		return d, fmt.Errorf("record mobile sighting: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		// 条件没命中:并发下另一台不同平台的手机先完成了认领。
		return d, ErrMobileDeviceClaimed
	}
	return r.GetMobileDevice(ctx, d.ID)
}

// defaultMobileLabel 在没有人工命名时按采集到的信息拼一个可读名称,例如 "Android · Xiaomi 14"。
// model 传展示用机型(有产品名用产品名);它本身已以平台前缀开头时(iPhone 候选
// "iPhone 15 / 15 Pro")直接用,避免出现 "iPhone · iPhone 15"。
func defaultMobileLabel(platform, model, osVersion, client string) string {
	prefix := map[string]string{
		"android":   "Android",
		"ios":       "iPhone",
		"harmonyos": "HarmonyOS",
	}[platform]
	if prefix == "" {
		prefix = "手机"
	}
	if strings.HasPrefix(model, prefix+" ") {
		return model
	}
	for _, detail := range []string{model, osVersionLabel(platform, osVersion), client} {
		if detail != "" {
			if strings.HasPrefix(detail, prefix+" ") {
				return detail
			}
			return prefix + " · " + detail
		}
	}
	return prefix
}

func osVersionLabel(platform, v string) string {
	if v == "" {
		return ""
	}
	switch platform {
	case "ios":
		return "iOS " + v
	case "harmonyos":
		return "HarmonyOS " + v
	default:
		return "Android " + v
	}
}

// TouchAutoMobileDevice 在用户用普通订阅链接拉取时,按 UA 自动登记/刷新一条"未验证"的手机记录。
// 同一用户在同一订阅下同平台同客户端合并为一条(UA 无法区分两台同款手机),已被删除的记录下次拉取会重新出现。
// 按 owner 区分:多人共用一个订阅时,各自的 IP 和 UA 不能记到别人名下。
func (r *TrafficRepository) TouchAutoMobileDevice(ctx context.Context, fid int64, owner, platform, client, defaultLabel, ip, ua string) {
	owner = strings.TrimSpace(owner)
	if r == nil || r.db == nil || fid <= 0 || client == "" || owner == "" {
		return
	}
	if platform != "ios" && platform != "harmonyos" {
		platform = "android"
	}
	ua = truncateRunes(ua, mobileUAMaxLen)
	ip = strings.TrimSpace(ip)
	now := time.Now().Unix()
	// 只是展示用的旁路记录,写失败不影响下发订阅。
	_ = r.inTx(ctx, "touch auto mobile device", func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE mobile_devices SET last_seen=?, last_ip=?, user_agent=?, pull_count=pull_count+1
			WHERE id LIKE 'auto-%' AND fid=? AND owner=? AND platform=? AND client=? COLLATE NOCASE AND revoked=0`,
			now, ip, ua, fid, owner, platform, strings.TrimSpace(client))
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			return nil
		}
		_, err = tx.ExecContext(ctx,
			`INSERT INTO mobile_devices(id, fid, owner, label, platform, client_hint, client, user_agent, last_ip, created_at, last_seen, pull_count, revoked, status)
			 VALUES('`+mobileAutoIDPrefix+`' || lower(hex(randomblob(8))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
			fid, owner, strings.TrimSpace(defaultLabel), platform, client, strings.TrimSpace(client), ua, ip, now, now, MobileStatusActive)
		return err
	})
}

// migrateLegacyAutoDevices 处理旧格式的自动发现记录(id 为 auto-<fid>-<平台>-<客户端>,不含归属人)。
// 多人共用的订阅,这种记录混着不同人的 IP 和 UA,无法拆分,删掉后各人下次拉取会各自重建;
// 只有一个人在用的订阅保留记录(含手动改过的名称),换成新格式 id。换过之后不再命中,可重复执行。
func (r *TrafficRepository) migrateLegacyAutoDevices() error {
	const legacy = `id GLOB 'auto-[0-9]*-*-*'`
	if _, err := r.db.Exec(`DELETE FROM mobile_devices WHERE ` + legacy + ` AND 1 < (
		SELECT COUNT(DISTINCT u.name) FROM (
			SELECT username AS name, subscription_id AS fid FROM user_subscriptions
			UNION SELECT username, fid FROM subscription_visits WHERE username != ''
			UNION SELECT owner, fid FROM mobile_devices
		) u WHERE u.fid = mobile_devices.fid)`); err != nil {
		return fmt.Errorf("drop shared auto mobile devices: %w", err)
	}
	if _, err := r.db.Exec(`UPDATE mobile_devices SET id = '` + mobileAutoIDPrefix + `' || lower(hex(randomblob(8))) WHERE ` + legacy); err != nil {
		return fmt.Errorf("migrate auto mobile devices: %w", err)
	}
	return nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// preferBetterOSVersion avoids downgrading a real native OS version (e.g. "27.2.1")
// back to a frozen browser UA string (e.g. iOS 26+ Safari's frozen "18.7").
func preferBetterOSVersion(existing, incoming string) string {
	existing = strings.TrimSpace(existing)
	incoming = strings.TrimSpace(incoming)
	if incoming == "" {
		return existing
	}
	if existing == "" {
		return incoming
	}
	ea := parseDotVersion(existing)
	ia := parseDotVersion(incoming)
	if len(ea) == 0 || len(ia) == 0 {
		return incoming
	}
	n := len(ea)
	if len(ia) > n {
		n = len(ia)
	}
	for i := 0; i < n; i++ {
		ev, iv := 0, 0
		if i < len(ea) {
			ev = ea[i]
		}
		if i < len(ia) {
			iv = ia[i]
		}
		if iv > ev {
			return incoming
		}
		if iv < ev {
			return existing
		}
	}
	if len(incoming) > len(existing) {
		return incoming
	}
	return existing
}

func parseDotVersion(v string) []int {
	parts := strings.Split(strings.TrimSpace(v), ".")
	out := make([]int, 0, len(parts))
	for _, p := range parts {
		if p == "" {
			return nil
		}
		n, err := strconv.Atoi(p)
		if err != nil {
			return nil
		}
		out = append(out, n)
	}
	return out
}
