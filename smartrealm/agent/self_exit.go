package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"strings"
	"time"
)

// 自建服务器订阅的固定出口 IP。
//
// 官方构建在编译期写入出口 IP，登记到自建服务器后会被清空（那是官方的家宽），需要另外的基准才能判断“出口变了”：
//   - 服务端下发（.env 的 SR_EXIT_IP）：优先。家宽换 IP 时管理员改一处，所有电脑跟着变，本机不能改。
//   - 本机记录：服务端没填时，第一次探测成功就记下；之后用户可以手填，或把当前出口设为新的固定出口。
//
// 有了基准之后的检测、断开和恢复与官方订阅完全相同，见 triggerExitGuardProbe。

// selfHostedExit 返回自建订阅的固定出口 IP，还没有时为空。调用方持有 CoreManager.mu。
func (c *AgentConfig) selfHostedExit() string {
	if c.ServerExitIP != "" {
		return c.ServerExitIP
	}
	return c.SelfExitIP
}

// learnsExit 报告当前订阅能不能靠第一次探测记下出口。只有自建订阅可以：
// 官方订阅没有基准时说明构建有问题，自动记录会把错误的出口当成正确的。调用方持有 CoreManager.mu。
func (c *AgentConfig) learnsExit() bool {
	return c.SelfHosted && !c.IsCustomProfileActive()
}

// parseExitIPv4 规整出口 IP，只接受公网能出现的 IPv4 写法。
func parseExitIPv4(s string) (string, error) {
	ip := net.ParseIP(strings.TrimSpace(s)).To4()
	if ip == nil || ip.IsUnspecified() || ip.IsLoopback() || ip.IsPrivate() || ip.IsMulticast() {
		return "", errors.New("固定出口 IP 必须是公网 IPv4 地址")
	}
	return ip.String(), nil
}

// adoptSelfExitIP 第一次探测成功时把观测到的出口记为基准。失败不熔断（没有可比较的），下一轮继续。
func (m *CoreManager) adoptSelfExitIP(ctx context.Context) (string, bool) {
	ip, err := m.probeSelfExit(ctx)
	if err != nil {
		return "", false
	}
	if !m.storeSelfExit(ip, func(c *AgentConfig) bool { return c.selfHostedExit() == "" }) {
		return "", false // 探测期间换了订阅，或服务端刚下发了基准
	}
	m.recordSecurityEvent("guard", "ok", "已记下固定出口", fmt.Sprintf("经自建服务器的订阅测得出口 %s，之后出口变化会立即断开", ip))
	return ip, false
}

func (m *CoreManager) probeSelfExit(ctx context.Context) (string, error) {
	pCtx, cancel := context.WithTimeout(ctx, exitProbeTimeout)
	defer cancel()
	ip, err := m.probeManagedExitIP(pCtx)
	if err != nil {
		return "", err
	}
	return parseExitIPv4(ip)
}

// storeSelfExit 在条件仍成立时保存基准，返回是否保存。探测要几秒，期间状态可能已经变了，所以要在锁内再判断一次。
func (m *CoreManager) storeSelfExit(ip string, still func(*AgentConfig) bool) bool {
	m.mu.Lock()
	if !m.cfg.learnsExit() || !still(m.cfg) {
		m.mu.Unlock()
		return false
	}
	m.cfg.SelfExitIP = ip
	snap := *m.cfg
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, &snap); err != nil {
		log.Printf("self-exit: 保存固定出口失败: %v", err)
	}
	return true
}

// SetSelfExitIP 由用户改基准。ip 为空表示把当前出口设为新的固定出口：先测到再替换，
// 测不到就保留原来的基准和断开状态，不会出现一段没有保护的时间。
func (m *CoreManager) SetSelfExitIP(ctx context.Context, ip string) error {
	m.mu.Lock()
	learns, fromServer := m.cfg.learnsExit(), m.cfg.ServerExitIP != ""
	m.mu.Unlock()
	switch {
	case !learns:
		return errors.New("只有使用自建服务器的订阅时才能在这里设置固定出口")
	case fromServer:
		return errors.New("固定出口由自建服务器统一设置，请修改服务器 .env 里的 SR_EXIT_IP")
	}
	var err error
	if strings.TrimSpace(ip) != "" {
		ip, err = parseExitIPv4(ip)
	} else if !m.IsRunning() {
		return errors.New("请先开启代理，再检测当前出口")
	} else if ip, err = m.probeSelfExit(ctx); err != nil {
		err = fmt.Errorf("没有测到当前出口，原来的设置保持不变：%w", err)
	}
	if err != nil {
		return err
	}
	if !m.storeSelfExit(ip, func(c *AgentConfig) bool { return c.ServerExitIP == "" }) {
		return errors.New("订阅刚刚发生变化，请重试")
	}
	m.recordSecurityEvent("guard", "ok", "已修改固定出口", fmt.Sprintf("固定出口改为 %s，出口与它不一致时会立即断开", ip))
	go m.TriggerExitGuardProbe(context.WithoutCancel(ctx)) // 对得上就解除断开，对不上马上断开，不等下一轮
	return nil
}

// SetServerExitIP 接收自建服务器下发的固定出口。空串表示服务端没有设置，退回本机记录的值。
// 格式不对时保留原来的，不能因为服务端填错就失去保护。
func (m *CoreManager) SetServerExitIP(ctx context.Context, raw string) {
	ip := strings.TrimSpace(raw)
	if ip != "" {
		var err error
		if ip, err = parseExitIPv4(ip); err != nil {
			log.Printf("self-exit: 忽略服务端下发的固定出口 %q: %v", raw, err)
			return
		}
	}
	m.mu.Lock()
	if !m.cfg.SelfHosted || m.cfg.ServerExitIP == ip {
		m.mu.Unlock()
		return
	}
	m.cfg.ServerExitIP = ip
	snap := *m.cfg
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, &snap); err != nil {
		log.Printf("self-exit: 保存服务端固定出口失败: %v", err)
	}
	detail := "服务器不再指定固定出口，改用本机记录的"
	if ip != "" {
		detail = fmt.Sprintf("自建服务器指定的固定出口是 %s，出口与它不一致时会立即断开", ip)
	}
	m.recordSecurityEvent("guard", "ok", "固定出口已由服务器更新", detail)
	go m.TriggerExitGuardProbe(context.WithoutCancel(ctx))
}

const setSelfExitTimeout = exitProbeTimeout + 5*time.Second
