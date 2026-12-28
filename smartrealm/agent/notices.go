package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
)

type trayNoticeItem struct {
	ID        int64  `json:"id"`
	Category  string `json:"category"` // announcement | security | device | update | system
	Level     string `json:"level"`    // info | warn | critical
	Title     string `json:"title"`
	Body      string `json:"body"`
	CreatedAt int64  `json:"createdAt"`
	Read      bool   `json:"read"`
}

var (
	desktopNotifyDisabled atomic.Bool

	noticeMu           sync.Mutex
	noticeItems        []trayNoticeItem
	noticeReadIDs      map[int64]bool
	noticeReadLoaded   bool
	noticeSyncedOnce   bool
	noticeLastAlertID  int64
)

func setDesktopNotifyEnabled(enabled bool) {
	desktopNotifyDisabled.Store(!enabled)
}

func isDesktopNotifyEnabled() bool {
	return !desktopNotifyDisabled.Load()
}

func noticeReadStatePath() string {
	return filepath.Join(agentDataDir(), "notices_read.json")
}

func loadNoticeReadIDsLocked() {
	if noticeReadLoaded {
		return
	}
	noticeReadLoaded = true
	noticeReadIDs = make(map[int64]bool)
	p := noticeReadStatePath()
	raw, err := os.ReadFile(p)
	if err != nil || len(raw) == 0 {
		return
	}
	var ids []int64
	if json.Unmarshal(raw, &ids) == nil {
		for _, id := range ids {
			if id > 0 {
				noticeReadIDs[id] = true
			}
		}
	}
}

func saveNoticeReadIDsLocked() {
	p := noticeReadStatePath()
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	ids := make([]int64, 0, len(noticeReadIDs))
	for id := range noticeReadIDs {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] > ids[j] })
	if len(ids) > 200 {
		ids = ids[:200]
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return
	}
	tmp := p + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, p)
	}
}

func updatePlatformNotices(incoming []trayNoticeItem) {
	var toAlert *trayNoticeItem

	noticeMu.Lock()
	loadNoticeReadIDsLocked()

	cleaned := make([]trayNoticeItem, 0, len(incoming))
	for _, it := range incoming {
		if it.ID <= 0 || strings.TrimSpace(it.Title) == "" {
			continue
		}
		if noticeReadIDs[it.ID] {
			it.Read = true
		} else if it.Read {
			noticeReadIDs[it.ID] = true
		}
		cleaned = append(cleaned, it)
	}
	sort.Slice(cleaned, func(i, j int) bool {
		if cleaned[i].CreatedAt != cleaned[j].CreatedAt {
			return cleaned[i].CreatedAt > cleaned[j].CreatedAt
		}
		return cleaned[i].ID > cleaned[j].ID
	})
	noticeItems = cleaned

	if len(cleaned) > 0 {
		newest := cleaned[0]
		if !noticeSyncedOnce {
			noticeSyncedOnce = true
			noticeLastAlertID = newest.ID
		} else if newest.ID > noticeLastAlertID && !newest.Read {
			noticeLastAlertID = newest.ID
			cp := newest
			toAlert = &cp
		}
	} else {
		noticeSyncedOnce = true
	}
	noticeMu.Unlock()

	if toAlert != nil {
		prefix := "灵域公告"
		if toAlert.Category == "security" {
			prefix = "灵域安全提醒"
		}
		body := strings.TrimSpace(toAlert.Body)
		if body == "" {
			body = toAlert.Title
		}
		go notifyOS(prefix+" · "+toAlert.Title, body)
	}
}

func snapshotPlatformNotices() ([]trayNoticeItem, int) {
	noticeMu.Lock()
	defer noticeMu.Unlock()
	loadNoticeReadIDsLocked()
	out := make([]trayNoticeItem, len(noticeItems))
	unread := 0
	for i, it := range noticeItems {
		if noticeReadIDs[it.ID] {
			it.Read = true
		}
		if !it.Read {
			unread++
		}
		out[i] = it
	}
	return out, unread
}

func markPlatformNoticeRead(id int64) {
	noticeMu.Lock()
	defer noticeMu.Unlock()
	loadNoticeReadIDsLocked()
	if id <= 0 {
		for i := range noticeItems {
			noticeItems[i].Read = true
			noticeReadIDs[noticeItems[i].ID] = true
		}
	} else {
		noticeReadIDs[id] = true
		for i := range noticeItems {
			if noticeItems[i].ID == id {
				noticeItems[i].Read = true
			}
		}
	}
	saveNoticeReadIDsLocked()
}
