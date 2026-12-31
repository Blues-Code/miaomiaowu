package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

// 只在总览可见时取样。每个面板只保留上次的连接计数，不写入域名监控、磁盘或账号同步。
type laneSampler struct {
	source   laneSource
	at       time.Time
	previous map[string]connSeenState
}

type laneSource struct {
	base, profile    string
	builtin, managed bool
	started          time.Time
}

type laneConnection struct {
	mihomoConnItem
	Start string `json:"start"`
}

type laneRate struct {
	Up   int64 `json:"up"`
	Down int64 `json:"down"`
}

type laneContributor struct {
	Name string `json:"name"`
	laneRate
}

type laneTraffic struct {
	laneRate
	Connections int               `json:"connections"`
	Sources     []laneContributor `json:"sources,omitempty"`
}

type laneSnapshot struct {
	Profile     string                  `json:"profile"`
	Builtin     bool                    `json:"builtin"`
	ShowSources bool                    `json:"showSources"`
	Lanes       map[string]*laneTraffic `json:"lanes"`
}

func (m *CoreManager) laneSource() (laneSource, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	base, secret, builtin := m.activeMonitorEndpointLocked()
	profile := m.cfg.EffectiveProfileID()
	managed := builtin && !m.cfg.LocalOnly && profile == smartRealmProfileID
	return laneSource{base, profile, builtin, managed, m.lastStartAt}, secret
}

// 复用安全页的排除规则，外部订阅不认识灵域的组名，用实际出站区分代理和直连。
func connectionLane(c mihomoConnItem, managed bool) string {
	if len(c.Chains) == 0 || c.ID == "" {
		return ""
	}
	track, include := classifyMihomoConnection(c)
	if !include || track == "reject" {
		return ""
	}
	if !managed {
		if strings.EqualFold(c.Chains[0], "DIRECT") {
			return "direct"
		}
		return "guard" // 两线视图中 guard 是代理出口
	}
	if track == "guard_ssfp" {
		return "guard"
	}
	return track
}

func laneSourceName(c mihomoConnItem, managed bool) string {
	name := strings.TrimSpace(c.Metadata.Process)
	if name == "" {
		name = strings.TrimSpace(c.Metadata.ProcessPath)
	}
	if i := strings.LastIndexAny(name, "/\\"); i >= 0 {
		name = name[i+1:]
	}
	if name == "" && managed {
		name = strings.ToLower(strings.TrimSpace(c.Metadata.Host))
	}
	if name == "" {
		return "未识别应用"
	}
	return name
}

func (r laneRate) perSecond(seconds float64) laneRate {
	return laneRate{int64(math.Round(float64(r.Up) / seconds)), int64(math.Round(float64(r.Down) / seconds))}
}

func (s *laneSampler) sample(src laneSource, now time.Time, conns []laneConnection, showSources bool) *laneSnapshot {
	elapsed := now.Sub(s.at)
	ready := src == s.source && elapsed >= 250*time.Millisecond && elapsed < 3*time.Second
	next := make(map[string]connSeenState, len(conns))
	lanes := map[string]*laneTraffic{"guard": {}, "direct": {}}
	if src.managed {
		lanes["fast"] = &laneTraffic{}
	}
	sources := make(map[string]map[string]laneRate)
	for _, c := range conns {
		id := connectionLane(c.mihomoConnItem, src.managed)
		lane := lanes[id]
		if _, duplicate := next[c.ID]; lane == nil || duplicate {
			continue
		}
		next[c.ID] = connSeenState{upload: c.Upload, download: c.Download}
		lane.Connections++
		if !ready {
			continue
		}
		prev, seen := s.previous[c.ID]
		if !seen {
			// 只给本采样窗口中新建的连接计入首批字节，避免把旧连接的累计值当成瞬时速度。
			start, err := time.Parse(time.RFC3339Nano, c.Start)
			if err != nil || start.Before(s.at) || start.After(now) {
				continue
			}
		}
		up, down := max(c.Upload-prev.upload, 0), max(c.Download-prev.download, 0)
		lane.Up += up
		lane.Down += down
		if !showSources || up+down == 0 {
			continue
		}
		if sources[id] == nil {
			sources[id] = make(map[string]laneRate)
		}
		name := laneSourceName(c.mihomoConnItem, src.managed)
		r := sources[id][name]
		sources[id][name] = laneRate{r.Up + up, r.Down + down}
	}
	s.at, s.source, s.previous = now, src, next
	if !ready {
		return nil
	}
	for id, lane := range lanes {
		lane.laneRate = lane.laneRate.perSecond(elapsed.Seconds())
		for name, rate := range sources[id] {
			lane.Sources = append(lane.Sources, laneContributor{name, rate.perSecond(elapsed.Seconds())})
		}
		sort.Slice(lane.Sources, func(i, j int) bool {
			a, b := lane.Sources[i], lane.Sources[j]
			if a.Up+a.Down == b.Up+b.Down {
				return a.Name < b.Name
			}
			return a.Up+a.Down > b.Up+b.Down
		})
		lane.Sources = lane.Sources[:min(3, len(lane.Sources))]
	}
	return &laneSnapshot{src.profile, src.builtin, showSources, lanes}
}

func (m *CoreManager) sampleLanes(ctx context.Context, sampler *laneSampler) *laneSnapshot {
	src, secret := m.laneSource()
	if src.base != "" {
		raw, code, err := clashRequest(ctx, src.base, secret, http.MethodGet, "/connections", nil, 1500*time.Millisecond)
		var data struct {
			Connections   []laneConnection `json:"connections"`
			UploadTotal   *int64           `json:"uploadTotal"`
			DownloadTotal *int64           `json:"downloadTotal"`
		}
		if err == nil && code == http.StatusOK && json.Unmarshal(raw, &data) == nil {
			// 部分控制器没有活跃连接时返回 connections: null 和总流量计数。
			valid := data.Connections != nil || (data.UploadTotal != nil && data.DownloadTotal != nil)
			if current, _ := m.laneSource(); valid && current == src {
				return sampler.sample(src, time.Now(), data.Connections, m.monitor != nil && m.monitor.IsEnabled())
			}
		}
	}
	*sampler = laneSampler{}
	return nil
}

// 一个可见窗口一条本机事件流。关闭页面时取消正在进行的控制器请求，不启动常驻任务。
func serveLaneTraffic(w http.ResponseWriter, r *http.Request, read func(context.Context, *laneSampler) *laneSnapshot) {
	flusher, ok := w.(http.Flusher)
	if !ok || read == nil {
		http.Error(w, "线路采样不可用", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var sampler laneSampler
	for {
		frame, err := json.Marshal(read(r.Context(), &sampler))
		if err != nil {
			return
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", frame); err != nil {
			return
		}
		flusher.Flush()
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
		}
	}
}
