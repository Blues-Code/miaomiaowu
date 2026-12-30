package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"strconv"
	"time"
)

// 启动内核前确认它要用的端口真的能用。
//
// 只结束旧内核还不够：macOS 规定，某个用户的程序退出后，只要它在一个端口上还有没断干净的连接，
// 别的用户就不能占用这个端口。旧版 TUN 授权让内核以管理员身份运行，换成新授权后改由普通用户运行，
// 两者身份不同，所以紧接着启动必然报 address already in use，要等几十秒旧连接过期。

const (
	// portLingerLimit 是等旧连接过期的上限。对方一直不关闭时，系统最多保留约一分钟。
	portLingerLimit = 90 * time.Second
	// portOwnerGrace 是发现有程序正在监听时，留给它退出的时间。
	portOwnerGrace = 4 * time.Second
	portPollEvery  = 250 * time.Millisecond

	portWaitNote = "正在等旧内核的连接断开，通常不到 1 分钟，完成后代理会自动启动"
)

// corePort 是内核要监听的一个端口。wildcard 表示同时接受局域网设备的连接。
type corePort struct {
	port     int
	wildcard bool
}

// 用变量只是为了测试时不碰本机真实端口。
var (
	probeCorePort     = bindCorePort
	corePortListening = tcpPortListening
	corePortOwner     = listeningProcessName
)

func (m *CoreManager) corePorts() []corePort {
	m.mu.Lock()
	defer m.mu.Unlock()
	return []corePort{{port: managedCtrlPort}, {port: managedMixedPort, wildcard: m.allowLanOn}}
}

// waitCorePorts 等到内核要用的端口都空出来。调用方必须持有 startMu，且旧内核已经结束。
func (m *CoreManager) waitCorePorts(ctx context.Context, stops int) error {
	defer m.setWaiting("")
	begin := time.Now()
	for _, p := range m.corePorts() {
		if err := m.waitCorePort(ctx, stops, p, begin); err != nil {
			return err
		}
	}
	if waited := time.Since(begin); waited > time.Second {
		log.Printf("core: ports became free after %v", waited.Round(100*time.Millisecond))
	}
	return nil
}

func (m *CoreManager) waitCorePort(ctx context.Context, stops int, p corePort, begin time.Time) error {
	var listeningSince time.Time
	for {
		err := probeCorePort(p)
		if err == nil {
			return nil
		}
		if m.stopCount() != stops {
			return errCoreStopped
		}
		if corePortListening(p.port) {
			// 有程序正在用：先当作没退干净的旧内核再清一次，还在就是别的软件，等下去没有意义。
			m.killOrphanCores()
			if listeningSince.IsZero() {
				listeningSince = time.Now()
			}
			if time.Since(listeningSince) >= portOwnerGrace {
				return portTakenError(p.port)
			}
		} else {
			listeningSince = time.Time{}
			m.setWaiting(portWaitNote)
		}
		if time.Since(begin) >= portLingerLimit {
			return fmt.Errorf("端口 %d 一直没有空出来，请过一分钟再启动代理（%v）", p.port, err)
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("等待端口 %d 空出来时被中断，请重新启动代理", p.port)
		case <-time.After(portPollEvery):
		}
	}
}

func portTakenError(port int) error {
	if name := corePortOwner(port); name != "" {
		return fmt.Errorf("端口 %d 正被「%s」占用，请退出它再启动代理", port, name)
	}
	return fmt.Errorf("端口 %d 正被其他软件占用，请退出其他代理软件再启动", port)
}

func (m *CoreManager) setWaiting(note string) {
	m.mu.Lock()
	m.waiting = note
	m.mu.Unlock()
}

func tcpPortListening(port int) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 500*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}
