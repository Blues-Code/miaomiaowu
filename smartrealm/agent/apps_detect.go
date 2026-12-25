package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type detectedLocalApp struct {
	ID           string `json:"id"`           // v2rayn | clash-verge | flclash | mihomo-party | surge | stash | clashx
	Name         string `json:"name"`         // Display name
	ToolGroup    string `json:"toolGroup"`    // matches subscription UI card group: v2rayn | clash | surge | stash
	Format       string `json:"format"`       // clash | surge
	Path         string `json:"path"`         // Installed bundle/exe path
	Running      bool   `json:"running"`      // Currently running process
	ImportMethod string `json:"importMethod"` // "direct-db" | "scheme"
	ImportHint   string `json:"importHint"`   // Short Chinese hint
}

type appSpec struct {
	id           string
	name         string
	toolGroup    string
	format       string
	importMethod string
	importHint   string
	procNames    []string
	paths        func(home string) []string
}

func platformAppSpecs() []appSpec {
	switch runtime.GOOS {
	case "darwin":
		return []appSpec{
			{
				id:           "v2rayn",
				name:         "v2rayN",
				toolGroup:    "v2rayn",
				format:       "clash",
				importMethod: "direct-db",
				importHint:   "直接写入订阅并热重载内核",
				procNames:    []string{"v2rayN"},
				paths: func(home string) []string {
					return []string{
						"/Applications/v2rayN.app",
						filepath.Join(home, "Applications", "v2rayN.app"),
					}
				},
			},
			{
				id:           "clash-verge",
				name:         "Clash Verge",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"clash-verge", "Clash Verge"},
				paths: func(home string) []string {
					return []string{
						"/Applications/Clash Verge.app",
						"/Applications/Clash Verge Rev.app",
						filepath.Join(home, "Applications", "Clash Verge.app"),
					}
				},
			},
			{
				id:           "flclash",
				name:         "FlClash",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"FlClash"},
				paths: func(home string) []string {
					return []string{
						"/Applications/FlClash.app",
						filepath.Join(home, "Applications", "FlClash.app"),
					}
				},
			},
			{
				id:           "mihomo-party",
				name:         "Clash Party / Mihomo Party",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"Clash Party", "Mihomo Party"},
				paths: func(home string) []string {
					return []string{
						"/Applications/Clash Party.app",
						"/Applications/Mihomo Party.app",
						filepath.Join(home, "Applications", "Clash Party.app"),
						filepath.Join(home, "Applications", "Mihomo Party.app"),
					}
				},
			},
			{
				id:           "surge",
				name:         "Surge Mac",
				toolGroup:    "surge",
				format:       "surge",
				importMethod: "scheme",
				importHint:   "一键拉起导入 Surge 配置",
				procNames:    []string{"Surge"},
				paths: func(home string) []string {
					return []string{
						"/Applications/Surge.app",
						filepath.Join(home, "Applications", "Surge.app"),
					}
				},
			},
			{
				id:           "stash",
				name:         "Stash",
				toolGroup:    "stash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起导入 Stash 配置",
				procNames:    []string{"Stash"},
				paths: func(home string) []string {
					return []string{
						"/Applications/Stash.app",
						filepath.Join(home, "Applications", "Stash.app"),
					}
				},
			},
			{
				id:           "clashx",
				name:         "ClashX",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"ClashX", "ClashX Pro", "ClashX Meta"},
				paths: func(home string) []string {
					return []string{
						"/Applications/ClashX Meta.app",
						"/Applications/ClashX Pro.app",
						"/Applications/ClashX.app",
					}
				},
			},
		}
	case "windows":
		localApp := os.Getenv("LOCALAPPDATA")
		progFiles := os.Getenv("ProgramFiles")
		if progFiles == "" {
			progFiles = `C:\Program Files`
		}
		return []appSpec{
			{
				id:           "v2rayn",
				name:         "v2rayN",
				toolGroup:    "v2rayn",
				format:       "clash",
				importMethod: "direct-db",
				importHint:   "直接热重载并导入订阅",
				procNames:    []string{"v2rayN.exe"},
				paths: func(home string) []string {
					return []string{
						filepath.Join(localApp, "v2rayN", "v2rayN.exe"),
						filepath.Join(progFiles, "v2rayN", "v2rayN.exe"),
						`C:\v2rayN\v2rayN.exe`,
						`D:\v2rayN\v2rayN.exe`,
						filepath.Join(home, "Desktop", "v2rayN", "v2rayN.exe"),
					}
				},
			},
			{
				id:           "clash-verge",
				name:         "Clash Verge",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"clash-verge.exe"},
				paths: func(home string) []string {
					return []string{
						filepath.Join(localApp, "Programs", "Clash Verge", "clash-verge.exe"),
						filepath.Join(progFiles, "Clash Verge", "clash-verge.exe"),
						filepath.Join(progFiles, "Clash Verge Rev", "clash-verge.exe"),
					}
				},
			},
			{
				id:           "flclash",
				name:         "FlClash",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"FlClash.exe"},
				paths: func(home string) []string {
					return []string{
						filepath.Join(localApp, "Programs", "FlClash", "FlClash.exe"),
						filepath.Join(progFiles, "FlClash", "FlClash.exe"),
					}
				},
			},
			{
				id:           "mihomo-party",
				name:         "Mihomo Party",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"Mihomo Party.exe", "Clash Party.exe"},
				paths: func(home string) []string {
					return []string{
						filepath.Join(localApp, "Programs", "Mihomo Party", "Mihomo Party.exe"),
						filepath.Join(progFiles, "Mihomo Party", "Mihomo Party.exe"),
						filepath.Join(localApp, "Programs", "Clash Party", "Clash Party.exe"),
					}
				},
			},
		}
	default:
		return []appSpec{
			{
				id:           "clash-verge",
				name:         "Clash Verge",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"clash-verge"},
				paths: func(home string) []string {
					return []string{"/usr/bin/clash-verge", "/opt/clash-verge/clash-verge"}
				},
			},
			{
				id:           "flclash",
				name:         "FlClash",
				toolGroup:    "clash",
				format:       "clash",
				importMethod: "scheme",
				importHint:   "一键拉起自动导入配置",
				procNames:    []string{"FlClash", "flclash"},
				paths: func(home string) []string {
					return []string{"/usr/bin/flclash", "/opt/FlClash/FlClash"}
				},
			},
		}
	}
}

func snapshotRunningProcessesLower() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(ctx, "tasklist", "/NH", "/FO", "CSV")
		hideSubprocessWindow(cmd)
	} else {
		cmd = exec.CommandContext(ctx, "ps", "-axo", "comm")
	}
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.ToLower(string(out))
}

func detectInstalledProxyApps() []detectedLocalApp {
	home, _ := os.UserHomeDir()
	procDump := snapshotRunningProcessesLower()
	specs := platformAppSpecs()
	found := make([]detectedLocalApp, 0, len(specs))
	for _, sp := range specs {
		matchedPath := ""
		for _, p := range sp.paths(home) {
			if p == "" {
				continue
			}
			if _, err := os.Stat(p); err == nil {
				matchedPath = p
				break
			}
		}
		isRunning := false
		for _, pn := range sp.procNames {
			if pn != "" && strings.Contains(procDump, strings.ToLower(pn)) {
				isRunning = true
				break
			}
		}
		// Include if installed on disk OR currently running (e.g. portable Windows v2rayN)
		if matchedPath == "" && !isRunning {
			continue
		}
		found = append(found, detectedLocalApp{
			ID:           sp.id,
			Name:         sp.name,
			ToolGroup:    sp.toolGroup,
			Format:       sp.format,
			Path:         matchedPath,
			Running:      isRunning,
			ImportMethod: sp.importMethod,
			ImportHint:   sp.importHint,
		})
	}
	return found
}

func sqlEscapeLiteral(s string) string {
	return strings.ReplaceAll(s, "'", "''")
}

// upsertMacV2rayNSubscription updates or inserts the SmartRealm subscription into macOS v2rayN's guiNDB.db.
func upsertMacV2rayNSubscription(subURL, name string) (bool, error) {
	if runtime.GOOS != "darwin" {
		return false, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return false, err
	}
	dbPath := filepath.Join(home, "Library", "Application Support", "v2rayN", "guiConfigs", "guiNDB.db")
	if _, err := os.Stat(dbPath); err != nil {
		return false, nil
	}
	if _, err := exec.LookPath("sqlite3"); err != nil {
		return false, nil
	}
	remarks := strings.TrimSpace(name)
	if remarks == "" {
		remarks = "SmartRealm"
	}
	safeURL := sqlEscapeLiteral(subURL)
	safeRemarks := sqlEscapeLiteral(remarks)

	// Check if a SmartRealm subscription row already exists
	checkSQL := "SELECT Id FROM SubItem WHERE Remarks LIKE 'SmartRealm%' OR Url LIKE '%smartrealm%' LIMIT 1;"
	out, err := exec.Command("sqlite3", dbPath, checkSQL).Output()
	if err != nil {
		return false, err
	}
	existingID := strings.TrimSpace(string(out))
	nowUnix := time.Now().Unix()
	if existingID != "" {
		updSQL := fmt.Sprintf("UPDATE SubItem SET Url='%s', Remarks='%s', Enabled=1, UpdateTime=%d WHERE Id='%s';",
			safeURL, safeRemarks, nowUnix, sqlEscapeLiteral(existingID))
		if out2, err := exec.Command("sqlite3", dbPath, updSQL).CombinedOutput(); err != nil {
			return false, fmt.Errorf("sqlite3 update failed: %s (%w)", strings.TrimSpace(string(out2)), err)
		}
		log.Printf("import-app: updated v2rayN SubItem id=%s (%s)", existingID, remarks)
		return true, nil
	}

	newID := fmt.Sprintf("%d%06d", time.Now().UnixNano()/1000, rand.Intn(1000000))
	insSQL := fmt.Sprintf(
		"INSERT INTO SubItem (Id, Remarks, Url, MoreUrl, Enabled, UserAgent, Sort, Filter, AutoUpdateInterval, UpdateTime, ConvertTarget, PrevProfile, NextProfile, PreSocksPort, Memo, RequestHeaders, CustomCoreType, PreResolver, SubItemType) VALUES ('%s', '%s', '%s', '', 1, '', 0, '', 0, %d, '', '', '', 0, 'SmartRealm Auto Import', '', 0, '', 0);",
		sqlEscapeLiteral(newID), safeRemarks, safeURL, nowUnix,
	)
	if out2, err := exec.Command("sqlite3", dbPath, insSQL).CombinedOutput(); err != nil {
		return false, fmt.Errorf("sqlite3 insert failed: %s (%w)", strings.TrimSpace(string(out2)), err)
	}
	log.Printf("import-app: inserted v2rayN SubItem id=%s (%s)", newID, remarks)
	return true, nil
}

func openNativeScheme(uri string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", uri).Start()
	case "windows":
		cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", uri)
		hideSubprocessWindow(cmd)
		return cmd.Start()
	default:
		return exec.Command("xdg-open", uri).Start()
	}
}

func importSubscriptionToLocalApp(ctx context.Context, appID, subURL, name string, apiBase, secret string, coreMgr *CoreManager) (string, error) {
	appID = strings.TrimSpace(strings.ToLower(appID))
	subURL = strings.TrimSpace(subURL)
	name = strings.TrimSpace(name)
	if name == "" {
		name = "SmartRealm"
	}
	if !strings.HasPrefix(subURL, "http://") && !strings.HasPrefix(subURL, "https://") {
		return "", errors.New("无效的订阅链接")
	}

	switch appID {
	case "builtin":
		if coreMgr == nil {
			return "", errors.New("内置内核未初始化")
		}
		if coreMgr.IsRunning() {
			if err := coreMgr.ReloadSubscription(ctx, subURL); err != nil {
				return "", err
			}
			return "已同步并热重载 SmartRealm 内置内核", nil
		}
		if err := coreMgr.SyncSubscription(ctx, subURL); err != nil {
			return "", err
		}
		if err := coreMgr.Start(ctx); err != nil {
			return "", err
		}
		return "已导入订阅并自动启动 SmartRealm 内置内核", nil

	case "v2rayn":
		dbUpdated, dbErr := upsertMacV2rayNSubscription(subURL, name)
		if dbErr != nil {
			log.Printf("import-app: v2rayN db update warning: %v", dbErr)
		}
		reloaded := false
		if apiBase != "" && (coreMgr == nil || !coreMgr.IsRunning()) {
			if err := refreshLocalSubscription(ctx, apiBase, secret, subURL); err == nil {
				reloaded = true
			} else {
				log.Printf("import-app: v2rayN hot-reload warning: %v", err)
			}
		}
		if reloaded && dbUpdated {
			return "已写入 v2rayN 订阅分组并秒级热重载生效", nil
		}
		if reloaded {
			return "已直接热重载运行中的 v2rayN 内核配置", nil
		}
		if dbUpdated {
			if runtime.GOOS == "darwin" {
				_ = exec.Command("open", "-a", "v2rayN").Start()
			}
			return "已写入 v2rayN 订阅分组并拉起应用，在 v2rayN 点一次更新订阅即可", nil
		}
		// Fallback: bring v2rayN to front
		if runtime.GOOS == "darwin" {
			_ = exec.Command("open", "-a", "v2rayN").Start()
		}
		return "", errors.New("未检测到运行中的 v2rayN 内核，请先打开 v2rayN 或改用内置内核")

	case "clash-verge", "mihomo-party", "clashx":
		uri := fmt.Sprintf("clash://install-config?url=%s&name=%s", url.QueryEscape(subURL), url.QueryEscape(name))
		if err := openNativeScheme(uri); err != nil {
			return "", fmt.Errorf("拉起客户端失败: %w", err)
		}
		return "已拉起客户端并触发一键导入", nil

	case "flclash":
		uri := fmt.Sprintf("flclash://install-config?url=%s&name=%s", url.QueryEscape(subURL), url.QueryEscape(name))
		if err := openNativeScheme(uri); err != nil {
			return "", fmt.Errorf("拉起 FlClash 失败: %w", err)
		}
		return "已拉起 FlClash 并触发一键导入", nil

	case "stash":
		uri := fmt.Sprintf("stash://install-config?url=%s&name=%s", url.QueryEscape(subURL), url.QueryEscape(name))
		if err := openNativeScheme(uri); err != nil {
			return "", fmt.Errorf("拉起 Stash 失败: %w", err)
		}
		return "已拉起 Stash 并触发一键导入", nil

	case "surge":
		uri := fmt.Sprintf("surge:///install-config?url=%s", url.QueryEscape(subURL))
		if err := openNativeScheme(uri); err != nil {
			return "", fmt.Errorf("拉起 Surge 失败: %w", err)
		}
		return "已拉起 Surge 并触发一键导入", nil

	default:
		return "", fmt.Errorf("暂不支持直接导入到 %s", appID)
	}
}
