package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

const (
	coreManifestName    = "SHA256SUMS.txt"
	coreManifestSigName = "SHA256SUMS.txt.sig"
	coreMaxGzBytes      = 64 << 20
	coreMaxRawBytes     = 96 << 20
)

// coreReleasePubKeyHex is the offline release key; a variable only so tests can sign their own manifests.
var coreReleasePubKeyHex = releaseVerifyPubKeyHex

// signedCoreManifest is a core SHA256SUMS.txt whose offline Ed25519 signature was verified.
type signedCoreManifest struct {
	base string
	sums []byte
}

func (m *CoreManager) coreDownloadBases() []string {
	bases := make([]string, 0, 2)
	if cn := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/"); cn != "" {
		bases = append(bases, cn+"/agent/core/")
	}
	if sv := strings.TrimRight(strings.TrimSpace(m.cfg.Server), "/"); sv != "" {
		cand := sv + "/agent/core/"
		if len(bases) == 0 || bases[0] != cand {
			bases = append(bases, cand)
		}
	}
	return bases
}

func fetchCoreFile(ctx context.Context, client *http.Client, url string, maxBytes int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > maxBytes || len(body) == 0 {
		return nil, errors.New("文件大小异常")
	}
	return body, nil
}

// fetchSignedCoreManifest returns the first mirror whose manifest carries a valid release signature.
// A server or CDN alone can therefore never choose which engine binary gets installed.
func fetchSignedCoreManifest(ctx context.Context, client *http.Client, bases []string) (*signedCoreManifest, error) {
	lastErr := errors.New("未配置内核下载地址")
	for _, b := range bases {
		log.Printf("core: downloading %s%s ...", b, coreManifestName)
		sums, err := fetchCoreFile(ctx, client, b+coreManifestName, 64*1024)
		if err != nil {
			lastErr = fmt.Errorf("下载内核校验清单失败 (%s): %w", b, err)
			continue
		}
		sig, err := fetchCoreFile(ctx, client, b+coreManifestSigName, 4096)
		if err != nil {
			lastErr = fmt.Errorf("下载内核清单签名失败 (%s): %w", b, err)
			continue
		}
		if err := verifyReleaseSignatureWithPubKey(coreReleasePubKeyHex, sums, string(sig)); err != nil {
			lastErr = fmt.Errorf("内核清单签名校验失败，已拒绝安装 (%s)", b)
			log.Printf("core: %v: %v", lastErr, err)
			continue
		}
		return &signedCoreManifest{base: b, sums: sums}, nil
	}
	return nil, lastErr
}

// fetchAsset downloads one .gz asset, checks it against the signed manifest and returns the raw content.
func (sm *signedCoreManifest) fetchAsset(ctx context.Context, client *http.Client, asset string) ([]byte, error) {
	expected := ""
	for _, line := range strings.Split(string(sm.sums), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && strings.TrimPrefix(strings.TrimPrefix(fields[1], "*"), "./") == asset {
			expected = strings.ToLower(fields[0])
			break
		}
	}
	if len(expected) != sha256.Size*2 {
		return nil, fmt.Errorf("校验清单中缺少 %s", asset)
	}
	log.Printf("core: downloading %s%s ...", sm.base, asset)
	gz, err := fetchCoreFile(ctx, client, sm.base+asset, coreMaxGzBytes)
	if err != nil {
		return nil, fmt.Errorf("下载 %s 失败: %w", asset, err)
	}
	h := sha256.Sum256(gz)
	if actual := hex.EncodeToString(h[:]); actual != expected {
		return nil, fmt.Errorf("%s SHA256 校验失败 (expected %s, got %s)", asset, expected[:12], actual[:12])
	}
	gzr, err := gzip.NewReader(bytes.NewReader(gz))
	if err != nil {
		return nil, fmt.Errorf("解压 %s 失败: %w", asset, err)
	}
	defer gzr.Close()
	raw, err := io.ReadAll(io.LimitReader(gzr, coreMaxRawBytes+1))
	if err != nil {
		return nil, fmt.Errorf("解压 %s 失败: %w", asset, err)
	}
	if len(raw) > coreMaxRawBytes {
		return nil, fmt.Errorf("%s 解压后过大", asset)
	}
	return raw, nil
}

func writeCoreFileAtomic(destPath string, raw []byte, perm os.FileMode) error {
	tmp := destPath + ".tmp"
	_ = os.Remove(tmp)
	if err := os.WriteFile(tmp, raw, perm); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, perm); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, destPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// fetchVerifiedCoreBinary downloads the engine again and re-verifies signature + hash in memory. It is used
// right before granting root, because the copy in the user-writable core dir may have been replaced since.
func (m *CoreManager) fetchVerifiedCoreBinary(ctx context.Context) ([]byte, error) {
	client := directCoreHTTPClient(120 * time.Second)
	sm, err := fetchSignedCoreManifest(ctx, client, m.coreDownloadBases())
	if err != nil {
		return nil, err
	}
	return sm.fetchAsset(ctx, client, m.coreAssetName())
}
