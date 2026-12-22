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

// NewMeshAdminHandler proxies Headscale REST APIs for the integrated Chinese Mesh UI
// while keeping the Headscale control plane completely decoupled and credentials server-side.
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
					"configured": false,
					"server_url": "",
					"users":      []any{},
					"nodes":      []any{},
					"routes":     []any{},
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

			var uWrap struct {
				Users json.RawMessage `json:"users"`
			}
			var nWrap struct {
				Nodes json.RawMessage `json:"nodes"`
			}
			var rWrap struct {
				Routes json.RawMessage `json:"routes"`
			}
			_ = json.Unmarshal(usersRaw, &uWrap)
			_ = json.Unmarshal(nodesRaw, &nWrap)
			_ = json.Unmarshal(routesRaw, &rWrap)
			if len(uWrap.Users) == 0 {
				uWrap.Users = json.RawMessage("[]")
			}
			if len(nWrap.Nodes) == 0 {
				nWrap.Nodes = json.RawMessage("[]")
			}
			if len(rWrap.Routes) == 0 {
				rWrap.Routes = json.RawMessage("[]")
			}

			_ = json.NewEncoder(w).Encode(map[string]any{
				"configured": true,
				"server_url": client.baseURL,
				"admin_url":  client.baseURL + "/admin/",
				"users":      uWrap.Users,
				"nodes":      nWrap.Nodes,
				"routes":     rWrap.Routes,
			})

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

		case r.Method == http.MethodPost && subPath == "preauth":
			var req struct {
				User           string `json:"user"`
				Reusable       bool   `json:"reusable"`
				Ephemeral      bool   `json:"ephemeral"`
				ExpirationDays int    `json:"expiration_days"`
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
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/preauthkey", map[string]any{
				"user":       user,
				"reusable":   req.Reusable,
				"ephemeral":  req.Ephemeral,
				"expiration": exp,
			})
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
			writeError(w, http.StatusMethodNotAllowed, errors.New("不支持的操作"))

		case strings.HasPrefix(subPath, "routes/") && r.Method == http.MethodPost:
			rest := strings.TrimPrefix(subPath, "routes/")
			parts := strings.Split(rest, "/")
			if len(parts) != 2 || (parts[1] != "enable" && parts[1] != "disable") {
				writeError(w, http.StatusBadRequest, errors.New("无效的路由操作"))
				return
			}
			raw, code, err := client.do(ctx, http.MethodPost, "/api/v1/routes/"+url.PathEscape(parts[0])+"/"+parts[1], nil)
			if err != nil {
				writeError(w, http.StatusBadGateway, err)
				return
			}
			w.WriteHeader(code)
			_, _ = w.Write(raw)

		default:
			writeError(w, http.StatusNotFound, errors.New("未找到接口"))
		}
	})
}
