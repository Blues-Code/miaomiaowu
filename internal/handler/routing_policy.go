package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"
	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

var geoTag = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
var routeDomain = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)

func validDomain(s string) bool {
	if len(s) > 253 || !routeDomain.MatchString(s) {
		return false
	}
	_, err := netip.ParseAddr(s)
	return err != nil
}

func normalizePolicy(rules []storage.RoutingRule) error {
	if rules == nil || len(rules) > 256 {
		return errors.New("每个范围最多 256 条规则")
	}
	seen := map[string]int{}
	for i := range rules {
		r := &rules[i]
		bad := func() error { return fmt.Errorf("第 %d 条：请检查匹配类型、内容和出站方式", i+1) }
		switch r.Action {
		case "DIRECT", "REJECT", "SmartRealm":
		default:
			return bad()
		}
		v := strings.ToLower(strings.TrimSpace(r.Value))
		switch r.Kind {
		case "DOMAIN", "DOMAIN-SUFFIX":
			v = strings.TrimSuffix(v, ".")
			if !validDomain(v) {
				return bad()
			}
		case "PROCESS-PATH":
			v = strings.TrimSpace(r.Value)
			if len(v) > 512 || !(strings.HasPrefix(v, "/") || (len(v) > 3 && v[1] == ':' && v[2] == '\\')) || strings.ContainsAny(v, ",*?\r\n\x00") {
				return bad()
			}
		case "GEOSITE":
			if !geoTag.MatchString(v) {
				return bad()
			}
		case "GEOIP":
			if !geoTag.MatchString(v) || len(v) != 2 {
				return bad()
			}
			v = strings.ToUpper(v)
		case "UDP-PORT":
			if v != "443" || r.Action != "REJECT" {
				return bad()
			}
		case "IP-CIDR":
			if a, e := netip.ParseAddr(v); e == nil && a.Zone() == "" {
				v = netip.PrefixFrom(a, a.BitLen()).String()
			}
			p, e := netip.ParsePrefix(v)
			if e != nil || p.Bits() == 0 || p.Addr().Is4In6() || p != p.Masked() {
				return bad()
			}
			v = p.String()
		default:
			return bad()
		}
		r.Value = v
		key := r.Kind + "," + v
		if r.Enabled {
			if n := seen[key]; n != 0 {
				return fmt.Errorf("第 %d 条与第 %d 条重复", i+1, n)
			}
			seen[key] = i + 1
		}
	}
	return nil
}

func routeTarget() (string, string, bool) {
	exit := os.Getenv("SMARTREALM_EXIT_IP")
	control := strings.ToLower(os.Getenv("SMARTREALM_CONTROL_HOST"))
	a, err := netip.ParseAddr(exit)
	return exit, control, err == nil && a.Is4() && validDomain(control)
}

func NewRoutingHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		ctx := r.Context()
		username := auth.UsernameFromContext(ctx)
		user, err := repo.GetUser(ctx, username)
		if username == "" || err != nil || !user.IsActive {
			writeError(w, 401, errUnauthorized)
			return
		}
		switch r.Method {
		case http.MethodGet:
		case http.MethodPut:
			var body struct {
				Scope string `json:"scope"`
				storage.RoutingPolicy
			}
			d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
			d.DisallowUnknownFields()
			if d.Decode(&body) != nil || d.Decode(&struct{}{}) != io.EOF || body.Revision < 0 || (body.Scope != "personal" && body.Scope != "global") {
				writeError(w, 400, errors.New("请求格式不正确"))
				return
			}
			global := body.Scope == "global"
			if global && user.Role != storage.RoleAdmin {
				writeError(w, 403, errors.New("只有管理员可以发布全局规则"))
				return
			}
			if err = normalizePolicy(body.Rules); err != nil {
				writeError(w, 400, err)
				return
			}
			if _, _, ok := routeTarget(); !ok {
				for _, rule := range body.Rules {
					if rule.Enabled {
						writeError(w, 503, errors.New("请先配置固定出口 IP 和控制域名"))
						return
					}
				}
			}
			err = repo.SaveRoutes(ctx, username, global, body.RoutingPolicy)
			if errors.Is(err, storage.ErrRouteConflict) {
				writeError(w, 409, err)
				return
			}
			if err != nil {
				writeError(w, 500, errors.New("保存失败"))
				return
			}
		default:
			w.WriteHeader(405)
			return
		}
		set, err := repo.Routes(ctx, username)
		if err != nil {
			writeError(w, 500, errors.New("读取失败"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(set)
	})
}

func NewRoutingHistoryHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		ctx := r.Context()
		username := auth.UsernameFromContext(ctx)
		user, err := repo.GetUser(ctx, username)
		if username == "" || err != nil || !user.IsActive {
			writeError(w, 401, errUnauthorized)
			return
		}
		scope := r.URL.Query().Get("scope")
		if scope != "personal" && scope != "global" {
			scope = "personal"
		}
		snaps, err := repo.RouteHistory(ctx, username, scope == "global")
		if err != nil {
			writeError(w, 500, errors.New("读取版本历史失败"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"scope":     scope,
			"snapshots": snaps,
		})
	})
}

// Apply only to SmartRealm Clash profiles, after all other overrides. Never
// rebuild proxies, credentials, health checks or the URL-test group's membership.
func (h *SubscriptionHandler) applyRouting(ctx context.Context, username, filename string, data []byte) ([]byte, error) {
	set, err := h.repo.Routes(ctx, username)
	if err != nil {
		return nil, err
	}
	// Admin access to a different account’s file must never expose the admin's routes.
	if len(set.Personal.Rules) > 0 {
		user, e := h.repo.GetUser(ctx, username)
		if e != nil {
			return nil, e
		}
		if user.Role == storage.RoleAdmin && filename != "smartrealm-"+strings.ToLower(username)+".yaml" {
			set.Personal.Rules = []storage.RoutingRule{}
		}
	}
	var lines []string
	for _, p := range []storage.RoutingPolicy{set.Global, set.Personal} {
		if err := normalizePolicy(p.Rules); err != nil {
			return nil, err
		}
		for _, r := range p.Rules {
			if !r.Enabled {
				continue
			}
			if r.Kind == "UDP-PORT" {
				lines = append(lines, "AND,((NETWORK,UDP),(DST-PORT,443)),REJECT")
				continue
			}
			k := r.Kind
			if k == "IP-CIDR" && strings.Contains(r.Value, ":") {
				k = "IP-CIDR6"
			}
			lines = append(lines, k+","+r.Value+","+r.Action)
		}
	}
	if len(lines) == 0 {
		if _, _, ok := routeTarget(); !ok {
			return data, nil
		}
		lines = []string{
			"DOMAIN-SUFFIX,doh.pub,DIRECT",
			"DOMAIN-SUFFIX,alidns.com,DIRECT",
			"DOMAIN-SUFFIX,dot.pub,DIRECT",
			"IP-CIDR,223.5.5.5/32,DIRECT,no-resolve",
			"IP-CIDR,119.29.29.29/32,DIRECT,no-resolve",
			"IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
			"IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
			"IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
			"IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
			"IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
			"IP-CIDR6,fd7a:115c:a1e0::/48,DIRECT,no-resolve",
			"DOMAIN-SUFFIX,ts.net,DIRECT",
		}
	}
	var doc yaml.Node
	if err = yaml.Unmarshal(data, &doc); err != nil {
		return nil, err
	}
	if len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return nil, errors.New("invalid subscription")
	}
	root := doc.Content[0]
	var rules *yaml.Node
	var groups []struct {
		Name, Type string
		Proxies    []string
	}
	var nodes []struct {
		Name, Type, Server string
		Hop                string `yaml:"dialer-proxy"`
	}
	for i := 0; i < len(root.Content); i += 2 {
		node := root.Content[i+1]
		switch root.Content[i].Value {
		case "rules":
			rules = node
		case "proxy-groups":
			if err = node.Decode(&groups); err != nil {
				return nil, err
			}
		case "proxies":
			if err = node.Decode(&nodes); err != nil {
				return nil, err
			}
		case "mode":
			if node.Value != "rule" {
				return nil, errors.New("unexpected mode")
			}
		}
	}
	invalid := errors.New("invalid SmartRealm chain")
	if rules == nil || len(rules.Content) != 1 || rules.Content[0].Value != "MATCH,SmartRealm" {
		return nil, invalid
	}
	exit, control, ok := routeTarget()
	if !ok {
		return nil, invalid
	}
	hops := map[string]bool{}
	ends := map[string]string{}
	for _, n := range nodes {
		if strings.HasPrefix(n.Name, "Hop · ") && n.Server != "" && n.Server != exit && n.Hop == "" {
			hops[n.Name] = true
		}
		if n.Type == "vless" && n.Server == exit {
			ends[n.Name] = n.Hop
		}
	}
	found := false
	for _, g := range groups {
		if g.Name != "SmartRealm" {
			continue
		}
		if found || g.Type != "url-test" || len(g.Proxies) == 0 {
			return nil, invalid
		}
		found = true
		for _, name := range g.Proxies {
			if !strings.HasSuffix(name, " → SmartRealm") || !hops[ends[name]] || ends[name] != "Hop · "+strings.TrimSuffix(name, " → SmartRealm") {
				return nil, invalid
			}
		}
	}
	if !found {
		return nil, invalid
	}
	pinned := []string{"DOMAIN,api.ipify.org,SmartRealm", "DOMAIN,www.gstatic.com,SmartRealm", "DOMAIN," + control + ",SmartRealm"}
	if err = rules.Encode(append(append(pinned, lines...), "MATCH,SmartRealm")); err != nil {
		return nil, err
	}
	out, err := MarshalYAMLWithIndent(&doc)
	if err != nil {
		return nil, err
	}
	return []byte(RemoveUnicodeEscapeQuotes(string(out))), nil
}
