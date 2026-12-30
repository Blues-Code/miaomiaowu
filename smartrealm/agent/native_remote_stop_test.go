package main

import (
	"context"
	"net/http"
	"net/http/cookiejar"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// 停止远程服务时，对方必须马上收到关闭通知，并能分清是「稍后恢复」还是「主动断开」。
// 收不到通知的话，对方会一直黑屏；分不清的话，会去重连一台主动关掉远程协助的电脑。
func TestStopTellsViewersWhy(t *testing.T) {
	for name, c := range map[string]struct {
		stop func(*nativeRemoteHost)
		want websocket.StatusCode
	}{
		"更新或重启": {(*nativeRemoteHost).Stop, websocket.StatusGoingAway},
		"主动关闭":  {(*nativeRemoteHost).StopDeliberately, 4001},
	} {
		t.Run(name, func(t *testing.T) {
			h := newNativeRemoteHost()
			h.driver = &mockRTCRemoteDriver{}
			if _, err := h.Start(0); err != nil {
				t.Fatal(err)
			}
			defer h.Stop()
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			jar, _ := cookiejar.New(nil)
			cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
			resp, err := cli.Get("http://" + h.Addr() + "/t/" + h.IssueRedeemTicket())
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			conn, _, err := websocket.Dial(ctx, "ws://"+h.Addr()+"/api/ws", &websocket.DialOptions{HTTPClient: cli})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.CloseNow()
			got := make(chan websocket.StatusCode, 1)
			go func() {
				for {
					if _, _, err := conn.Read(ctx); err != nil {
						got <- websocket.CloseStatus(err)
						return
					}
				}
			}()
			time.Sleep(200 * time.Millisecond)
			begin := time.Now()
			c.stop(h)
			if d := time.Since(begin); d > 2500*time.Millisecond {
				t.Fatalf("停止用了 %s，会拖慢更新", d)
			}
			select {
			case code := <-got:
				if code != c.want {
					t.Fatalf("收到 %d，应为 %d", code, c.want)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("对方没有收到关闭通知")
			}
		})
	}
}
