package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

// MobileDevicesAdminPrefix 手机设备管理接口(仅管理员)。放在 /api/admin/ 下,
// 让创建/改名/吊销自动进入操作审计(OperationAuditMiddleware 只审计 /api/admin/ 的写操作)。
//
//	GET    /api/admin/mobile-devices[?fid=]   列表
//	POST   /api/admin/mobile-devices          创建:{fid, mode:"pair"|"manual", label, platform, clientHint}
//	PATCH  /api/admin/mobile-devices/<id>     改名:{label}
//	DELETE /api/admin/mobile-devices/<id>     吊销(自动发现的记录为删除)
const MobileDevicesAdminPrefix = "/api/admin/mobile-devices"

type MobileDevicesAdminHandler struct {
	repo *storage.TrafficRepository
}

func NewMobileDevicesAdminHandler(repo *storage.TrafficRepository) *MobileDevicesAdminHandler {
	return &MobileDevicesAdminHandler{repo: repo}
}

// 是否带 id 段 + 方法 → 处理函数,表驱动分派。
type mobileAdminRoute struct {
	withID bool
	method string
}

func (h *MobileDevicesAdminHandler) routes() map[mobileAdminRoute]func(http.ResponseWriter, *http.Request, string) {
	return map[mobileAdminRoute]func(http.ResponseWriter, *http.Request, string){
		{false, http.MethodGet}:   h.list,
		{false, http.MethodPost}:  h.create,
		{true, http.MethodPatch}:  h.rename,
		{true, http.MethodDelete}: h.revoke,
	}
}

func (h *MobileDevicesAdminHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, MobileDevicesAdminPrefix), "/")
	fn, ok := h.routes()[mobileAdminRoute{id != "", r.Method}]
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
		msg = "服务器内部错误"
	}
	writeError(w, status, errors.New(msg))
}

func (h *MobileDevicesAdminHandler) list(w http.ResponseWriter, r *http.Request, _ string) {
	fid, _ := strconv.ParseInt(r.URL.Query().Get("fid"), 10, 64)
	devices, err := h.repo.ListMobileDevices(r.Context(), fid)
	if err != nil {
		writeMobileError(w, err)
		return
	}
	respondJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

type mobileCreateBody struct {
	FID        int64  `json:"fid"`
	Mode       string `json:"mode"`
	Label      string `json:"label"`
	Platform   string `json:"platform"`
	ClientHint string `json:"clientHint"`
}

func decodeMobileBody(r *http.Request, v any) error {
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(v); err != nil {
		return storage.ErrMobileDeviceInvalid
	}
	return nil
}

func (h *MobileDevicesAdminHandler) create(w http.ResponseWriter, r *http.Request, _ string) {
	var body mobileCreateBody
	if err := decodeMobileBody(r, &body); err != nil {
		writeMobileError(w, err)
		return
	}
	// 订阅必须存在,否则签出的链接永远拉不到内容。
	if _, err := h.repo.GetSubscribeFileByID(r.Context(), body.FID); err != nil {
		writeError(w, http.StatusBadRequest, errors.New("订阅不存在"))
		return
	}
	device, err := h.repo.CreateMobileDevice(r.Context(), storage.MobileDeviceCreate{
		FID:        body.FID,
		Owner:      auth.UsernameFromContext(r.Context()),
		Label:      body.Label,
		Platform:   body.Platform,
		ClientHint: body.ClientHint,
		Pair:       body.Mode != "manual",
	})
	if err != nil {
		writeMobileError(w, err)
		return
	}
	respondJSON(w, http.StatusCreated, map[string]any{"device": device})
}

func (h *MobileDevicesAdminHandler) rename(w http.ResponseWriter, r *http.Request, id string) {
	var body struct {
		Label string `json:"label"`
	}
	if err := decodeMobileBody(r, &body); err != nil {
		writeMobileError(w, err)
		return
	}
	if err := h.repo.RenameMobileDevice(r.Context(), id, body.Label); err != nil {
		writeMobileError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *MobileDevicesAdminHandler) revoke(w http.ResponseWriter, r *http.Request, id string) {
	if err := h.repo.RevokeMobileDevice(r.Context(), id); err != nil {
		writeMobileError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
