//go:build darwin || windows

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestRemoteGuardPanelApprovalFlow(t *testing.T) {
	g := guardFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	panel, stop := startLocalPanelServer(ctx, cancel, "", trayCallbacks{RemoteGuard: g, GetMeshMode: func() string { return "off" }})
	defer stop()
	u, err := url.Parse(panel)
	if err != nil || u.Host == "" {
		t.Fatal("面板启动失败", err)
	}
	base := u.Scheme + "://" + u.Host
	client := &http.Client{Timeout: 3 * time.Second}
	state := func() remoteSecurityView {
		t.Helper()
		res, err := client.Get(base + "/api/state?" + u.RawQuery)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var st trayState
		if err = json.NewDecoder(res.Body).Decode(&st); err != nil || st.RemoteSecurity == nil {
			t.Fatal("缺少面板被控状态", err)
		}
		return *st.RemoteSecurity
	}
	post := func(body string) {
		t.Helper()
		req, err := http.NewRequest("POST", base+"/api/remote-security?"+u.RawQuery, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", base)
		req.Header.Set("Content-Type", "application/json")
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatal("审批请求失败", res.Status)
		}
	}
	if state().Mode != "off" {
		t.Fatal("默认未关闭")
	}
	post(`{"action":"policy","mode":"assist"}`)
	shown := make(chan struct{})
	g.show = func() { close(shown) }
	s := guardSession("")
	defer s.cancel()
	done := make(chan bool, 1)
	go func() { done <- g.authorize(s) }()
	select {
	case <-shown:
	case <-time.After(time.Second):
		t.Fatal("未触发审批")
	}
	q := state().Pending
	if q == nil || q.CanTrust || q.ID == "" {
		t.Fatal("临时审批状态错误")
	}
	post(`{"action":"approve","duration":"once","perms":{"clipboard":true},"id":"` + q.ID + `"}`)
	if !<-done || s.grant.Perms != (remotePerms{Clipboard: true}) || state().Pending != nil {
		t.Fatal("临时权限未准确传至主机")
	}
	g.ended(s)
	post(`{"action":"panic"}`)
	if v := state(); v.Mode != "off" || len(v.History) == 0 {
		t.Fatal("停用或记录失败")
	}
}
