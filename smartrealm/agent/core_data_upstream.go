package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// 与 ops/fetch-core.sh 取相同的上游发布。只在用户主动对比时读取元数据，
// 不向上游发送本机版本，不把未签名的结果作为下载地址或安装依据。
const geoReleaseURL = "https://api.github.com/repos/MetaCubeX/meta-rules-dat/releases/latest"

type geoComparison struct {
	GeoSite string `json:"geoSite"`
	GeoIP   string `json:"geoIP"`
}

func (m *CoreManager) compareDataUpstream(ctx context.Context) (geoComparison, error) {
	client := &http.Client{Timeout: 12 * time.Second}
	return m.compareGeoRelease(ctx, client, geoReleaseURL)
}

func (m *CoreManager) compareGeoRelease(ctx context.Context, client *http.Client, url string) (geoComparison, error) {
	var result geoComparison
	raw, err := fetchCoreFile(ctx, client, url, 1<<20)
	if err != nil {
		return result, fmt.Errorf("无法读取 GitHub 上游发布信息：%w", err)
	}
	var release struct {
		Assets []struct {
			Name   string `json:"name"`
			Digest string `json:"digest"`
		} `json:"assets"`
	}
	if err := json.Unmarshal(raw, &release); err != nil {
		return result, errors.New("无法识别 GitHub 上游发布信息")
	}
	// 上游发布原文件，安装记录的 Gz 是重新压缩后的校验值，必须用 Raw 对比。
	digests := make(map[string]string)
	for _, a := range release.Assets {
		sum, ok := strings.CutPrefix(a.Digest, "sha256:")
		if b, err := hex.DecodeString(sum); ok && err == nil && len(b) == sha256.Size {
			digests[a.Name] = sum
		}
	}
	compare := func(asset coreAsset) string {
		want := digests[strings.TrimSuffix(strings.ToLower(asset.name), ".gz")]
		rec, ok := readCoreRecord(asset.installRecord())
		if !ok || want == "" {
			return "unknown"
		}
		if strings.EqualFold(rec.Raw, want) {
			return "same"
		}
		return "different"
	}
	assets := m.dataAssets()
	result.GeoSite, result.GeoIP = compare(assets[0]), compare(assets[1])
	return result, nil
}
