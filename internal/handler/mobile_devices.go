package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// 手机设备管理接口,同一套处理逻辑按"作用域"挂两个入口:
//
//	管理员  /api/admin/mobile-devices  看全部设备,可操作任意设备;放在 /api/admin/ 下自动进入操作审计
//	普通用户 /api/mobile-devices        只看/只改自己名下的设备,只能给自己有权限的订阅签发
//
// 子路由(两个入口一致):
//
//	GET    <prefix>[?fid=]   列表
//	POST   <prefix>          创建:{fid, mode:"pair"|"manual", label, platform, clientHint}
//	PATCH  <prefix>/<id>     改名:{label}
//	DELETE <prefix>/<id>     吊销(自动发现的记录为删除)
//	POST   <prefix>/<id>/cancel-pending  作废还没被扫的配对码;已被手机认领时什么都不做
const (
	MobileDevicesAdminPrefix = "/api/admin/mobile-devices"
	MobileDevicesUserPrefix  = "/api/mobile-devices"
)

// mobileDeviceScope 描述一个入口的权限边界,差异只在这里,处理函数本身不区分管理员/用户。
type mobileDeviceScope struct {
	prefix string
	// ownerFilter 返回列表时的归属过滤:管理员返回空串(不过滤),普通用户返回自己的用户名。
	ownerFilter func(username string) string
	// canUseFile 判断当前用户能否给该订阅签发手机。
	canUseFile func(h *MobileDevicesHandler, r *http.Request, username string, fid int64) bool
	// canTouch 判断当前用户能否改名/吊销该设备。
	canTouch func(username string, d storage.MobileDevice) bool
}

var (
	adminMobileScope = mobileDeviceScope{
		prefix:      MobileDevicesAdminPrefix,
		ownerFilter: func(string) string { return "" },
		canUseFile: func(*MobileDevicesHandler, *http.Request, string, int64) bool {
			return true
		},
		canTouch: func(string, storage.MobileDevice) bool { return true },
	}
	userMobileScope = mobileDeviceScope{
		prefix:      MobileDevicesUserPrefix,
		ownerFilter: func(username string) string { return username },
		canUseFile: func(h *MobileDevicesHandler, r *http.Request, username string, fid int64) bool {
			ok, err := h.repo.UserHasAccessToSubscribeFile(r.Context(), username, fid)
			return err == nil && ok
		},
		canTouch: func(username string, d storage.MobileDevice) bool { return d.Owner == username },
	}
)

type MobileDevicesHandler struct {
	repo  *storage.TrafficRepository
	scope mobileDeviceScope
}

// NewMobileDevicesAdminHandler 管理员入口(需配合 auth.RequireAdmin)。
func NewMobileDevicesAdminHandler(repo *storage.TrafficRepository) *MobileDevicesHandler {
	return &MobileDevicesHandler{repo: repo, scope: adminMobileScope}
}

// NewMobileDevicesUserHandler 普通用户入口(需配合 auth.RequireToken)。
func NewMobileDevicesUserHandler(repo *storage.TrafficRepository) *MobileDevicesHandler {
	return &MobileDevicesHandler{repo: repo, scope: userMobileScope}
}

// 是否带 id 段 + 方法 → 处理函数,表驱动分派。
type mobileDeviceRoute struct {
	withID bool
	method string
}

func (h *MobileDevicesHandler) routes() map[mobileDeviceRoute]func(http.ResponseWriter, *http.Request, string) {
	return map[mobileDeviceRoute]func(http.ResponseWriter, *http.Request, string){
		{false, http.MethodGet}:   h.list,
		{false, http.MethodPost}:  h.create,
		{true, http.MethodPatch}:  h.rename,
		{true, http.MethodDelete}: h.revoke,
	}
}

func (h *MobileDevicesHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if auth.UsernameFromContext(r.Context()) == "" {
		writeError(w, http.StatusUnauthorized, errors.New("未登录"))
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, h.scope.prefix), "/")
	if pendingID, isCancel := strings.CutSuffix(id, "/cancel-pending"); isCancel && r.Method == http.MethodPost {
		h.cancelPending(w, r, pendingID)
		return
	}
	fn, ok := h.routes()[mobileDeviceRoute{id != "", r.Method}]
	if !ok {
		writeError(w, http.StatusMethodNotAllowed, errors.New("不支持的操作"))
		return
	}
	fn(w, r, id)
}

// writeMobileError 复用公共入口的错误→状态码映射,保证两侧语义一致。
func writeMobileError(w http.ResponseWriter, err error) {
	status := mobileStatusOf(err)
	msg := err.Error()
	if status == http.StatusInternalServerError {
		logger.Error("mobile-devices 内部错误", "error", err)
		msg = "服务器内部错误"
	}
	writeError(w, status, errors.New(msg))
}

func (h *MobileDevicesHandler) list(w http.ResponseWriter, r *http.Request, _ string) {
	fid, _ := strconv.ParseInt(r.URL.Query().Get("fid"), 10, 64)
	owner := h.scope.ownerFilter(auth.UsernameFromContext(r.Context()))
	devices, err := h.repo.ListMobileDevices(r.Context(), fid, owner)
	if err != nil {
		writeMobileError(w, err)
		return
	}
	now := time.Now().Unix()
	for i := range devices {
		lastPing, online := MobilePingStatus(devices[i].ID, now)
		devices[i].LastVpnPing = lastPing
		devices[i].VpnOnline = online
	}
	respondJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

type mobileCreateBody struct {
	FID        int64  `json:"fid"`
	Mode       string `json:"mode"`
	Label      string `json:"label"`
	Platform   string `json:"platform"`
	ClientHint string `json:"clientHint"`
	Owner      string `json:"owner"`
}

func decodeMobileBody(r *http.Request, v any) error {
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(v); err != nil {
		return storage.ErrMobileDeviceInvalid
	}
	return nil
}

func (h *MobileDevicesHandler) create(w http.ResponseWriter, r *http.Request, _ string) {
	var body mobileCreateBody
	if err := decodeMobileBody(r, &body); err != nil {
		writeMobileError(w, err)
		return
	}
	username := auth.UsernameFromContext(r.Context())
	// 订阅必须存在,否则签出的链接永远拉不到内容。
	if _, err := h.repo.GetSubscribeFileByID(r.Context(), body.FID); err != nil {
		writeError(w, http.StatusBadRequest, errors.New("订阅不存在"))
		return
	}
	if !h.scope.canUseFile(h, r, username, body.FID) {
		writeError(w, http.StatusForbidden, errors.New("无权为该订阅添加手机"))
		return
	}
	owner := username
	// 管理员给某个专属用户订阅签发手机时，自动归属到该订阅的唯一绑定用户，
	// 避免普通用户登录监控中心/订阅页看不到管理员代建的手机或分流规则错位。
	if h.scope.prefix == MobileDevicesAdminPrefix {
		if explicit := strings.TrimSpace(body.Owner); explicit != "" {
			owner = explicit
		} else if sole, err := h.repo.SoleSubscriptionUser(r.Context(), body.FID); err == nil && sole != "" {
			owner = sole
		}
	}
	in := storage.MobileDeviceCreate{
		FID:        body.FID,
		Owner:      owner,
		Label:      body.Label,
		Platform:   body.Platform,
		ClientHint: body.ClientHint,
		Pair:       body.Mode != "manual",
	}
	// 按归属人核对手机 + 电脑总数。管理员不受限,与灵域后端登记电脑时的规则一致。
	ownerUser, uerr := h.repo.GetUser(r.Context(), owner)
	ownerIsAdmin := uerr == nil && ownerUser.Role == storage.RoleAdmin
	if policy, perr := h.repo.GetUserSubscriptionPolicy(r.Context(), owner); perr == nil && policy.MaxDevices > 0 && !ownerIsAdmin {
		in.MaxDevices = policy.MaxDevices
		in.OtherDevices = len(desktopDevicesByUser(r.Context(), h.repo)[owner])
	}
	device, err := h.repo.CreateMobileDevice(r.Context(), in)
	if err != nil {
		writeMobileError(w, err)
		return
	}
	respondJSON(w, http.StatusCreated, map[string]any{"device": device})
}

// touchable 取出当前用户有权操作的设备。别人的设备按"不存在"处理,不暴露设备是否存在。
func (h *MobileDevicesHandler) touchable(r *http.Request, id string) error {
	d, err := h.repo.GetMobileDevice(r.Context(), id)
	if err != nil {
		return err
	}
	if !h.scope.canTouch(auth.UsernameFromContext(r.Context()), d) {
		return storage.ErrMobileDeviceNotFound
	}
	return nil
}

func (h *MobileDevicesHandler) rename(w http.ResponseWriter, r *http.Request, id string) {
	var body struct {
		Label string `json:"label"`
	}
	if err := decodeMobileBody(r, &body); err != nil {
		writeMobileError(w, err)
		return
	}
	if err := h.touchable(r, id); err != nil {
		writeMobileError(w, err)
		return
	}
	if err := h.repo.RenameMobileDevice(r.Context(), id, body.Label); err != nil {
		writeMobileError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *MobileDevicesHandler) revoke(w http.ResponseWriter, r *http.Request, id string) {
	if err := h.touchable(r, id); err != nil {
		writeMobileError(w, err)
		return
	}
	if err := h.repo.RevokeMobileDevice(r.Context(), id); err != nil {
		writeMobileError(w, err)
		return
	}
	InvalidateMobilePing(id)
	w.WriteHeader(http.StatusNoContent)
}

// cancelPending 供配对对话框关闭时清理没人扫的二维码。前端看到的设备状态可能已过时,
// 因此是否仍待扫码只由数据库在更新时判断,不能用 DELETE(会吊销刚扫码成功的手机)。
func (h *MobileDevicesHandler) cancelPending(w http.ResponseWriter, r *http.Request, id string) {
	if err := h.touchable(r, id); err != nil {
		writeMobileError(w, err)
		return
	}
	cancelled, err := h.repo.CancelPendingMobileDevice(r.Context(), id)
	if err != nil {
		writeMobileError(w, err)
		return
	}
	respondJSON(w, http.StatusOK, map[string]any{"cancelled": cancelled})
}
