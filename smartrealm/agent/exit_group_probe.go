package main

import "strings"

// 订阅里 SmartRealm、SSFP · Apple、SSFP · Windows 三个选路组都写着 lazy: false，内核每 60 秒把三组的
// 全部节点各测一遍。36 个节点就是每分钟 108 条海外新连接，而同一时刻只会用到其中一组。
// 在限制或丢弃出境连接的网络里，这些测速会和正常流量争抢建连机会。
//
// 改成 lazy: true 后，内核只测一个周期内有流量经过的组。正在使用的组由出口检测每 20 秒访问一次
// （见 exit_guard.go），所以始终保持测速；没在用的组停下来，切换过去后自动恢复。
var lazyExitGroups = map[string]bool{"SmartRealm": true, "SSFP · Apple": true, "SSFP · Windows": true}

// lazyExitGroupLines 把上述选路组的 lazy: false 改为 true，只动 proxy-groups 里这几组，其余原样返回。
func lazyExitGroupLines(lines []string) []string {
	out := append([]string(nil), lines...)
	inGroups, inTarget := false, false
	for i, line := range out {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if line[0] != ' ' && line[0] != '\t' && line[0] != '-' {
			inGroups, inTarget = trimmed == "proxy-groups:", false
			continue
		}
		if !inGroups {
			continue
		}
		if name, ok := strings.CutPrefix(trimmed, "- name:"); ok {
			inTarget = lazyExitGroups[strings.Trim(strings.TrimSpace(name), `"'`)]
			continue
		}
		if inTarget && trimmed == "lazy: false" {
			out[i] = strings.Replace(line, "lazy: false", "lazy: true", 1)
		}
	}
	return out
}
