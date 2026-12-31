package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// 首次使用：用后台账号密码登录，把本机接入灵域。
//
// 流程：登录 →（账号开了两步验证时）填验证码 →（有多个订阅时）选订阅 → 自动领一次性激活码并激活 → 退出这次网页登录。
//
// 安全约定：
//   - 密码只随登录请求发给主站，不保存、不写日志；
//   - 登录令牌只留在内存里，激活完成、放弃或超时后都会到后台注销；
//   - 只允许 https，并且不跟随跳转，避免密码被带到别的地址。

// 界面要停在哪一步，由后端决定，界面照着显示即可。
const (
	loginStepAccount = "login" // 填账号密码
	loginStepCode    = "code"  // 填两步验证码
	loginStepPick    = "pick"  // 选订阅
	loginStepDone    = "done"  // 已激活
)

// loginSessionHold 是等用户选订阅时，登录令牌在内存里最多保留的时间。
const loginSessionHold = 5 * time.Minute

// errLoginExpired 表示中途停太久或后台已让登录失效，只能从头登录。
var errLoginExpired = errors.New("登录已过期，请重新登录")

// loginEnrollRequest 是界面每一步提交的内容，Step 表示提交的是哪一步。
type loginEnrollRequest struct {
	Flow     string `json:"flow"` // 仅用于区分本机主窗口与小窗的登录流程，不发往服务器
	Step     string `json:"step"`
	Username string `json:"username"`
	Password string `json:"password"`
	Code     string `json:"code"`
	FID      string `json:"fid"`
	Label    string `json:"label"`
	Server   string `json:"server"` // 自建服务器地址，留空用官方；只在填账号密码那一步有效
}

type loginSubscription struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// loginEnrollResult 里的 Step 是界面接下来该显示的一步，出错时同样有效。
type loginEnrollResult struct {
	Step          string              `json:"step"`
	Subscriptions []loginSubscription `json:"subscriptions,omitempty"`
}

// 账号登录预先生成密钥，让服务端在验证本人时记录公钥。手动激活传 nil，在登记时生成。
type enrollFunc func(token, label, server string, key ed25519.PrivateKey) error

// loginEnroller 保存一次登录激活的中间状态。同一时间只处理一次提交。
type loginEnroller struct {
	mu     sync.Mutex
	site   string // 官方主站；账号登录只有主站提供，国内入口没有
	own    string // 这次登录用的自建服务器，空表示官方
	client *http.Client
	// activate 用一次性激活码完成激活，与手动输入激活码走同一套代码。
	activate enrollFunc
	key      ed25519.PrivateKey

	flow      string
	twoFactor string // 等待两步验证码时的临时凭据
	session   string // 登录令牌
	subs      []loginSubscription
	expire    *time.Timer
}

func newLoginClient() *http.Client {
	client := directCoreHTTPClient(15 * time.Second)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return client
}

func newLoginEnroller(server string, activate enrollFunc) *loginEnroller {
	return &loginEnroller{
		site:     strings.TrimRight(strings.TrimSpace(server), "/"),
		client:   newLoginClient(),
		activate: activate,
	}
}

// server 是当前这次登录的服务器。
func (l *loginEnroller) server() string {
	if l.own != "" {
		return l.own
	}
	return l.site
}

// submit 处理界面提交的一步。
func (l *loginEnroller) submit(ctx context.Context, req loginEnrollRequest) (loginEnrollResult, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	steps := map[string]func(context.Context, loginEnrollRequest) (loginEnrollResult, error){
		loginStepAccount: l.login,
		loginStepCode:    l.verifyCode,
		loginStepPick:    l.pick,
		"cancel":         l.cancel,
	}
	handle, ok := steps[req.Step]
	if !ok {
		return loginEnrollResult{Step: loginStepAccount}, errors.New("无法识别的操作，请重新登录")
	}
	if req.Step != loginStepAccount && req.Flow != l.flow {
		return loginEnrollResult{Step: loginStepAccount}, errors.New("登录窗口已切换，请重新登录")
	}
	return handle(ctx, req)
}

// login 校验账号密码。
func (l *loginEnroller) login(ctx context.Context, req loginEnrollRequest) (loginEnrollResult, error) {
	l.reset()
	l.flow = req.Flow
	stay := loginEnrollResult{Step: loginStepAccount}
	username := strings.TrimSpace(req.Username)
	if username == "" || req.Password == "" {
		return stay, errors.New("请输入账号和密码")
	}
	l.own = ""
	if strings.TrimSpace(req.Server) != "" {
		own, err := normalizeOwnServer(req.Server)
		if err != nil {
			return stay, err
		}
		l.own = own
	}
	if !secureLoginServer(l.server()) {
		return stay, errors.New("这个版本没有配置可用的登录地址，请改用激活码")
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return stay, err
	}
	l.key = key
	resp, err := l.call(ctx, http.MethodPost, "/api/login", map[string]any{"username": username, "password": req.Password})
	if err != nil {
		return stay, err
	}
	if resp.status != http.StatusOK {
		return stay, loginError(resp)
	}
	var out struct {
		Requires2FA    bool   `json:"requires_2fa"`
		TwoFactorToken string `json:"two_factor_token"`
	}
	_ = json.Unmarshal(resp.body, &out)
	if out.Requires2FA {
		l.twoFactor = out.TwoFactorToken
		return loginEnrollResult{Step: loginStepCode}, nil
	}
	return l.signedIn(ctx, resp, req.Label)
}

// verifyCode 校验两步验证码。验证码填错可以重填，其余情况都要从头登录。
func (l *loginEnroller) verifyCode(ctx context.Context, req loginEnrollRequest) (loginEnrollResult, error) {
	stay := loginEnrollResult{Step: loginStepCode}
	if l.twoFactor == "" {
		return loginEnrollResult{Step: loginStepAccount}, errLoginExpired
	}
	code := strings.Join(strings.Fields(req.Code), "")
	if code == "" {
		return stay, errors.New("请输入两步验证码")
	}
	resp, err := l.call(ctx, http.MethodPost, "/api/login/2fa", map[string]any{"two_factor_token": l.twoFactor, "code": code})
	if err != nil {
		return stay, err
	}
	if resp.status == http.StatusOK {
		l.twoFactor = ""
		return l.signedIn(ctx, resp, req.Label)
	}
	if resp.errorText() == "invalid 2FA code" {
		return stay, errors.New("验证码不对，请重新输入")
	}
	l.reset()
	if resp.status == http.StatusTooManyRequests {
		return loginEnrollResult{Step: loginStepAccount}, errors.New("验证码试错次数过多，请稍后重新登录")
	}
	return loginEnrollResult{Step: loginStepAccount}, errLoginExpired
}

// signedIn 登录成功后取订阅：只有一个就直接激活，多个让用户选。
func (l *loginEnroller) signedIn(ctx context.Context, resp loginResponse, label string) (loginEnrollResult, error) {
	restart := loginEnrollResult{Step: loginStepAccount}
	if l.session = resp.sessionToken(); l.session == "" {
		return restart, errors.New("后台没有返回登录凭据，请稍后再试")
	}
	subs, err := l.loadSubscriptions(ctx)
	if err != nil {
		l.reset()
		return restart, err
	}
	l.subs = subs
	if len(subs) == 1 {
		return l.activateWith(ctx, subs[0].ID, label)
	}
	// 用户可能选到一半就关窗口，到时自动注销，不让登录一直挂着。
	session := l.session
	l.expire = time.AfterFunc(loginSessionHold, func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.session == session {
			l.reset()
		}
	})
	return loginEnrollResult{Step: loginStepPick, Subscriptions: subs}, nil
}

// pick 用选中的订阅激活。
func (l *loginEnroller) pick(ctx context.Context, req loginEnrollRequest) (loginEnrollResult, error) {
	if l.session == "" {
		return loginEnrollResult{Step: loginStepAccount}, errLoginExpired
	}
	for _, s := range l.subs {
		if s.ID == req.FID {
			return l.activateWith(ctx, s.ID, req.Label)
		}
	}
	return loginEnrollResult{Step: loginStepPick, Subscriptions: l.subs}, errors.New("请选择一个订阅")
}

func (l *loginEnroller) cancel(context.Context, loginEnrollRequest) (loginEnrollResult, error) {
	l.reset()
	return loginEnrollResult{Step: loginStepAccount}, nil
}

// activateWith 领取一次性激活码并完成激活。
func (l *loginEnroller) activateWith(ctx context.Context, fid, label string) (loginEnrollResult, error) {
	restart := loginEnrollResult{Step: loginStepAccount}
	token, err := l.pairToken(ctx, fid, label)
	// 有多个订阅时，某个订阅设备数已满还可以换一个，所以保留登录。
	if err != nil && len(l.subs) > 1 {
		return loginEnrollResult{Step: loginStepPick, Subscriptions: l.subs}, err
	}
	key := l.key
	loggedOut := l.reset()
	if err != nil {
		return restart, err
	}
	// 激活成功后客户端会马上重启，所以先等注销发出去；后台太慢就不等了，令牌一天后也会失效。
	select {
	case <-loggedOut:
	case <-time.After(3 * time.Second):
	}
	if err := l.activate(token, label, l.own, key); err != nil {
		return restart, err
	}
	return loginEnrollResult{Step: loginStepDone}, nil
}

// loadSubscriptions 读取账号名下的订阅，并提前说明账号还不能接入设备的原因。
func (l *loginEnroller) loadSubscriptions(ctx context.Context) ([]loginSubscription, error) {
	var profile struct {
		Require2FASetup bool `json:"require_2fa_setup"`
	}
	if err := l.get(ctx, "/api/user/profile", &profile); err != nil {
		return nil, err
	}
	if profile.Require2FASetup {
		return nil, errors.New("这个账号需要先设置两步验证。请在网页后台设置好，再回来登录")
	}
	var list struct {
		Subscriptions []struct {
			ID   json.Number `json:"id"`
			Name string      `json:"name"`
		} `json:"subscriptions"`
	}
	if err := l.get(ctx, "/api/subscriptions", &list); err != nil {
		return nil, err
	}
	subs := make([]loginSubscription, 0, len(list.Subscriptions))
	for _, s := range list.Subscriptions {
		name := strings.TrimSpace(s.Name)
		if name == "" {
			name = "订阅 " + s.ID.String()
		}
		subs = append(subs, loginSubscription{ID: s.ID.String(), Name: name})
	}
	if len(subs) == 0 {
		return nil, errors.New("这个账号还没有分配订阅，请联系管理员")
	}
	return subs, nil
}

// pairToken 以登录人的身份领取一次性激活码，设备会归到这个账号名下。
func (l *loginEnroller) pairToken(ctx context.Context, fid, label string) (string, error) {
	resp, err := l.call(ctx, http.MethodPost, "/api/smartrealm/overview", map[string]any{
		"action": "device_pair", "fid": fid, "label": strings.TrimSpace(label),
	})
	if err != nil {
		return "", err
	}
	var out struct {
		OK     bool   `json:"ok"`
		Detail string `json:"detail"`
		Data   struct {
			Token string `json:"token"`
		} `json:"data"`
	}
	_ = json.Unmarshal(resp.body, &out)
	if resp.status == http.StatusOK && out.OK && out.Data.Token != "" {
		return out.Data.Token, nil
	}
	if detail := strings.TrimSpace(out.Detail); detail != "" {
		return "", errors.New(detail)
	}
	return "", fmt.Errorf("后台没有同意接入这台电脑（%d），请稍后再试", resp.status)
}

// reset 清掉中间状态，并到后台注销这次登录。返回的通道在注销结束后关闭，不关心结果的可以不等。
func (l *loginEnroller) reset() <-chan struct{} {
	done := make(chan struct{})
	if l.expire != nil {
		l.expire.Stop()
	}
	session, server := l.session, l.server() // 注销在后台进行，这期间用户可能已换了服务器重新登录
	l.flow = ""
	l.key = nil
	l.twoFactor, l.session, l.subs, l.expire = "", "", nil, nil
	if session == "" {
		close(done)
		return done
	}
	go func() {
		defer close(done)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = requestLoginServer(ctx, l.client, http.MethodPost, server+"/api/logout", session, nil, nil)
	}()
	return done
}

func (l *loginEnroller) get(ctx context.Context, path string, out any) error {
	resp, err := l.call(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if resp.status != http.StatusOK {
		return loginError(resp)
	}
	if err := json.Unmarshal(resp.body, out); err != nil {
		return errors.New("后台返回的内容无法识别，请稍后再试")
	}
	return nil
}

func (l *loginEnroller) call(ctx context.Context, method, path string, payload any) (loginResponse, error) {
	var public ed25519.PublicKey
	if (path == "/api/login" || path == "/api/login/2fa") && len(l.key) == ed25519.PrivateKeySize {
		public = l.key.Public().(ed25519.PublicKey)
	}
	return requestLoginServer(ctx, l.client, method, l.server()+path, l.session, public, payload)
}

// loginResponse 是读完并关闭后的响应。
type loginResponse struct {
	status  int
	body    []byte
	cookies []*http.Cookie
}

func requestLoginServer(ctx context.Context, client *http.Client, method, target, session string, public ed25519.PublicKey, payload any) (loginResponse, error) {
	var body io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return loginResponse{}, err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, body)
	if err != nil {
		return loginResponse{}, errors.New("登录地址不正确，请改用激活码")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "CloudRealm/"+agentVersion)
	if public != nil {
		req.Header.Set("X-SR-Login-Public", base64.StdEncoding.EncodeToString(public))
	}
	if session != "" {
		req.Header.Set("MM-Authorization", session)
	}
	resp, err := client.Do(req)
	if err != nil {
		return loginResponse{}, errors.New("连不上服务器，请检查地址和网络后重试")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return loginResponse{}, errors.New("连接中断，请重试")
	}
	return loginResponse{status: resp.StatusCode, body: raw, cookies: resp.Cookies()}, nil
}

// sessionToken 取登录令牌：后台只通过 Cookie 返回，响应内容里没有。
func (r loginResponse) sessionToken() string {
	for _, c := range r.cookies {
		if (c.Name == "__Host-mmw_session" || c.Name == "mmw_session") && c.Value != "" {
			return c.Value
		}
	}
	return ""
}

func (r loginResponse) errorText() string {
	var out struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(r.body, &out)
	return strings.TrimSpace(out.Error)
}

// loginErrorTexts 把后台的英文报错换成用户能照着处理的说明。
var loginErrorTexts = map[string]string{
	"invalid credentials":         "账号或密码不对",
	"captcha verification failed": "后台开启了人机验证，客户端里无法完成。请在网页登录后领取激活码",
}

var loginStatusTexts = map[int]string{
	http.StatusTooManyRequests: "登录尝试过多，请稍后再试",
	http.StatusUnauthorized:    "登录已失效，请重新登录",
}

func loginError(r loginResponse) error {
	if text := loginErrorTexts[r.errorText()]; text != "" {
		return errors.New(text)
	}
	if text := loginStatusTexts[r.status]; text != "" {
		return errors.New(text)
	}
	return fmt.Errorf("后台暂时无法登录（%d），请稍后再试", r.status)
}

// secureLoginServer 只放行 https；本机地址除外，供测试使用。
func secureLoginServer(server string) bool {
	u, err := url.Parse(server)
	if err != nil || u.Host == "" {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Scheme == "https" || (u.Scheme == "http" && ip != nil && ip.IsLoopback())
}
