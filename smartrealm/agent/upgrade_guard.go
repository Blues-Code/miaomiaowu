package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"
)

var agentVersionOutputRe = regexp.MustCompile(`(?m)^smartrealm-agent (v\d+\.\d+\.\d+)\b`)

func normalizeReleaseVersion(v string) string {
	v = strings.TrimSpace(v)
	if v != "" && !strings.HasPrefix(v, "v") {
		v = "v" + v
	}
	return v
}

// probeAgentBinaryVersion asks an ALREADY signature-verified agent binary for its version.
func probeAgentBinaryVersion(ctx context.Context, path string) (string, error) {
	pctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	out, err := exec.CommandContext(pctx, path, "version").Output()
	if err != nil {
		return "", err
	}
	mt := agentVersionOutputRe.FindSubmatch(out)
	if mt == nil {
		return "", errors.New("unrecognized version output")
	}
	return string(mt[1]), nil
}

// queryServerActiveRelease returns the release currently published for this device. The request is signed with
// the device key, so an ordinary mirror or cached copy of old signed files cannot answer it.
func queryServerActiveRelease(ctx context.Context, cfg *AgentConfig) (string, error) {
	host := detectComputerName()
	if host == "" {
		host = runtime.GOOS + "-" + runtime.GOARCH
	}
	body, code, err := cfg.signedPost(ctx, map[string]any{
		"kind":         "access",
		"computer":     host,
		"agentVersion": "v" + agentVersion,
	}, 10*time.Second)
	if err != nil {
		return "", err
	}
	if code != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", code)
	}
	var ack struct {
		LatestVersion string `json:"latestVersion"`
	}
	if err := json.Unmarshal(body, &ack); err != nil {
		return "", err
	}
	return normalizeReleaseVersion(ack.LatestVersion), nil
}

// checkReleaseDowngrade refuses an older (still validly signed) release: a replayed manifest must not bring
// back fixed vulnerabilities. A deliberate admin rollback stays possible because the server then publishes
// exactly that version; allow is the explicit local override.
func checkReleaseDowngrade(installed, candidate string, allow bool, activeRelease func() (string, error)) error {
	if _, ok := parseSemverTuple(candidate); !ok {
		return fmt.Errorf("无法识别待安装版本 %q，已拒绝安装", candidate)
	}
	if allow || compareSemver(candidate, installed) >= 0 {
		return nil
	}
	if activeRelease != nil {
		if active, err := activeRelease(); err == nil && active == normalizeReleaseVersion(candidate) {
			return nil
		}
	}
	return fmt.Errorf("拒绝从 %s 降级到 %s：服务器当前发布的不是该版本。确需降级请加 --allow-downgrade 或设置 SR_ALLOW_DOWNGRADE=1", installed, candidate)
}

func envAllowsDowngrade() bool { return os.Getenv("SR_ALLOW_DOWNGRADE") == "1" }

// cmdReleaseAllowed exits 0 only if the server currently publishes exactly --version for this device.
// upgrade.sh / install.sh / upgrade.ps1 use it to tell an admin rollback from a replayed old release.
func cmdReleaseAllowed(args []string) error {
	fs := flag.NewFlagSet("release-allowed", flag.ExitOnError)
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	version := fs.String("version", "", "Release version to check, e.g. v2.6.1")
	_ = fs.Parse(args)
	want := normalizeReleaseVersion(*version)
	if _, ok := parseSemverTuple(want); !ok {
		return errors.New("release-allowed requires --version vX.Y.Z")
	}
	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		return err
	}
	cfg.detachOfficial()
	active, err := queryServerActiveRelease(context.Background(), cfg)
	if err != nil {
		return fmt.Errorf("query active release: %w", err)
	}
	if active != want {
		return fmt.Errorf("server publishes %s, not %s", active, want)
	}
	return nil
}
