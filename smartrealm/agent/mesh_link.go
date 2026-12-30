package main

import (
	"context"
	"fmt"
	"log"
	"slices"
	"strings"
	"sync"
	"time"
)

// 组网的断线处理。已经连上以后，组网组件会自己重连（间隔逐渐拉长，最多 30 秒一次），这里只管两件事：
// 断线期间不把每次重试都写进日志（meshLinkLog），以及启动失败后继续重试（keepAlive）。

func containsAny(s string, marks []string) bool {
	return slices.ContainsFunc(marks, func(mark string) bool { return strings.Contains(s, mark) })
}

// meshDebugMarks 是组网组件调试输出的特征（小写）。这些行正常工作时也一直在打，里面还常带 unexpected、failed
// 之类的字眼，写进日志只会让人以为出了故障。
var meshDebugMarks = []string{
	"[v1]", "[v2]", "[vjson]", "[v json]",
	"monitor: [unexpected]", // 网卡变化时的前后对照
	"getting os base config is not supported",
	"checkcaptiveportalendpoint failed",
	"netinfo: netinfo{",
	// netcheck 是定期测各中继延迟和 UDP 的探测，单个中继没配 IPv6（named node "999" has no v6 address）、
	// 探测超时、强制门户检测这类结果每分钟都会出，跟控制端连没连着无关。以前算成断线，日志里约每分钟一条
	// 「组网短暂中断」，其实组网一直正常。真断线时控制端长连接（PollNetMap、map poll）自己会报错。
	"netcheck:",
	// 组件自己的健康提示。连不上时由 meshLinkLog 统一说明
	"warnable=warming-up", "warnable=not-in-map-poll", "warnable=no-derp", "warnable=derp-", "warnable=network-status",
}

func isMeshDebugLine(lower string) bool { return containsAny(lower, meshDebugMarks) }

// meshLinkErrorMarks 是“连不上控制端或中继”的特征，都会自动重试。
var meshLinkErrorMarks = []string{
	"pollnetmap:", "map update error", "map poll failed", "long-poll timed out", "derphttp",
	"context deadline exceeded", "context canceled", "use of closed network connection", "i/o timeout",
	"connection refused", "connection reset", "no such host", "network is unreachable", "no route to host",
}

// meshAuthMarks 是控制端明确拒绝本机身份的特征，重试没有用，要重新登记。
var meshAuthMarks = []string{
	"needslogin", "loggedout", "node not found", "unauthorized", "invalid key", "expired", "authurl=true",
}

// isMeshAuthRejection 判断一行输出是不是身份被拒。每次正常登记都会打印 nodeKeyExpired=false，不能当成过期，
// 否则登记后刚好断网就会把有效的身份删掉，本机的组网 IP 也会跟着变。
func isMeshAuthRejection(line string) bool {
	return containsAny(strings.ReplaceAll(strings.ToLower(line), "nodekeyexpired=false", ""), meshAuthMarks)
}

// 调试输出里也常带 context canceled、i/o timeout 之类的字眼（例如 netcheck 探测超时），先排除，否则又会被当成断线。
func isMeshLinkError(lower string) bool {
	return !isMeshDebugLine(lower) && containsAny(lower, meshLinkErrorMarks) && !isMeshAuthRejection(lower)
}

// meshLinkUpMarks 出现说明控制端还在正常回应。最后一个约每分钟一次。
var meshLinkUpMarks = []string{"successful lite map update", "netmap received", `"controltime"`}

const (
	meshOutageNotice = time.Minute      // 断这么久才提示，短暂抖动不打扰
	meshOutageMinLog = 10 * time.Second // 比这还短的不记
	meshOutageStale  = 3 * time.Minute  // 这么久没有新的失败，就不算同一次断线
)

// 写进日志的三句话，parseOneAgentLogLine 按它们归类。
const (
	meshLinkDownText  = "组网连接中断，正在自动重连"
	meshLinkUpText    = "组网连接已恢复"
	meshLinkBlipText  = "组网短暂中断，已自动恢复"
	meshStartFailText = "组网没连上，会自动重试"
)

// meshLinkLog 把一次断线里的几十条重试错误合成一两条：断满一分钟提示一次，恢复时再记一条。
type meshLinkLog struct {
	mu       sync.Mutex
	since    time.Time
	last     time.Time
	fails    int
	announce bool   // 这次断线已经提示过
	lastErr  string // 最近一次失败的原始输出，恢复时一并写进日志，排查时才知道断在哪一环
}

// observe 看一行组网输出。text 是要写进日志的话，没有就为空；skip 表示原来那行不必再写。
func (l *meshLinkLog) observe(now time.Time, msg string) (text string, skip bool) {
	low := strings.ToLower(msg)
	l.mu.Lock()
	defer l.mu.Unlock()
	if containsAny(low, meshLinkUpMarks) {
		return l.recovered(now), true
	}
	if isMeshDebugLine(low) {
		return "", true
	}
	if !isMeshLinkError(low) {
		return "", false
	}
	if l.fails == 0 || now.Sub(l.last) > meshOutageStale {
		l.since, l.fails, l.announce = now, 0, false
	}
	l.fails++
	l.last = now
	l.lastErr = clipMeshMsg(msg)
	if l.announce || now.Sub(l.since) < meshOutageNotice {
		return "", true
	}
	l.announce = true
	return fmt.Sprintf("%s（已 %s，最近一次：%s）", meshLinkDownText, spanText(now.Sub(l.since)), l.lastErr), true
}

// recovered 结束这次断线，调用时持有 mu。
func (l *meshLinkLog) recovered(now time.Time) string {
	if l.fails == 0 {
		return ""
	}
	span, fails, announced := now.Sub(l.since), l.fails, l.announce
	l.fails, l.announce = 0, false
	switch {
	case announced:
		return fmt.Sprintf("%s（中断约 %s，失败 %d 次）", meshLinkUpText, spanText(span), fails)
	case span >= meshOutageMinLog && now.Sub(l.last) <= meshOutageStale:
		return fmt.Sprintf("%s（约 %s，失败 %d 次，最近一次：%s）", meshLinkBlipText, spanText(span), fails, l.lastErr)
	}
	return ""
}

// clipMeshMsg 截断过长的组网输出，日志一行放得下。
func clipMeshMsg(msg string) string {
	if r := []rune(msg); len(r) > 160 {
		return string(r[:160]) + "…"
	}
	return msg
}

func spanText(d time.Duration) string {
	if d < time.Minute {
		return fmt.Sprintf("%d 秒", int(d.Seconds()))
	}
	return fmt.Sprintf("%d 分钟", int(d.Minutes()))
}

// meshRetryDelays 是启动失败后每次重试前等多久，用完后一直用最后一个。第一个也是发现没在运行后先等的时间，
// 避免和正在进行的手动开关、切换配置抢着启动。
var meshRetryDelays = []time.Duration{
	5 * time.Second, 15 * time.Second, 30 * time.Second, time.Minute, 2 * time.Minute, 5 * time.Minute,
}

// meshRetry 决定什么时候该再启动一次组网。
type meshRetry struct {
	fails int
	next  time.Time
}

// due 在每次检查时调用，down 表示应该开着却没有运行。
func (r *meshRetry) due(now time.Time, down bool) bool {
	if !down {
		*r = meshRetry{}
		return false
	}
	if r.next.IsZero() {
		r.next = now.Add(meshRetryDelays[0])
		return false
	}
	return !now.Before(r.next)
}

func (r *meshRetry) failed(now time.Time) {
	r.fails++
	r.next = now.Add(meshRetryDelays[min(r.fails, len(meshRetryDelays)-1)])
}

// keepAlive 在组网该开着却没连上时自动重试，例如开机时网络还没就绪。wanted 返回用户是否开着组网。
func (m *MeshManager) keepAlive(ctx context.Context, wanted func() bool) {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	var r meshRetry
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if !r.due(time.Now(), m.idle() && wanted()) {
			continue
		}
		if err := m.Start(ctx); err != nil && m.idle() {
			if r.failed(time.Now()); r.fails == 1 { // 同一轮只写一次，之后安静地重试
				log.Printf("tsnet: %s：%v", meshStartFailText, err)
			}
		}
	}
}

// idle：没在运行、没在连接，也不是主动停的。
func (m *MeshManager) idle() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.running && !m.connecting && !m.stopped
}
