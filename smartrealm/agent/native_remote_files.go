package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

const (
	maxRemoteUploadBytes     = 512 << 20 // 512 MiB per file transfer
	maxRemoteListEntries     = 500
	maxRemoteMultipartParts  = 32
	maxConcurrentFileUploads = 3
)

var remoteUploadSem = make(chan struct{}, maxConcurrentFileUploads)

type remoteFileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"`
}

func remoteUserHomeDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("无法定位本机用户主目录")
	}
	if resolved, rerr := filepath.EvalSymlinks(home); rerr == nil && resolved != "" {
		home = resolved
	}
	return filepath.Clean(home), nil
}

func isUNCPath(p string) bool {
	return strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "//")
}

func isPathWithinRoot(root, target string) bool {
	if isUNCPath(target) {
		return false
	}
	rootClean := filepath.Clean(root)
	targetClean := filepath.Clean(target)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		if !strings.EqualFold(filepath.VolumeName(rootClean), filepath.VolumeName(targetClean)) {
			return false
		}
		if strings.EqualFold(rootClean, targetClean) {
			return true
		}
		rel, err := filepath.Rel(strings.ToLower(rootClean), strings.ToLower(targetClean))
		if err != nil {
			return false
		}
		return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
	}
	if rootClean == targetClean {
		return true
	}
	rel, err := filepath.Rel(rootClean, targetClean)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func hasHiddenSegment(rel string) bool {
	if rel == "" || rel == "." {
		return false
	}
	for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
		if seg == "" || seg == "." {
			continue
		}
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

// isSameOriginMutatingRequest enforces exact host:port origin equality on mutating HTTP endpoints
// so another service on 127.0.0.1:<otherPort> cannot CSRF via port-agnostic cookies.
func isSameOriginMutatingRequest(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" {
			return false
		}
		if !strings.EqualFold(u.Host, r.Host) {
			return false
		}
	}
	sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if sfs != "" && sfs != "same-origin" && sfs != "none" {
		return false
	}
	return true
}

func resolveRemoteSafeDir(home, rawDir string) (dirPath string, relPath string, dirLabel string, err error) {
	desktop := filepath.Join(home, "Desktop")
	downloads := filepath.Join(home, "Downloads")

	trimmed := strings.TrimSpace(rawDir)
	lower := strings.ToLower(trimmed)
	var candidate string
	switch lower {
	case "", "desktop":
		if st, serr := os.Stat(desktop); serr == nil && st.IsDir() {
			candidate = desktop
			dirLabel = "桌面"
		} else if st, serr := os.Stat(downloads); serr == nil && st.IsDir() {
			candidate = downloads
			dirLabel = "下载"
		} else {
			candidate = home
			dirLabel = "主目录"
		}
	case "downloads":
		if st, serr := os.Stat(downloads); serr == nil && st.IsDir() {
			candidate = downloads
			dirLabel = "下载"
		} else {
			candidate = home
			dirLabel = "主目录"
		}
	case "home":
		candidate = home
		dirLabel = "主目录"
	default:
		if isUNCPath(trimmed) {
			return "", "", "", errors.New("禁止访问网络共享或用户主目录以外的路径")
		}
		if !filepath.IsAbs(trimmed) {
			candidate = filepath.Join(home, trimmed)
		} else {
			candidate = filepath.Clean(trimmed)
		}
	}

	// Lexical boundary check BEFORE any filesystem or EvalSymlinks syscall (prevents Windows UNC/SMB leak & oracle)
	if !isPathWithinRoot(home, candidate) {
		return "", "", "", errors.New("禁止访问用户主目录以外的路径")
	}
	lexRel, rerr := filepath.Rel(home, candidate)
	if rerr != nil || hasHiddenSegment(lexRel) {
		return "", "", "", errors.New("禁止访问隐藏目录")
	}

	resolved, rerr := filepath.EvalSymlinks(candidate)
	if rerr != nil {
		return "", "", "", errors.New("目标目录不存在或无权限访问")
	}
	resolved = filepath.Clean(resolved)
	if !isPathWithinRoot(home, resolved) {
		return "", "", "", errors.New("禁止访问用户主目录以外的路径")
	}
	rel, rerr := filepath.Rel(home, resolved)
	if rerr != nil || hasHiddenSegment(rel) {
		return "", "", "", errors.New("禁止访问隐藏目录")
	}
	st, serr := os.Stat(resolved)
	if serr != nil || !st.IsDir() {
		return "", "", "", errors.New("目标路径不是有效目录")
	}
	if dirLabel == "" {
		if strings.EqualFold(resolved, filepath.Clean(desktop)) {
			dirLabel = "桌面"
		} else if strings.EqualFold(resolved, filepath.Clean(downloads)) {
			dirLabel = "下载"
		} else if strings.EqualFold(resolved, home) {
			dirLabel = "主目录"
		} else {
			dirLabel = filepath.Base(resolved)
		}
	}
	return resolved, rel, dirLabel, nil
}

func isWindowsReservedFilename(name string) bool {
	base := name
	if dot := strings.IndexByte(base, '.'); dot >= 0 {
		base = base[:dot]
	}
	switch strings.ToUpper(strings.TrimSpace(base)) {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return true
	}
	return false
}

func sanitizeRemoteFilename(raw string) string {
	// Normalize both POSIX and Windows separators before taking Base
	norm := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if idx := strings.LastIndexByte(norm, '/'); idx >= 0 {
		norm = norm[idx+1:]
	}
	var b strings.Builder
	for _, r := range norm {
		if r < 32 || r == 127 {
			continue
		}
		switch r {
		case '<', '>', ':', '"', '/', '\\', '|', '?', '*':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	clean := strings.TrimSpace(strings.Trim(b.String(), ". "))
	if clean == "" || clean == "." || clean == ".." {
		return "transferred-file"
	}
	if isWindowsReservedFilename(clean) {
		clean = "_" + clean
	}
	runes := []rune(clean)
	if len(runes) > 160 {
		ext := filepath.Ext(clean)
		extRunes := []rune(ext)
		if len(extRunes) > 20 {
			ext = ""
			extRunes = nil
		}
		stemMax := 160 - len(extRunes)
		if stemMax < 1 {
			stemMax = 1
		}
		clean = string(runes[:stemMax]) + ext
	}
	return clean
}

// asciiQuotedFilename returns a pure printable-ASCII filename safe for RFC 6266 filename="..." fallback.
func asciiQuotedFilename(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r >= 0x20 && r <= 0x7E && r != '"' && r != '\\' && r != ';' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "download"
	}
	return out
}

// encodeRFC5987Value encodes UTF-8 bytes strictly according to RFC 5987 attr-char.
func encodeRFC5987Value(s string) string {
	const hexChars = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAttr := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '!' || c == '#' || c == '$' || c == '&' || c == '+' || c == '-' || c == '.' ||
			c == '^' || c == '_' || c == '`' || c == '|' || c == '~'
		if isAttr {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexChars[c>>4])
			b.WriteByte(hexChars[c&0x0F])
		}
	}
	return b.String()
}

// commitUploadedTempFile atomically publishes tmpPath to an unused filename inside destDir without overwriting
// any existing file even under concurrent uploads (uses os.Link + fallback O_CREATE|O_EXCL copy).
func commitUploadedTempFile(tmpPath, destDir, safeName string) (string, string, error) {
	ext := filepath.Ext(safeName)
	stem := strings.TrimSuffix(safeName, ext)

	tryPlace := func(name string) (string, bool, error) {
		dest := filepath.Join(destDir, name)
		err := os.Link(tmpPath, dest)
		if err == nil {
			_ = os.Remove(tmpPath)
			return dest, true, nil
		}
		if os.IsExist(err) {
			return "", false, nil
		}
		// Some filesystems (e.g. FAT32/exFAT) disallow hard links — fall back to O_CREATE|O_EXCL copy
		dstFile, cerr := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if cerr != nil {
			if os.IsExist(cerr) {
				return "", false, nil
			}
			return "", false, cerr
		}
		srcFile, oerr := os.Open(tmpPath)
		if oerr != nil {
			_ = dstFile.Close()
			_ = os.Remove(dest)
			return "", false, oerr
		}
		_, copyErr := io.Copy(dstFile, srcFile)
		_ = srcFile.Close()
		closeErr := dstFile.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(dest)
			if copyErr != nil {
				return "", false, copyErr
			}
			return "", false, closeErr
		}
		_ = os.Remove(tmpPath)
		return dest, true, nil
	}

	if dest, ok, err := tryPlace(safeName); err != nil {
		return "", "", err
	} else if ok {
		return dest, safeName, nil
	}
	for i := 1; i <= 999; i++ {
		alt := fmt.Sprintf("%s (%d)%s", stem, i, ext)
		if dest, ok, err := tryPlace(alt); err != nil {
			return "", "", err
		} else if ok {
			return dest, alt, nil
		}
	}
	for i := 0; i < 8; i++ {
		alt := fmt.Sprintf("%s-%s%s", stem, randomHexToken(4), ext)
		if dest, ok, err := tryPlace(alt); err != nil {
			return "", "", err
		} else if ok {
			return dest, alt, nil
		}
	}
	return "", "", errors.New("目标目录存在过多同名文件")
}

func (h *nativeRemoteHost) handleFileUpload(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !isSameOriginMutatingRequest(r) {
		writeRemoteJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "跨源上传请求被拒绝"})
		return
	}

	// Bound concurrent uploads so disk & memory cannot be exhausted
	select {
	case remoteUploadSem <- struct{}{}:
		defer func() { <-remoteUploadSem }()
	default:
		writeRemoteJSON(w, http.StatusTooManyRequests, map[string]any{"ok": false, "error": "当前同时传输文件过多，请稍候重试"})
		return
	}

	home, err := remoteUserHomeDir()
	if err != nil {
		writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	destDir, _, dirLabel, err := resolveRemoteSafeDir(home, r.URL.Query().Get("dir"))
	if err != nil {
		writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxRemoteUploadBytes+(2<<20))

	var src io.Reader
	var closePart func()
	var rawName string
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "multipart/form-data") {
		mr, merr := r.MultipartReader()
		if merr != nil {
			writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "无效的文件上传表单"})
			return
		}
		for seen := 0; seen < maxRemoteMultipartParts; seen++ {
			part, perr := mr.NextPart()
			if perr == io.EOF {
				break
			}
			if perr != nil {
				writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "读取上传流失败"})
				return
			}
			if part.FormName() == "file" || part.FileName() != "" {
				rawName = part.FileName()
				src = part
				closePart = func() { _ = part.Close() }
				break
			}
			_ = part.Close()
		}
		if closePart != nil {
			defer closePart()
		}
		if src == nil {
			writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "未包含上传文件"})
			return
		}
	} else {
		rawName = r.URL.Query().Get("name")
		if rawName == "" {
			if hdr := r.Header.Get("X-Filename"); hdr != "" {
				if dec, derr := url.QueryUnescape(hdr); derr == nil {
					rawName = dec
				} else {
					rawName = hdr
				}
			}
		}
		src = r.Body
	}

	safeName := sanitizeRemoteFilename(rawName)
	tmpFile, err := os.CreateTemp(destDir, ".sr-upload-*.tmp")
	if err != nil {
		writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "无法写入目标目录：" + err.Error()})
		return
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	written, copyErr := io.Copy(tmpFile, io.LimitReader(src, maxRemoteUploadBytes+1))
	if copyErr != nil {
		writeRemoteJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "文件上传中断或超过 512MB 限制"})
		return
	}
	if written > maxRemoteUploadBytes {
		writeRemoteJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "单个文件不能超过 512MB"})
		return
	}
	if err := tmpFile.Close(); err != nil {
		writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "保存文件失败"})
		return
	}

	destPath, finalName, err := commitUploadedTempFile(tmpPath, destDir, safeName)
	if err != nil {
		writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "保存文件失败：" + err.Error()})
		return
	}
	cleanupTmp = false

	log.Printf("native-remote: received file upload %q (%d bytes) -> %s", finalName, written, destPath)
	writeRemoteJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"name":     finalName,
		"path":     destPath,
		"size":     written,
		"dir":      destDir,
		"dirLabel": dirLabel,
	})
}

func (h *nativeRemoteHost) handleFileList(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	home, err := remoteUserHomeDir()
	if err != nil {
		writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	dirPath, _, dirLabel, err := resolveRemoteSafeDir(home, r.URL.Query().Get("dir"))
	if err != nil {
		writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	dirEntries, err := os.ReadDir(dirPath)
	if err != nil {
		writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "读取目录失败"})
		return
	}

	entries := make([]remoteFileEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		info, ierr := de.Info()
		if ierr != nil {
			continue
		}
		full := filepath.Join(dirPath, name)
		// Skip symlinks pointing outside user home or into hidden dot-directories (e.g. .ssh)
		if info.Mode()&os.ModeSymlink != 0 {
			resolved, rerr := filepath.EvalSymlinks(full)
			if rerr != nil || !isPathWithinRoot(home, resolved) {
				continue
			}
			rel, relErr := filepath.Rel(home, resolved)
			if relErr != nil || hasHiddenSegment(rel) {
				continue
			}
			if st, serr := os.Stat(resolved); serr == nil {
				info = st
			}
		}
		entries = append(entries, remoteFileEntry{
			Name:    name,
			Path:    full,
			IsDir:   info.IsDir(),
			Size:    info.Size(),
			ModTime: info.ModTime().Unix(),
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		if entries[i].ModTime != entries[j].ModTime {
			return entries[i].ModTime > entries[j].ModTime
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	if len(entries) > maxRemoteListEntries {
		entries = entries[:maxRemoteListEntries]
	}

	parent := ""
	if !strings.EqualFold(dirPath, home) {
		p := filepath.Dir(dirPath)
		if isPathWithinRoot(home, p) {
			parent = p
		}
	}
	desktop := filepath.Join(home, "Desktop")
	downloads := filepath.Join(home, "Downloads")
	if st, serr := os.Stat(desktop); serr != nil || !st.IsDir() {
		desktop = ""
	}
	if st, serr := os.Stat(downloads); serr != nil || !st.IsDir() {
		downloads = ""
	}

	writeRemoteJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"dir":       dirPath,
		"dirLabel":  dirLabel,
		"home":      home,
		"desktop":   desktop,
		"downloads": downloads,
		"parent":    parent,
		"entries":   entries,
	})
}

func (h *nativeRemoteHost) handleFileDownload(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	home, err := remoteUserHomeDir()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if rawPath == "" || isUNCPath(rawPath) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	candidate := rawPath
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(home, candidate)
	}
	candidate = filepath.Clean(candidate)

	// Lexical boundary + dotfile check BEFORE any filesystem or symlink syscall
	if !isPathWithinRoot(home, candidate) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	lexRel, err := filepath.Rel(home, candidate)
	if err != nil || hasHiddenSegment(lexRel) {
		w.WriteHeader(http.StatusForbidden)
		return
	}

	resolved, err := filepath.EvalSymlinks(candidate)
	if err != nil || !isPathWithinRoot(home, resolved) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	rel, err := filepath.Rel(home, resolved)
	if err != nil || rel == "." || hasHiddenSegment(rel) {
		w.WriteHeader(http.StatusForbidden)
		return
	}

	// Open via os.OpenRoot(home) so the kernel enforces root confinement atomically (no symlink TOCTOU)
	root, err := os.OpenRoot(home)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	defer root.Close()

	f, err := root.Open(rel)
	if err != nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	defer f.Close()

	// Stat the opened file descriptor directly (never re-stat path)
	st, err := f.Stat()
	if err != nil || st.IsDir() || !st.Mode().IsRegular() {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	base := filepath.Base(resolved)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, asciiQuotedFilename(base), encodeRFC5987Value(base)))
	http.ServeContent(w, r, base, st.ModTime(), f)
}

func writeRemoteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
