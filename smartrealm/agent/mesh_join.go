package main

import (
	"context"
	"errors"
	"fmt"
	"time"

	"tailscale.com/client/tailscale"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

const meshJoinTimeout = 35 * time.Second

// tsnet.Up 会一直等到 Running，无法区分网络超时和已登记、待审批。
// 先监听同一个节点的状态；只有管理员审批不计时，用户仍可随时关闭或换网。
func (m *MeshManager) waitMeshReady(parent context.Context, lc *tailscale.LocalClient, timeout time.Duration) error {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	timer := time.AfterFunc(timeout, func() { cancel(context.DeadlineExceeded) })
	defer timer.Stop()
	watch, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyNoPrivateKeys)
	if err != nil {
		return err
	}
	defer watch.Close()
	for {
		n, err := watch.Next()
		if err != nil {
			if cause := context.Cause(ctx); cause != nil {
				return cause
			}
			return err
		}
		if n.ErrMessage != nil {
			return fmt.Errorf("tsnet: %s", *n.ErrMessage)
		}
		if n.State == nil {
			continue
		}
		pending := *n.State == ipn.NeedsMachineAuth
		m.mu.Lock()
		wasPending := m.awaitingApproval
		m.awaitingApproval = pending
		m.mu.Unlock()
		switch {
		case *n.State == ipn.Running:
			return nil
		case pending:
			timer.Stop()
		case wasPending:
			timer.Reset(timeout)
		}
	}
}

func (m *MeshManager) joinMesh(ctx context.Context, srv *tsnet.Server) (*ipnstate.Status, error) {
	lc, err := srv.LocalClient()
	if err != nil {
		return nil, err
	}
	if err := m.waitMeshReady(ctx, lc, meshJoinTimeout); err != nil {
		return nil, err
	}
	// 仍由 tsnet 校验地址并完成该版本的 Serve 配置清理。
	upCtx, cancel := context.WithTimeout(ctx, meshJoinTimeout)
	defer cancel()
	return srv.Up(upCtx)
}

func (m *MeshManager) canRetryRegistration(ctx context.Context, err error) bool {
	m.mu.Lock()
	pending := m.awaitingApproval
	m.mu.Unlock()
	return !pending && ctx.Err() == nil && !errors.Is(err, context.DeadlineExceeded) &&
		!errors.Is(err, context.Canceled) && isMeshAuthRejection(err.Error())
}
