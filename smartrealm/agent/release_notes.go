package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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

	remoteNotesMu        sync.Mutex
	remoteNotesList      []releaseNoteEntry
	remoteNotesFetchedAt time.Time
	remoteNotesSource    string
)

const (
	releaseNotesCacheTTL = 5 * time.Minute
	maxReleaseNotesBytes = 512 << 10 // 512 KiB hard cap
)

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
		return nil, "", errors.New("未配置发布服务器")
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
				return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, urlStr)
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
			lastErr = err
			continue
		}
		parsed, err := parseReleaseNotesJSON(notesRaw)
		if err != nil {
			lastErr = err
			continue
		}
		return parsed, srcHost, nil
	}
	if lastErr == nil {
		lastErr = errors.New("无法获取签名发版说明")
	}
	return nil, "", lastErr
}

// getReleaseNotesSnapshot returns merged release notes (verified signed remote + embedded fallback).
func getReleaseNotesSnapshot(ctx context.Context, server string, forceRefresh bool) ([]releaseNoteEntry, string) {
	embedded := getEmbeddedReleaseNotes()

	remoteNotesMu.Lock()
	cached := append([]releaseNoteEntry(nil), remoteNotesList...)
	fetchedAt := remoteNotesFetchedAt
	cachedSrc := remoteNotesSource
	remoteNotesMu.Unlock()

	if !forceRefresh && len(cached) > 0 && time.Since(fetchedAt) < releaseNotesCacheTTL {
		return mergeReleaseNotes(cached, embedded), cachedSrc
	}

	origins := releaseDownloadOrigins(server)
	if len(origins) == 0 {
		return embedded, "embedded"
	}

	fctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	fresh, srcHost, err := fetchSignedReleaseNotesFromOrigins(fctx, origins, releaseVerifyPubKeyHex)
	if err == nil && len(fresh) > 0 {
		src := "signed-remote"
		if srcHost != "" {
			src = "signed-remote:" + srcHost
		}
		remoteNotesMu.Lock()
		remoteNotesList = fresh
		remoteNotesFetchedAt = time.Now()
		remoteNotesSource = src
		remoteNotesMu.Unlock()
		return mergeReleaseNotes(fresh, embedded), src
	}

	if len(cached) > 0 {
		return mergeReleaseNotes(cached, embedded), cachedSrc
	}
	return embedded, "embedded"
}
