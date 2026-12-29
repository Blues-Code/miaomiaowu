package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

type meshClient struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

func loadMeshClient() (*meshClient, bool) {
	base := strings.TrimRight(strings.TrimSpace(os.Getenv("SMARTREALM_MESH_URL")), "/")
	key := strings.TrimSpace(os.Getenv("SMARTREALM_MESH_API_KEY"))
	if base == "" || key == "" {
		return nil, false
	}
	return &meshClient{
		baseURL: base,
		apiKey:  key,
		http:    &http.Client{Timeout: 10 * time.Second},
	}, true
}

func (c *meshClient) do(ctx context.Context, method, path string, body any) ([]byte, int, error) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, r)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	return data, resp.StatusCode, nil
}

// NewMeshAdminHandler proxies the full Headscale REST API surface for the integrated
// all-Chinese Mesh Admin Center while keeping Headscale completely decoupled.
func NewMeshAdminHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/json")

		client, ok := loadMeshClient()
		subPath := strings.TrimPrefix(r.URL.Path, "/api/admin/mesh")
		subPath = strings.Trim(subPath, "/")

		if !ok {
			if r.Method == http.MethodGet && (subPath == "" || subPath == "overview") {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"configured":   false,
					"server_url":   "",
					"users":        []any{},
					"nodes":        []any{},
					"routes":       []any{},
					"preauth_keys": []any{},
					"api_keys":     []any{},
					"policy":       "",
				})
				return
			}
			writeError(w, http.StatusServiceUnavailable, errors.New("未配置异地组网服务（缺少 SMARTREALM_MESH_URL / SMARTREALM_MESH_API_KEY）"))
			return
		}

		ctx := r.Context()

		switch {
		case r.Method == http.MethodGet && (subPath == "" || subPath == "overview"):
			usersRaw, uCode, uErr := client.do(ctx, http.MethodGet, "/api/v1/user", nil)
			if uErr != nil || uCode >= 400 {
				writeError(w, http.StatusBadGateway, fmt.Errorf("无法连接组网控制面 (%d): %v", uCode, uErr))
				return
			}
			nodesRaw, nCode, nErr := client.do(ctx, http.MethodGet, "/api/v1/node", nil)
			if nErr != nil || nCode >= 400 {
				writeError(w, http.StatusBadGateway, fmt.Errorf("读取组网设备列表失败 (%d): %v", nCode, nErr))
				return
			}
			routesRaw, rCode, rErr := client.do(ctx, http.MethodGet, "/api/v1/routes", nil)
			if rErr != nil || rCode >= 400 {
				routesRaw = []byte(`{"routes":[]}`)
			}
			policyRaw, pCode, pErr := client.do(ctx, http.MethodGet, "/api/v1/policy", nil)
			if pErr != nil || pCode >= 400 {
				policyRaw = []byte(`{"policy":"","updatedAt":null}`)
			}
			apiKeysRaw, kCode, kErr := client.do(ctx, http.MethodGet, "/api/v1/apikey", nil)
			if kErr != nil || kCode >= 400 {
				apiKeysRaw = []byte(`{"apiKeys":[]}`)
			}

			var uWrap struct {
				Users []struct {
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"users"`
				RawUsers json.RawMessage `json:"-"`
			}
			var uRawMap struct {
				Users json.RawMessage `json:"users"`
			}
			var nWrap struct {
				Nodes json.RawMessage `json:"nodes"`
			}
			var rWrap struct {
				Routes json.RawMessage `json:"routes"`
			}
			var pWrap struct {
				Policy    string  `json:"policy"`
				UpdatedAt *string `json:"updatedAt"`
			}
			var kWrap struct {
				APIKeys json.RawMessage `json:"apiKeys"`
			}
			_ = json.Unmarshal(usersRaw, &uWrap)
			_ = json.Unmarshal(usersRaw, &uRawMap)
			_ = json.Unmarshal(nodesRaw, &nWrap)
			_ = json.Unmarshal(routesRaw, &rWrap)
			_ = json.Unmarshal(policyRaw, &pWrap)
			_ = json.Unmarshal(apiKeysRaw, &kWrap)

			if len(uRawMap.Users) == 0 {
				uRawMap.Users = json.RawMessage("[]")
			}
			if len(nWrap.Nodes) == 0 {
				nWrap.Nodes = json.RawMessage("[]")
			}
			if len(rWrap.Routes) == 0 {
				rWrap.Routes = json.RawMessage("[]")
			}
			if len(kWrap.APIKeys) == 0 {
				kWrap.APIKeys = json.RawMessage("[]")
			}

			// Collect pre-auth keys across all users
			allPreAuth := make([]json.RawMessage, 0)
			for _, u := range uWrap.Users {
				if u.Name == "" {
					continue
				}
				pkRaw, pkCode, pkErr := client.do(ctx, http.MethodGet, "/api/v1/preauthkey?user="+url.QueryEscape(u.Name), nil)
				if pkErr != nil || pkCode >= 400 {
					continue
				}
				var pkWrap struct {
					PreAuthKeys []json.RawMessage `json:"preAuthKeys"`
				}
				if json.Unmarshal(pkRaw, &pkWrap) == nil {
					allPreAuth = append(allPreAuth, pkWrap.PreAuthKeys...)
				}
			}

			_ = json.NewEncoder(w).Encode(map[string]any{
				"configured":        true,
				"server_url":        client.baseURL,
				"users":             uRawMap.Users,
				"nodes":             nWrap.Nodes,
				"routes":            rWrap.Routes,
				"preauth_keys":      allPreAuth,
				"api_keys":          kWrap.APIKeys,
				"policy":            pWrap.Policy,
				"policy_updated_at": pWrap.UpdatedAt,
			})

		// === Users ===
		case r.Method == http.MethodPost && subPath == "users":
			var req struct {
				Name string `json:"name"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
				return
			}
			name := strings.ToLower(strings.TrimSpace(req.Name))
			if name == "" || len(name) > 48 || strings.ContainsAny(name, " /\\@:") {
				writeError(w, http.StatusBadRequest, errors.New("成员名称仅支持小写字母、数字和短横线"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/user", map[string]any{"name": name})
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			_, _ = w.Write(raw)

		case r.Method == http.MethodDelete && strings.HasPrefix(subPath, "users/"):
			uid := strings.TrimSpace(strings.TrimPrefix(subPath, "users/"))
			if uid == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少成员 ID"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodDelete, "/api/v1/user/"+url.PathEscape(uid), nil)
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			if len(raw) == 0 {
				_, _ = w.Write([]byte(`{"ok":true}`))
			} else {
				_, _ = w.Write(raw)
			}

		// === Pre-Auth Keys ===
		case r.Method == http.MethodPost && subPath == "preauth":
			var req struct {
				User           string   `json:"user"`
				Reusable       bool     `json:"reusable"`
				Ephemeral      bool     `json:"ephemeral"`
				ExpirationDays int      `json:"expiration_days"`
				ACLTags        []string `json:"acl_tags"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
				return
			}
			user := strings.TrimSpace(req.User)
			if user == "" {
				writeError(w, http.StatusBadRequest, errors.New("请选择所属成员"))
				return
			}
			days := req.ExpirationDays
			if days <= 0 || days > 365 {
				days = 30
			}
			exp := time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour).Format(time.RFC3339)
			payload := map[string]any{
				"user":       user,
				"reusable":   req.Reusable,
				"ephemeral":  req.Ephemeral,
				"expiration": exp,
			}
			if len(req.ACLTags) > 0 {
				payload["aclTags"] = req.ACLTags
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/preauthkey", payload)
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			if code >= 400 {
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			var resp struct {
				PreAuthKey struct {
					Key        string `json:"key"`
					Expiration string `json:"expiration"`
					Reusable   bool   `json:"reusable"`
				} `json:"preAuthKey"`
			}
			_ = json.Unmarshal(raw, &resp)
			key := resp.PreAuthKey.Key
			cmd := fmt.Sprintf("tailscale up --login-server=%s --authkey=%s", client.baseURL, key)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"key":        key,
				"expiration": resp.PreAuthKey.Expiration,
				"reusable":   resp.PreAuthKey.Reusable,
				"server_url": client.baseURL,
				"command":    cmd,
			})

		case r.Method == http.MethodPost && subPath == "preauth/expire":
			var req struct {
				User string `json:"user"`
				Key  string `json:"key"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.User == "" || req.Key == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少成员或授权码"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/preauthkey/expire", map[string]any{
				"user": req.User,
				"key":  req.Key,
			})
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			if len(raw) == 0 {
				_, _ = w.Write([]byte(`{"ok":true}`))
			} else {
				_, _ = w.Write(raw)
			}

		// === ACL Policy ===
		case r.Method == http.MethodPut && subPath == "policy":
			var req struct {
				Policy string `json:"policy"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Policy) == "" {
				writeError(w, http.StatusBadRequest, errors.New("ACL 策略内容不能为空"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodPut, "/api/v1/policy", map[string]any{
				"policy": req.Policy,
			})
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			_, _ = w.Write(raw)

		// === API Keys ===
		case r.Method == http.MethodPost && subPath == "apikeys":
			var req struct {
				ExpirationDays int `json:"expiration_days"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			days := req.ExpirationDays
			if days <= 0 || days > 365 {
				days = 90
			}
			exp := time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour).Format(time.RFC3339)
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/apikey", map[string]any{
				"expiration": exp,
			})
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			_, _ = w.Write(raw)

		case r.Method == http.MethodPost && subPath == "apikeys/expire":
			var req struct {
				Prefix string `json:"prefix"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Prefix) == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少密钥前缀"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/apikey/expire", map[string]any{
				"prefix": strings.TrimSpace(req.Prefix),
			})
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			if len(raw) == 0 {
				_, _ = w.Write([]byte(`{"ok":true}`))
			} else {
				_, _ = w.Write(raw)
			}

		case r.Method == http.MethodDelete && strings.HasPrefix(subPath, "apikeys/"):
			prefix := strings.TrimSpace(strings.TrimPrefix(subPath, "apikeys/"))
			if prefix == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少密钥前缀"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodDelete, "/api/v1/apikey/"+url.PathEscape(prefix), nil)
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			if len(raw) == 0 {
				_, _ = w.Write([]byte(`{"ok":true}`))
			} else {
				_, _ = w.Write(raw)
			}

		// === Nodes ===
		case strings.HasPrefix(subPath, "nodes/"):
			rest := strings.TrimPrefix(subPath, "nodes/")
			parts := strings.Split(rest, "/")
			nodeID := strings.TrimSpace(parts[0])
			if nodeID == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少设备 ID"))
				return
			}
			if r.Method == http.MethodDelete && len(parts) == 1 {
				raw, code, err := client.do(ctx, http.MethodDelete, "/api/v1/node/"+url.PathEscape(nodeID), nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				if len(raw) == 0 {
					_, _ = w.Write([]byte(`{"ok":true}`))
				} else {
					_, _ = w.Write(raw)
				}
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "rename" {
				var req struct {
					Name string `json:"name"`
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
					return
				}
				newName := strings.TrimSpace(req.Name)
				if newName == "" || len(newName) > 63 {
					writeError(w, http.StatusBadRequest, errors.New("设备名称无效"))
					return
				}
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/node/"+url.PathEscape(nodeID)+"/rename/"+url.PathEscape(newName), nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "expire" {
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/node/"+url.PathEscape(nodeID)+"/expire", nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "tags" {
				var req struct {
					Tags []string `json:"tags"`
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					writeError(w, http.StatusBadRequest, errors.New("标签格式无效"))
					return
				}
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/node/"+url.PathEscape(nodeID)+"/tags", map[string]any{
					"tags": req.Tags,
				})
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "user" {
				var req struct {
					User string `json:"user"`
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.User) == "" {
					writeError(w, http.StatusBadRequest, errors.New("缺少目标成员"))
					return
				}
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/node/"+url.PathEscape(nodeID)+"/user?user="+url.QueryEscape(strings.TrimSpace(req.User)), nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			writeError(w, http.StatusMethodNotAllowed, errors.New("不支持的操作"))

		// === Routes ===
		case strings.HasPrefix(subPath, "routes/"):
			rest := strings.TrimPrefix(subPath, "routes/")
			parts := strings.Split(rest, "/")
			if r.Method == http.MethodDelete && len(parts) == 1 && parts[0] != "" {
				raw, code, err := client.do(ctx, http.MethodDelete, "/api/v1/routes/"+url.PathEscape(parts[0]), nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				if len(raw) == 0 {
					_, _ = w.Write([]byte(`{"ok":true}`))
				} else {
					_, _ = w.Write(raw)
				}
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && (parts[1] == "enable" || parts[1] == "disable") {
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/routes/"+url.PathEscape(parts[0])+"/"+parts[1], nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			writeError(w, http.StatusBadRequest, errors.New("无效的路由操作"))

		default:
			writeError(w, http.StatusNotFound, errors.New("未找到接口"))
		}
	})
}

func (c *meshClient) ensureUser(ctx context.Context, name string) (json.RawMessage, error) {
	usersRaw, uCode, uErr := c.do(ctx, http.MethodGet, "/api/v1/user", nil)
	if uErr != nil || uCode >= 400 {
		return nil, fmt.Errorf("无法连接组网控制面 (%d): %v", uCode, uErr)
	}
	var wrap struct {
		Users []json.RawMessage `json:"users"`
	}
	_ = json.Unmarshal(usersRaw, &wrap)
	for _, item := range wrap.Users {
		var u struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(item, &u) == nil && strings.EqualFold(u.Name, name) {
			return item, nil
		}
	}
	// Auto-create the user's own Headscale namespace on first access.
	createdRaw, cCode, cErr := c.do(ctx, http.MethodPost, "/api/v1/user", map[string]any{"name": name})
	if cErr != nil || cCode >= 400 {
		return nil, fmt.Errorf("初始化组网成员失败 (%d): %v", cCode, cErr)
	}
	var cWrap struct {
		User json.RawMessage `json:"user"`
	}
	if json.Unmarshal(createdRaw, &cWrap) == nil && len(cWrap.User) > 0 {
		return cWrap.User, nil
	}
	return json.RawMessage(fmt.Sprintf(`{"id":"","name":%q}`, name)), nil
}

func (c *meshClient) verifyNodeOwner(ctx context.Context, nodeID, owner string) (bool, int, error) {
	raw, code, err := c.do(ctx, http.MethodGet, "/api/v1/node/"+url.PathEscape(nodeID), nil)
	if err != nil {
		return false, http.StatusBadGateway, err
	}
	if code == http.StatusNotFound {
		return false, http.StatusNotFound, errors.New("设备不存在")
	}
	if code >= 400 {
		return false, http.StatusBadGateway, fmt.Errorf("查询设备归属失败 (%d)", code)
	}
	var wrap struct {
		Node struct {
			User struct {
				Name string `json:"name"`
			} `json:"user"`
		} `json:"node"`
	}
	if err := json.Unmarshal(raw, &wrap); err != nil {
		return false, http.StatusBadGateway, errors.New("解析设备归属失败")
	}
	return strings.EqualFold(strings.TrimSpace(wrap.Node.User.Name), owner), http.StatusOK, nil
}

// NewMeshUserHandler exposes a strictly user-scoped subset of Headscale controls
// so non-admin users can view and manage only their own mesh devices and pre-auth keys.
//
// 成员名取自 mesh_identities 的固定映射,不由当前用户名推导:用户名可以自助修改,
// 按用户名推导等于谁改成那个名字谁就拿到对应成员的设备和授权码。
func NewMeshUserHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("mesh user handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/json")

		username := strings.TrimSpace(auth.UsernameFromContext(r.Context()))
		if username == "" {
			writeError(w, http.StatusUnauthorized, errors.New("未登录"))
			return
		}
		meshUser, err := repo.MeshNamespace(r.Context(), username)
		if err != nil {
			logger.Error("[Mesh] 读取组网成员映射失败", "username", username, "error", err)
			writeError(w, http.StatusInternalServerError, errors.New("读取组网成员映射失败"))
			return
		}
		if meshUser == "" {
			writeError(w, http.StatusBadRequest, errors.New("当前账号名称无法映射为组网成员"))
			return
		}

		client, ok := loadMeshClient()
		subPath := strings.TrimPrefix(r.URL.Path, "/api/mesh")
		subPath = strings.Trim(subPath, "/")

		if !ok {
			if r.Method == http.MethodGet && (subPath == "" || subPath == "overview") {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"configured":   false,
					"server_url":   "",
					"self_user":    meshUser,
					"users":        []any{},
					"nodes":        []any{},
					"routes":       []any{},
					"preauth_keys": []any{},
					"api_keys":     []any{},
					"policy":       "",
				})
				return
			}
			writeError(w, http.StatusServiceUnavailable, errors.New("未配置异地组网服务"))
			return
		}

		ctx := r.Context()

		switch {
		case r.Method == http.MethodGet && (subPath == "" || subPath == "overview"):
			selfUserRaw, err := client.ensureUser(ctx, meshUser)
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			nodesRaw, nCode, nErr := client.do(ctx, http.MethodGet, "/api/v1/node?user="+url.QueryEscape(meshUser), nil)
			if nErr != nil || nCode >= 400 {
				writeError(w, http.StatusBadGateway, fmt.Errorf("读取组网设备列表失败 (%d): %v", nCode, nErr))
				return
			}
			var nWrap struct {
				Nodes []json.RawMessage `json:"nodes"`
			}
			_ = json.Unmarshal(nodesRaw, &nWrap)
			ownNodes := make([]json.RawMessage, 0, len(nWrap.Nodes))
			ownNodeIDs := make(map[string]struct{}, len(nWrap.Nodes))
			for _, item := range nWrap.Nodes {
				var meta struct {
					ID   string `json:"id"`
					User struct {
						Name string `json:"name"`
					} `json:"user"`
				}
				if json.Unmarshal(item, &meta) == nil && strings.EqualFold(meta.User.Name, meshUser) {
					ownNodes = append(ownNodes, item)
					if meta.ID != "" {
						ownNodeIDs[meta.ID] = struct{}{}
					}
				}
			}

			ownRoutes := make([]json.RawMessage, 0)
			if len(ownNodeIDs) > 0 {
				if routesRaw, rCode, rErr := client.do(ctx, http.MethodGet, "/api/v1/routes", nil); rErr == nil && rCode < 400 {
					var rWrap struct {
						Routes []json.RawMessage `json:"routes"`
					}
					_ = json.Unmarshal(routesRaw, &rWrap)
					for _, item := range rWrap.Routes {
						var rm struct {
							Node struct {
								ID string `json:"id"`
							} `json:"node"`
						}
						if json.Unmarshal(item, &rm) == nil {
							if _, exists := ownNodeIDs[rm.Node.ID]; exists {
								ownRoutes = append(ownRoutes, item)
							}
						}
					}
				}
			}

			ownPreAuth := make([]json.RawMessage, 0)
			if pkRaw, pkCode, pkErr := client.do(ctx, http.MethodGet, "/api/v1/preauthkey?user="+url.QueryEscape(meshUser), nil); pkErr == nil && pkCode < 400 {
				var pkWrap struct {
					PreAuthKeys []json.RawMessage `json:"preAuthKeys"`
				}
				if json.Unmarshal(pkRaw, &pkWrap) == nil {
					ownPreAuth = pkWrap.PreAuthKeys
				}
			}

			_ = json.NewEncoder(w).Encode(map[string]any{
				"configured":        true,
				"server_url":        client.baseURL,
				"self_user":         meshUser,
				"users":             []json.RawMessage{selfUserRaw},
				"nodes":             ownNodes,
				"routes":            ownRoutes,
				"preauth_keys":      ownPreAuth,
				"api_keys":          []any{},
				"policy":            "",
				"policy_updated_at": nil,
			})

		case r.Method == http.MethodPost && subPath == "preauth":
			var req struct {
				Reusable       bool `json:"reusable"`
				Ephemeral      bool `json:"ephemeral"`
				ExpirationDays int  `json:"expiration_days"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
				return
			}
			if _, err := client.ensureUser(ctx, meshUser); err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			days := req.ExpirationDays
			if days <= 0 || days > 90 {
				days = 30
			}
			exp := time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour).Format(time.RFC3339)
			payload := map[string]any{
				"user":       meshUser,
				"reusable":   req.Reusable,
				"ephemeral":  req.Ephemeral,
				"expiration": exp,
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/preauthkey", payload)
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			if code >= 400 {
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			var resp struct {
				PreAuthKey struct {
					Key        string `json:"key"`
					Expiration string `json:"expiration"`
					Reusable   bool   `json:"reusable"`
				} `json:"preAuthKey"`
			}
			_ = json.Unmarshal(raw, &resp)
			key := resp.PreAuthKey.Key
			cmd := fmt.Sprintf("tailscale up --login-server=%s --authkey=%s", client.baseURL, key)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"key":        key,
				"expiration": resp.PreAuthKey.Expiration,
				"reusable":   resp.PreAuthKey.Reusable,
				"server_url": client.baseURL,
				"command":    cmd,
			})

		case r.Method == http.MethodPost && subPath == "preauth/expire":
			var req struct {
				Key string `json:"key"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Key) == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少授权码"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/preauthkey/expire", map[string]any{
				"user": meshUser,
				"key":  strings.TrimSpace(req.Key),
			})
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			if len(raw) == 0 {
				_, _ = w.Write([]byte(`{"ok":true}`))
			} else {
				_, _ = w.Write(raw)
			}

		case strings.HasPrefix(subPath, "nodes/"):
			rest := strings.TrimPrefix(subPath, "nodes/")
			parts := strings.Split(rest, "/")
			nodeID := strings.TrimSpace(parts[0])
			if nodeID == "" {
				writeError(w, http.StatusBadRequest, errors.New("缺少设备 ID"))
				return
			}
			owned, stCode, err := client.verifyNodeOwner(ctx, nodeID, meshUser)
			if err != nil {
				writeError(w, stCode, err)
				return
			}
			if !owned {
				writeError(w, http.StatusForbidden, errors.New("无权操作他人设备"))
				return
			}
			if r.Method == http.MethodDelete && len(parts) == 1 {
				raw, code, err := client.do(ctx, http.MethodDelete, "/api/v1/node/"+url.PathEscape(nodeID), nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				if len(raw) == 0 {
					_, _ = w.Write([]byte(`{"ok":true}`))
				} else {
					_, _ = w.Write(raw)
				}
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "rename" {
				var req struct {
					Name string `json:"name"`
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
					return
				}
				newName := strings.TrimSpace(req.Name)
				if newName == "" || len(newName) > 63 {
					writeError(w, http.StatusBadRequest, errors.New("设备名称无效"))
					return
				}
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/node/"+url.PathEscape(nodeID)+"/rename/"+url.PathEscape(newName), nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "expire" {
				raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/node/"+url.PathEscape(nodeID)+"/expire", nil)
				if err != nil {
					writeError(w, http.StatusBadGateway, err)
					return
				}
				w.WriteHeader(code)
				_, _ = w.Write(raw)
				return
			}
			writeError(w, http.StatusForbidden, errors.New("普通用户无权执行此操作"))

		default:
			writeError(w, http.StatusForbidden, errors.New("普通用户无权访问此接口"))
		}
	})
}
