package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"ein.local/sniffer/internal/config"
)

// claudeModProbeTimeout bounds the validation run before an interactive Claude start.
const claudeModProbeTimeout = 5 * time.Second

// claudeModValidates reports whether this Claude Code accepts the mod's manifest and hooks
// module. `claude plugin validate` exits non-zero only on such errors; plugin-directory
// submission findings affect the exit code only with --profile, which is not passed.
func claudeModValidates(ctx context.Context, claude, mod string, env []string) error {
	cmd := exec.CommandContext(ctx, claude, "plugin", "validate", mod)
	cmd.Env = append(env[:len(env):len(env)], "DISABLE_AUTOUPDATER=1")
	return cmd.Run()
}

// claudeModStamp identifies the resolved Claude Code binary and the mod files, so a
// validation verdict is reused only until either side changes.
func claudeModStamp(claude, mod string) (string, error) {
	resolved, err := filepath.EvalSymlinks(claude)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	stamp := func(path string, info fs.FileInfo) {
		fmt.Fprintf(h, "%s\x00%d\x00%d\x00", path, info.Size(), info.ModTime().UnixNano())
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	stamp(resolved, info)
	err = filepath.WalkDir(mod, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		info, err := entry.Info()
		if err == nil {
			stamp(path, info)
		}
		return err
	})
	return hex.EncodeToString(h.Sum(nil)), err
}

// warnUnloadableClaudeMod prints one stderr warning when Claude Code rejects the mod.
// It never blocks the start: a timeout or an unreadable stamp gives no verdict, and a
// passing stamp is cached so later starts skip the probe until Claude Code or the mod changes.
func (a app) warnUnloadableClaudeMod(claude, mod string, env []string) {
	cache := filepath.Join(a.paths.State, "claude-mod-validated")
	key, keyErr := claudeModStamp(claude, mod)
	if keyErr == nil {
		if saved, err := os.ReadFile(cache); err == nil && string(saved) == key {
			return
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), claudeModProbeTimeout)
	defer cancel()
	err := claudeModValidates(ctx, claude, mod, env)
	switch {
	case err == nil:
		if keyErr == nil {
			_ = config.AtomicWrite(cache, []byte(key), 0600)
		}
	case ctx.Err() == nil:
		fmt.Fprintf(a.err, "Ein: 설치된 Claude Code가 Sniffer 기억 플러그인의 hooks 모듈을 불러오지 못합니다. 이 세션에서는 기억 회상과 저장 안내가 동작하지 않습니다. Claude Code를 업데이트한 뒤 claude plugin validate %s로 확인하세요.\n", mod)
	}
}
