package handler

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// Serialize a toggle with actual writes to the same phone. SQLite revisions
// also reject stale changes from other tabs/processes.
var followLocks [256]sync.Mutex

func lockPhone(id uuid.UUID) func() { mu := &followLocks[id[0]]; mu.Lock(); return mu.Unlock }

func FollowAdmin(repo *storage.TrafficRepository) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		ctx := r.Context()
		switch r.Method {
		case "GET":
			before := int64(math.MaxInt64)
			if s := r.URL.Query().Get("before"); s != "" {
				var err error
				before, err = strconv.ParseInt(s, 10, 64)
				if err != nil || before < 1 {
					w.WriteHeader(400)
					return
				}
			}
			list, err := repo.FollowDevices(ctx)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			events, err := repo.FollowJournal(ctx, before)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"devices": list, "events": events})
		case "POST":
			var input struct {
				ID       string
				Revision int64
				Enabled  *bool
			}
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&input) != nil || input.Enabled == nil {
				w.WriteHeader(400)
				return
			}
			id, err := uuid.Parse(input.ID)
			if err != nil {
				w.WriteHeader(400)
				return
			}
			defer lockPhone(id)()
			d, err := repo.FollowDevice(ctx, id.String())
			if err != nil || input.Revision != d.Revision {
				w.WriteHeader(409)
				return
			}
			e := storage.FollowEvent{Actor: auth.UsernameFromContext(ctx), Before: d, After: d, Target: d.Pin, Reason: "关闭同步，固定上次下发节点"}
			e.After.Enabled = *input.Enabled
			if e.After.Enabled {
				e.Reason = "开启同步，等待手机更新订阅"
			}
			if err = repo.SaveFollow(ctx, e); err != nil {
				w.WriteHeader(500)
				return
			}
			w.WriteHeader(204)
		default:
			w.WriteHeader(405)
		}
	}
}

var bestHTTP = func() *http.Client {
	tr := &http.Transport{}
	if sock := strings.TrimSpace(os.Getenv("SMARTREALM_NETWORK_BEST_SOCK")); sock != "" {
		dialer := &net.Dialer{Timeout: 1000 * time.Millisecond}
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", sock)
		}
	}
	return &http.Client{
		Timeout:   1200 * time.Millisecond,
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}()

func networkBestEndpoint() string {
	if u := strings.TrimSpace(os.Getenv("SMARTREALM_NETWORK_BEST_URL")); u != "" {
		return u
	}
	return "http://127.0.0.1:18974/internal/network-best"
}

func lookupBest(ctx context.Context, d storage.FollowDevice) (storage.NetworkBest, string) {
	var b storage.NetworkBest
	ip, err := netip.ParseAddr(d.IP)
	if err != nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return b, "无法匹配公网入口，保留节点"
	}
	body, _ := json.Marshal(map[string]any{"fid": d.FID, "ip": d.IP})
	req, _ := http.NewRequestWithContext(ctx, "POST", networkBestEndpoint(), bytes.NewReader(body))
	resp, err := bestHTTP.Do(req)
	if err != nil {
		return b, "探针服务不可用，保留节点"
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 2048)).Decode(&b) != nil {
		return storage.NetworkBest{}, "探针响应异常，保留节点"
	}
	age := time.Now().Unix() - b.Stamp
	if b.Probe == "" || b.Source != d.IP || b.MS <= 0 || age < 0 || age > 130 || !validNode(b.Node) {
		return storage.NetworkBest{}, "无同入口有效探测，保留节点"
	}
	if routeMatch(b.Node, d.Pin) {
		return b, "与上次下发一致，不重复更换"
	}
	return b, "跟随同入口最优节点"
}
func validNode(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || strings.HasPrefix(strings.ToLower(trimmed), "smartrealm") {
		return false
	}
	return utf8.RuneCountInString(trimmed) <= 128 && strings.IndexFunc(trimmed, unicode.IsControl) < 0
}

// Device IDs do not grant subscription access. Invoke only after the normal
// token, file permission and format pipeline, for both short and long links.
func (h *SubscriptionHandler) writeSubscription(w http.ResponseWriter, r *http.Request, data []byte, fid int64, user string, phoneSurge bool) bool {
	q := r.URL.Query()
	if !q.Has("sr_device") {
		w.WriteHeader(200)
		n, err := w.Write(data)
		if err == nil && n == len(data) && fid > 0 {
			h.recordVisit(r, fid, user)
		}
		return n == len(data) && err == nil
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Del("Content-Length")
	w.Header().Set("profile-update-interval", "1")
	id, err := uuid.Parse(q.Get("sr_device"))
	if err != nil || id.Version() != 4 || fid <= 0 || user == "" || len(q["sr_device"]) != 1 {
		w.WriteHeader(400)
		return false
	}
	defer lockPhone(id)()
	ctx := r.Context()
	old, err := h.repo.FollowDevice(ctx, id.String())
	d := old
	reason := "同步关闭，固定节点"
	if errors.Is(err, sql.ErrNoRows) {
		label := strings.TrimSpace(q.Get("sr_label"))
		pin := strings.TrimSpace(q.Get("sr_pin"))
		if !validNode(pin) || label == "" || utf8.RuneCountInString(label) > 40 || strings.IndexFunc(label, unicode.IsControl) >= 0 {
			http.Error(w, "需要设备名称和当前线路", 400)
			return false
		}
		d = storage.FollowDevice{ID: id.String(), FID: fid, User: user, Label: label, Pin: pin}
		reason = "首次接入，固定指定节点"
	} else if err != nil {
		w.WriteHeader(503)
		return false
	}
	if d.User != user || d.FID != fid {
		w.WriteHeader(403)
		return false
	}
	d.Seen = time.Now().Unix()
	d.IP = GetClientIP(r)
	d.Client = detectClientTypeFromUA(r.UserAgent())
	if d.Client == "" {
		d.Client = "未知客户端"
	}
	var sample storage.NetworkBest
	target := d.Pin
	if d.Enabled {
		sample, reason = lookupBest(ctx, d)
		if sample.Node != "" {
			target = sample.Node
		}
	}
	render := func(node string) ([]byte, error) {
		out, e := pinConfig(data, node)
		if e != nil {
			return nil, e
		}
		if phoneSurge {
			return surgeChain(out)
		}
		return out, nil
	}
	output, pinErr := render(target)
	if pinErr != nil && target != d.Pin {
		target = d.Pin
		reason = "推荐节点不在订阅内，保留节点"
		output, pinErr = render(target)
	}
	e := storage.FollowEvent{Before: old, After: d, Actor: user, Reason: reason, Target: target, Sample: sample}
	if pinErr != nil {
		e.Reason = "未下发：配置不支持或固定节点不可用"
		if d.Client == "shadowrocket" && bytes.Contains(data, []byte(" → SmartRealm")) {
			e.Reason = "未下发：Shadowrocket 配置未保留完整双跳，保留原配置"
		}
		if old.Revision == 0 {
			if err = h.repo.LogFollowFailure(ctx, e); err != nil {
				w.WriteHeader(503)
				return false
			}
		} else if err = h.repo.SaveFollow(ctx, e); err != nil {
			w.WriteHeader(503)
			return false
		}
		http.Error(w, errNoRoute.Error(), http.StatusConflict)
		return false
	}
	e.Reason = reason + " · 准备下发"
	if err = h.repo.SaveFollow(ctx, e); err != nil {
		http.Error(w, "无法保存调度快照，请检查设备数量或刷新重试", http.StatusServiceUnavailable)
		return false
	}
	d.Revision++
	e.Before = d
	e.After = d
	w.WriteHeader(200)
	n, writeErr := w.Write(output)
	delivered := writeErr == nil && n == len(output)
	if delivered {
		e.After.Pin = target
		e.Reason = reason + " · 已下发，终端未确认"
	} else {
		e.Reason = "下发失败，保留原节点"
	}
	audit, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err = h.repo.SaveFollow(audit, e); err != nil {
		logger.Info("调度结果快照保存失败", "fid", fid, "error", err)
	}
	if delivered {
		h.recordVisit(r, fid, user)
	}
	return delivered
}
