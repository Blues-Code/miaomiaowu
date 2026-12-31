package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tailscale.com/client/tailscale"
	"tailscale.com/ipn"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

func TestMeshIdentityBoundary(t *testing.T) {
	const cloud = "https://controlplane.tailscale.com"
	for _, tc := range []struct {
		name, url, key          string
		reset, changed, invalid bool
	}{
		{"reconnect", cloud + "/", "", false, false, false},
		{"same key", cloud, "old", false, false, false},
		{"new tailnet", cloud, "new", false, true, false},
		{"reregister", cloud, "old", true, true, false},
		{"headscale", "https://mesh.example", "new", false, true, false},
		{"clear to account", "", "", false, true, false},
		{"missing key", "https://mesh.example", "", false, false, true},
		{"reset without key", cloud, "", true, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := useTempDataDir(t)
			cfg := &AgentConfig{LocalOnly: true, DeviceID: "mine", PrivateKey: "local", CustomMeshControlURL: cloud, CustomMeshAuthKey: "old", MeshSharedPorts: []meshSharedPort{{Port: 3000}}, MeshTrustSelfHostedUser: true}
			m := newMeshManager(filepath.Join(home, "config.json"), cfg)
			if err := saveConfig(m.cfgPath, cfg); err != nil {
				t.Fatal(err)
			}
			m.svcState.peerCache["100.64.0.2"] = &meshPeerExtra{DropReady: true}
			if err := os.MkdirAll(m.stateDir(), 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(m.stateDir(), "tailscaled.state")
			if err := os.WriteFile(path, []byte("old node"), 0600); err != nil {
				t.Fatal(err)
			}
			err := m.configureMesh(tc.url, tc.key, true, tc.reset)
			if (err != nil) != tc.invalid {
				t.Fatalf("configure: %v", err)
			}
			saved, err := loadConfig(m.cfgPath)
			if err != nil {
				t.Fatal(err)
			}
			_, err = os.Stat(path)
			if os.IsNotExist(err) != tc.changed || m.isDynamicSharedPort(3000) == tc.changed || m.TrustSelfHostedUser() == tc.changed ||
				(len(saved.MeshSharedPorts) > 0) == tc.changed || saved.MeshTrustSelfHostedUser == tc.changed {
				t.Fatal("节点状态、内存授权和持久化授权没有同步切换")
			}
			if tc.changed {
				if len(m.svcState.peerCache) != 0 || saved.CustomMeshAuthKey != tc.key || saved.CustomMeshControlURL != tc.url {
					t.Fatal("新网络沿用了旧探测或密钥")
				}
			} else if saved.CustomMeshAuthKey != "old" || saved.CustomMeshControlURL != cloud {
				t.Fatal("原网络配置被修改")
			}
		})
	}
}

// 用本地 IPN 事件流模拟控制端：审批比普通超时更久，批准前后始终使用同一个连接。
func TestMeshApprovalLifecycle(t *testing.T) {
	for _, scenario := range []string{"approve", "stop", "reject", "timeout"} {
		t.Run(scenario, func(t *testing.T) {
			m := newMeshManager("", &AgentConfig{})
			m.connecting = true
			events := make(chan ipn.Notify, 3)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				for {
					select {
					case <-r.Context().Done():
						return
					case n := <-events:
						if err := json.NewEncoder(w).Encode(n); err != nil {
							return
						}
						w.(http.Flusher).Flush()
					}
				}
			}))
			defer srv.Close()
			lc := &tailscale.LocalClient{Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
			}}
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			const limit = 200 * time.Millisecond
			done := make(chan error, 1)
			go func() { done <- m.waitMeshReady(ctx, lc, limit) }()
			if scenario == "timeout" {
				if err := <-done; !errors.Is(err, context.DeadlineExceeded) || m.canRetryRegistration(ctx, err) {
					t.Fatalf("timeout: %v", err)
				}
				return
			}
			if scenario == "reject" {
				msg := "invalid key"
				events <- ipn.Notify{ErrMessage: &msg}
				if err := <-done; err == nil || !m.canRetryRegistration(ctx, err) {
					t.Fatalf("rejection: %v", err)
				}
				return
			}
			pending := ipn.NeedsMachineAuth
			events <- ipn.Notify{State: &pending}
			select {
			case err := <-done:
				t.Fatalf("审批中提前结束: %v", err)
			case <-time.After(2 * limit):
			}
			st, ok := m.QueryMeshState()
			if !ok || !st.AwaitingApproval || !st.Connecting || st.Running || st.LastError != "" || m.canRetryRegistration(ctx, errors.New("unauthorized")) {
				t.Fatalf("审批状态错误: %+v", st)
			}
			if scenario == "stop" {
				cancel()
				if err := <-done; !errors.Is(err, context.Canceled) {
					t.Fatalf("cancel: %v", err)
				}
				return
			}
			starting, running := ipn.Starting, ipn.Running
			events <- ipn.Notify{State: &starting}
			events <- ipn.Notify{State: &running}
			if err := <-done; err != nil || m.awaitingApproval {
				t.Fatalf("approved: %v", err)
			}
		})
	}
}

// 两个真实 tsnet 实例，控制端和中继都在本机，不使用个人 tailnet 或系统客户端。
func TestMeshLocalTailnet(t *testing.T) {
	home := useTempDataDir(t)
	t.Setenv("TS_AUTHKEY", "")
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	control := &testcontrol.Server{DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1"), Logf: logger.Discard}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)
	url := control.HTTPTestServer.URL
	m := newMeshManager(filepath.Join(home, "config.json"), &AgentConfig{CustomMeshControlURL: url})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	start := func(dir, name string) (*tsnet.Server, string) {
		t.Helper()
		s := &tsnet.Server{Dir: dir, ControlURL: url, Hostname: name, Logf: logger.Discard, UserLogf: logger.Discard}
		t.Cleanup(func() { _ = s.Close() })
		st, err := m.joinMesh(ctx, s)
		if err != nil {
			t.Fatal(err)
		}
		for _, ip := range st.TailscaleIPs {
			if ip.Is4() {
				return s, ip.String()
			}
		}
		t.Fatal("no IPv4")
		return nil, ""
	}
	first, ip := start(m.stateDir(), "client")
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	if !m.hasExistingState() {
		t.Fatal("未识别已登记节点")
	}
	client, again := start(m.stateDir(), "client")
	if again != ip {
		t.Fatal("正常重连改变了组网 IP")
	}
	peer, peerIP := start(t.TempDir(), "peer")
	m.srv, m.running = client, true
	// 对端无灵域服务时，在线也不应标记终端或文件就绪。
	ex, err := m.PingPeer(ctx, peerIP)
	if err != nil || ex.DropReady || ex.SSHReady {
		t.Fatalf("plain peer: %+v %v", ex, err)
	}
	ln, err := peer.Listen("tcp", ":19850")
	if err != nil {
		t.Fatal(err)
	}
	remote := newMeshManager("", &AgentConfig{})
	server := &http.Server{Handler: remote.newMeshServiceHTTPHandler()}
	defer server.Close()
	go server.Serve(ln)
	ex, err = m.PingPeer(ctx, peerIP)
	if err != nil || !ex.DropReady || ex.SSHReady {
		t.Fatalf("file-only peer: %+v %v", ex, err)
	}
	// testcontrol 不广播在线标志。向客户端补发同一条控制面增量更新。
	nodes := control.AllNodes()
	if len(nodes) != 2 {
		t.Fatalf("expected two registered nodes, got %d", len(nodes))
	}
	var clientNode, peerNode *tailcfg.Node
	for _, node := range nodes {
		if node.Addresses[0].Addr().String() == peerIP {
			peerNode = node
		} else {
			clientNode = node
		}
	}
	if clientNode == nil || peerNode == nil || !control.AddRawMapResponse(clientNode.Key, &tailcfg.MapResponse{OnlineChange: map[tailcfg.NodeID]bool{peerNode.ID: true}}) {
		t.Fatal("没有发出对端在线通知")
	}
	for {
		st, ok := m.QueryMeshState()
		if !ok || !st.Running {
			t.Fatal("节点未连接")
		}
		for _, p := range st.Peers {
			if p.IP == peerIP && p.Online && p.DropReady && !p.SSHReady {
				return
			}
		}
		select {
		case <-ctx.Done():
			t.Fatalf("本地面板未获取对端实际能力: %+v", st.Peers)
		case <-time.After(30 * time.Millisecond):
		}
	}
}
