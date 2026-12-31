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
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	coreManifestName = "SHA256SUMS.txt"
	coreReleaseName  = "core-release.txt" // written by smartrealm/ops/sign-core.sh
	coreSerialName   = "core-serial"
	coreMaxGzBytes   = 64 << 20
	coreMaxRawBytes  = 96 << 20
)

// coreReleasePubKeyHex is the offline release key; a variable only so tests can sign their own manifests.
var coreReleasePubKeyHex = releaseVerifyPubKeyHex

var coreReleasePattern = regexp.MustCompile(`^cloudrealm-core-v1 serial=([0-9]{1,15}) manifest=([0-9a-f]{64})\n?$`)

// signedCoreManifest is a core SHA256SUMS.txt named by an offline-signed core-release.txt.
type signedCoreManifest struct {
	base string
	// mirrors 是其余镜像。文件从 base 下载失败（断线、被截断、内容不符）时依次换用；
	// 不管从哪个镜像下载，内容都按签名清单里的 SHA-256 校验，镜像本身无法替换文件。
	mirrors []string
	sums    []byte
	serial  int64
}

func coreUpdateBases(origins []string) []string {
	bases := make([]string, 0, len(origins))
	for _, origin := range origins {
		bases = append(bases, origin+"/agent/core/")
	}
	return bases
}

func (m *CoreManager) coreDownloadBases() []string {
	// 本地模式首次装机和自动恢复只用随包文件。Windows 管理员助手仅在用户主动授权安装
	// 或重新开启 TUN 同步已选版本时取签名清单，不能直接信任用户目录里的程序。
	if m.cfg.LocalOnly && m.helperHome == "" {
		return bundledCoreDirs()
	}
	return append(coreUpdateBases(m.cfg.updateOrigins()), bundledCoreDirs()...)
}

func fetchCoreFile(ctx context.Context, client *http.Client, url string, maxBytes int64) ([]byte, error) {
	if raw, ok, err := readBundledCoreFile(url, maxBytes); ok {
		return raw, err
	}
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

// fetchSignedCoreManifest returns the first mirror whose manifest is covered by a valid release signature.
// A server or CDN alone can therefore never choose which engine binary gets installed, and a release older than
// minSerial is refused although its signature is still valid.
func fetchSignedCoreManifest(ctx context.Context, client *http.Client, bases []string, minSerial int64) (*signedCoreManifest, error) {
	lastErr := errors.New("本机没有代理内核，请使用自带内核的安装包")
	for i, b := range bases {
		sm, err := fetchCoreManifestFrom(ctx, client, b, minSerial)
		if err == nil {
			for j, other := range bases {
				if j != i {
					sm.mirrors = append(sm.mirrors, other)
				}
			}
			return sm, nil
		}
		lastErr = fmt.Errorf("%w (%s)", err, b)
		log.Printf("core: %v", lastErr)
	}
	return nil, lastErr
}

func fetchCoreManifestFrom(ctx context.Context, client *http.Client, base string, minSerial int64) (*signedCoreManifest, error) {
	release, err := fetchCoreFile(ctx, client, base+coreReleaseName, 4096)
	if err != nil {
		return nil, fmt.Errorf("下载内核发布信息失败: %w", err)
	}
	sig, err := fetchCoreFile(ctx, client, base+coreReleaseName+".sig", 4096)
	if err != nil {
		return nil, fmt.Errorf("下载内核发布签名失败: %w", err)
	}
	if err := verifyReleaseSignatureWithPubKey(coreReleasePubKeyHex, release, string(sig)); err != nil {
		return nil, fmt.Errorf("内核发布签名校验失败，已拒绝安装: %w", err)
	}
	m := coreReleasePattern.FindSubmatch(release)
	if m == nil {
		return nil, errors.New("内核发布信息格式错误")
	}
	serial, err := strconv.ParseInt(string(m[1]), 10, 64)
	if err != nil {
		return nil, fmt.Errorf("内核发布信息格式错误: %w", err)
	}
	if serial < minSerial {
		return nil, errors.New("服务器提供的内核比本机见过的版本旧，已拒绝安装")
	}
	sums, err := fetchCoreFile(ctx, client, base+coreManifestName, 64*1024)
	if err != nil {
		return nil, fmt.Errorf("下载内核校验清单失败: %w", err)
	}
	if h := sha256.Sum256(sums); hex.EncodeToString(h[:]) != string(m[2]) {
		return nil, errors.New("内核校验清单与发布信息不一致，已拒绝安装")
	}
	return &signedCoreManifest{base: base, sums: sums, serial: serial}, nil
}

// fetchCoreManifest is fetchSignedCoreManifest for this installation: it remembers the highest serial seen.
func (m *CoreManager) fetchCoreManifest(ctx context.Context, client *http.Client) (*signedCoreManifest, error) {
	return m.fetchCoreManifestFromBases(ctx, client, m.coreDownloadBases())
}

func (m *CoreManager) fetchCoreManifestFromBases(ctx context.Context, client *http.Client, bases []string) (*signedCoreManifest, error) {
	path := filepath.Join(m.ownFilesDir(), coreSerialName)
	var seen int64
	if raw, err := os.ReadFile(path); err == nil {
		seen, _ = strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	}
	sm, err := fetchSignedCoreManifest(ctx, client, bases, seen)
	if err != nil {
		return nil, err
	}
	if sm.serial > seen {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		if err := writeCoreFileAtomic(path, []byte(strconv.FormatInt(sm.serial, 10)+"\n"), 0o600); err != nil {
			return nil, fmt.Errorf("记录内核版本序号失败: %w", err)
		}
	}
	return sm, nil
}

// assetSum returns the SHA-256 the signed manifest gives for one .gz asset.
func (sm *signedCoreManifest) assetSum(asset string) (string, error) {
	expected := ""
	for _, line := range strings.Split(string(sm.sums), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && strings.TrimPrefix(strings.TrimPrefix(fields[1], "*"), "./") == asset {
			expected = strings.ToLower(fields[0])
			break
		}
	}
	if len(expected) != sha256.Size*2 {
		return "", fmt.Errorf("校验清单中缺少 %s", asset)
	}
	return expected, nil
}

// fetchAsset downloads one .gz asset, checks it against the signed manifest and returns the raw content.
// 先从提供清单的镜像下载，失败再依次换其他镜像；用户主动取消时不再换。
func (sm *signedCoreManifest) fetchAsset(ctx context.Context, client *http.Client, asset string) ([]byte, error) {
	expected, err := sm.assetSum(asset)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for _, base := range append([]string{sm.base}, sm.mirrors...) {
		raw, err := fetchAssetFrom(ctx, client, base, asset, expected)
		if err == nil {
			return raw, nil
		}
		lastErr = err
		log.Printf("core: %v (%s)", err, base)
		if ctx.Err() != nil {
			break
		}
	}
	return nil, lastErr
}

func fetchAssetFrom(ctx context.Context, client *http.Client, base, asset, expected string) ([]byte, error) {
	log.Printf("core: downloading %s%s ...", base, asset)
	gz, err := fetchCoreFile(ctx, client, base+asset, coreMaxGzBytes)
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
	sm, err := m.fetchCoreManifest(ctx, client)
	if err != nil {
		return nil, err
	}
	return sm.fetchAsset(ctx, client, m.coreAssetName())
}
