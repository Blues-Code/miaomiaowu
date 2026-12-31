package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

//go:embed releases.json
var embeddedReleaseNotesJSON []byte

type releaseNoteItem struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type releaseNoteEntry struct {
	Version string            `json:"version"`
	Date    string            `json:"date"`
	Title   string            `json:"title"`
	Items   []releaseNoteItem `json:"items"`
}

type releaseNotesManifest struct {
	Schema   int                `json:"schema"`
	Releases []releaseNoteEntry `json:"releases"`
}

var (
	embeddedNotesOnce sync.Once
	embeddedNotesList []releaseNoteEntry
	errNoUpdateSource = errors.New("未配置更新源")
)

const maxReleaseNotesBytes = 512 << 10 // 512 KiB hard cap

func parseReleaseNotesJSON(raw []byte) ([]releaseNoteEntry, error) {
	var m releaseNotesManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	out := make([]releaseNoteEntry, 0, len(m.Releases))
	seen := make(map[string]struct{}, len(m.Releases))
	for _, r := range m.Releases {
		v := strings.TrimSpace(r.Version)
		if v == "" {
			continue
		}
		if !strings.HasPrefix(v, "v") {
			v = "v" + v
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		items := make([]releaseNoteItem, 0, len(r.Items))
		for _, it := range r.Items {
			txt := strings.TrimSpace(it.Text)
			if txt == "" {
				continue
			}
			t := strings.TrimSpace(it.Type)
			if t == "" {
				t = "feat"
			}
			items = append(items, releaseNoteItem{Type: t, Text: txt})
		}
		out = append(out, releaseNoteEntry{
			Version: v,
			Date:    strings.TrimSpace(r.Date),
			Title:   strings.TrimSpace(r.Title),
			Items:   items,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return compareSemver(out[i].Version, out[j].Version) > 0
	})
	return out, nil
}

func getEmbeddedReleaseNotes() []releaseNoteEntry {
	embeddedNotesOnce.Do(func() {
		list, err := parseReleaseNotesJSON(embeddedReleaseNotesJSON)
		if err == nil {
			embeddedNotesList = list
		}
	})
	cp := make([]releaseNoteEntry, len(embeddedNotesList))
	copy(cp, embeddedNotesList)
	return cp
}

func mergeReleaseNotes(remoteList, localList []releaseNoteEntry) []releaseNoteEntry {
	byVer := make(map[string]releaseNoteEntry, len(remoteList)+len(localList))
	for _, r := range localList {
		byVer[r.Version] = r
	}
	// Signed remote notes override embedded entries when present so newer releases & edits appear immediately.
	for _, r := range remoteList {
		byVer[r.Version] = r
	}
	merged := make([]releaseNoteEntry, 0, len(byVer))
	for _, r := range byVer {
		merged = append(merged, r)
	}
	sort.Slice(merged, func(i, j int) bool {
		return compareSemver(merged[i].Version, merged[j].Version) > 0
	})
	return merged
}

func fetchSignedReleaseNotesFromOrigins(ctx context.Context, origins []string, pubKeyHex string) ([]releaseNoteEntry, string, error) {
	if len(origins) == 0 {
		return nil, "", errNoUpdateSource
	}
	var lastErr error
	cnHost := extractHostFromOrigin(cnEntryOrigin)

	for _, origin := range origins {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		base := strings.TrimRight(strings.TrimSpace(origin), "/") + "/agent/"
		srcHost := extractHostFromOrigin(origin)
		var client *http.Client
		if cnHost != "" && strings.EqualFold(srcHost, cnHost) {
			client = directCoreHTTPClient(10 * time.Second)
		} else {
			client = &http.Client{Timeout: 10 * time.Second}
		}

		fetch := func(urlStr string, limit int64) ([]byte, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
			if err != nil {
				return nil, err
			}
			resp, err := client.Do(req)
			if err != nil {
				return nil, err
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return nil, fmt.Errorf("更新源暂不可用（HTTP %d）", resp.StatusCode)
			}
			return io.ReadAll(io.LimitReader(resp.Body, limit))
		}

		sumRaw, err := fetch(base+"SHA256SUMS.txt", 1<<16)
		if err != nil {
			lastErr = err
			continue
		}
		sigRaw, err := fetch(base+"SHA256SUMS.txt.sig", 4096)
		if err != nil {
			lastErr = err
			continue
		}
		notesRaw, err := fetch(base+"release-notes.json", maxReleaseNotesBytes)
		if err != nil {
			lastErr = err
			continue
		}
		if err := verifyReleaseArtifactWithPubKey(pubKeyHex, sumRaw, string(sigRaw), "release-notes.json", notesRaw); err != nil {
			lastErr = releaseError(srcHost, "更新清单校验失败，已拒绝使用", err)
			continue
		}
		parsed, err := parseReleaseNotesJSON(notesRaw)
		if err != nil {
			lastErr = errors.New("更新清单格式无效")
			continue
		}
		if len(parsed) == 0 {
			lastErr = errors.New("更新清单没有版本记录")
			continue
		}
		if _, ok := parseSemverTuple(parsed[0].Version); !ok {
			lastErr = errors.New("更新清单中的版本号无效")
			continue
		}
		return parsed, srcHost, nil
	}
	if lastErr == nil {
		lastErr = errors.New("无法获取签名发版说明")
	}
	return nil, "", lastErr
}

// 每次启动只认当前配置的发布源。检查只信刚刚验签的清单，查看日志则只读内存和内置记录。
type releaseFeed struct {
	origins    []string
	cancelAuto context.CancelFunc // 与 LocalAutoCheck 一起由 CoreManager.mu 保护
	mu         sync.RWMutex
	latest     string
	checkedAt  int64
	notes      []releaseNoteEntry
	source     string
}

func (f *releaseFeed) check(ctx context.Context) (string, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	notes, host, err := fetchSignedReleaseNotesFromOrigins(ctx, f.origins, releaseVerifyPubKeyHex)
	if err != nil {
		var requestErr *url.Error
		if errors.As(err, &requestErr) && ctx.Err() != context.Canceled {
			return "", false, errors.New("无法连接更新源，请检查网络后重试")
		}
		return "", false, err
	}
	latest := notes[0].Version
	f.mu.Lock()
	f.latest, f.checkedAt = latest, time.Now().Unix()
	f.notes, f.source = notes, "signed-remote:"+host
	f.mu.Unlock()
	return latest, compareSemver(latest, "v"+agentVersion) > 0, nil
}

// 已登记设备仍可通过已有心跳收到版本通知，不需要再发一条设备请求。
func (f *releaseFeed) announced(version string) {
	version = strings.TrimSpace(version)
	if _, ok := parseSemverTuple(version); !ok {
		return
	}
	f.mu.Lock()
	f.latest, f.checkedAt = version, time.Now().Unix()
	f.mu.Unlock()
}

func (f *releaseFeed) latestVersion() string {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.latest
}

func (f *releaseFeed) lastChecked() int64 {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.checkedAt
}

func (f *releaseFeed) snapshot() ([]releaseNoteEntry, string) {
	f.mu.RLock()
	notes, source := f.notes, f.source
	f.mu.RUnlock()
	embedded := getEmbeddedReleaseNotes()
	if len(notes) == 0 {
		return embedded, "embedded"
	}
	return mergeReleaseNotes(notes, embedded), source
}
