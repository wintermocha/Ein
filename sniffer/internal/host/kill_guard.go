package host

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type process struct {
	pid, parent, group, foreground, uid int
	name, args                          string
}

// KillDenial inspects the host's current process table without signaling any
// process. An unavailable process snapshot or unknown command is fail-open.
func KillDenial(ctx context.Context, script string) (string, error) {
	targets := terminations(script, runtime.GOOS)
	if len(targets) == 0 {
		return "", nil
	}
	ctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	table, err := processTable(ctx)
	if err != nil {
		return "", err
	}
	pid, role := protectedMatch(targets, table, os.Getpid())
	if pid == 0 {
		return "", nil
	}
	return fmt.Sprintf("Ein이 보호하는 %s(PID %d)에 종료 신호를 보낼 수 없습니다.", role, pid), nil
}

func ps(ctx context.Context, fields string) (string, error) {
	cmd := exec.CommandContext(ctx, "/bin/ps", "-Aww", "-o", fields)
	cmd.Env = []string{"LC_ALL=C"}
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("process snapshot: %w", err)
	}
	return string(out), nil
}

func processTable(ctx context.Context) (map[int]process, error) {
	nameField := "comm="
	if runtime.GOOS == "darwin" {
		nameField = "ucomm="
	}
	raw, err := ps(ctx, "pid=,ppid=,pgid=,tpgid=,ruid=,"+nameField)
	if err != nil {
		return nil, err
	}
	table := map[int]process{}
	for line := range strings.SplitSeq(raw, "\n") {
		fields, tail := processFields(line, 5)
		if len(fields) == 5 && fields[0] > 0 {
			pid := fields[0]
			table[pid] = process{pid, fields[1], fields[2], fields[3], fields[4], tail, ""}
		}
	}
	raw, err = ps(ctx, "pid=,args=")
	if err != nil {
		// PID and exact name matches still have a usable snapshot.
		return table, nil
	}
	for line := range strings.SplitSeq(raw, "\n") {
		fields, tail := processFields(line, 1)
		if len(fields) == 1 {
			if p, ok := table[fields[0]]; ok {
				p.args = tail
				table[p.pid] = p
			}
		}
	}
	return table, nil
}

func processFields(line string, count int) ([]int, string) {
	nums := make([]int, 0, count)
	for range count {
		word, rest, _ := strings.Cut(strings.TrimLeft(line, " \t"), " ")
		n, err := strconv.Atoi(word)
		if err != nil {
			return nil, ""
		}
		nums, line = append(nums, n), rest
	}
	return nums, strings.TrimSpace(line)
}

func protectedMatch(targets []termination, table map[int]process, hookPID int) (int, string) {
	ancestor := map[int]bool{}
	for p := table[hookPID]; p.pid > 1 && !ancestor[p.pid]; p = table[p.parent] {
		ancestor[p.pid] = true
	}
	self := table[hookPID]
	delete(ancestor, hookPID)
	for _, p := range table {
		if p.pid <= 1 || p.pid == hookPID || p.uid != self.uid && self.uid != 0 {
			continue
		}
		role := protectedRole(p, table, ancestor)
		if role == "" {
			continue
		}
		for _, target := range targets {
			if target.matches(p, self, ancestor[p.pid]) {
				return p.pid, role
			}
		}
	}
	return 0, ""
}

func (target termination) matches(p, self process, ancestor bool) bool {
	for _, pid := range target.pids {
		if pid == p.pid || pid == -1 || pid == 0 && p.group == self.group || pid < -1 && -pid == p.group {
			return true
		}
	}
	if target.excludeAncestors && ancestor {
		return false
	}
	text := p.name
	if target.full {
		text = p.args
	}
	for _, name := range target.names {
		if text != "" && name.MatchString(text) {
			return true
		}
	}
	return false
}

func protectedRole(p process, table map[int]process, ancestor map[int]bool) string {
	args := strings.Fields(p.args)
	if p.name == "herdr" && len(args) >= 2 && args[1] == "server" {
		return "herdr 서버"
	}
	if receiverProcess(p, args) {
		return "Ein 수신기"
	}
	if ancestor[p.pid] {
		return "에이전트 조상 프로세스"
	}
	if p.group > 0 && p.group == p.foreground && paneAgent(p, args) {
		for parent, steps := table[p.parent], 0; parent.pid > 1 && steps < len(table); parent, steps = table[parent.parent], steps+1 {
			fields := strings.Fields(parent.args)
			if parent.name == "herdr" && len(fields) >= 2 && fields[1] == "server" {
				return "활성 pane 에이전트"
			}
		}
	}
	return ""
}

func receiverProcess(p process, args []string) bool {
	if len(args) == 0 {
		return false
	}
	switch {
	case p.name == "ein" && filepath.Base(args[0]) == "ein":
		args = args[1:]
	case p.name == "bun" && len(args) >= 3 && args[1] == "run" && filepath.Base(args[2]) == "ein":
		args = args[3:]
	case p.name == "bun" && len(args) >= 2 && strings.HasSuffix(args[1], "src/cli.ts"):
		args = args[2:]
	default:
		return false
	}
	return len(args) >= 1 && (args[0] == "orchestrate" || args[0] == "listen" ||
		args[0] == "slack" && len(args) >= 2 && args[1] == "connect")
}

func paneAgent(p process, args []string) bool {
	switch p.name {
	case "claude", "claude-code", "codex", "agy", "omo", "senpi", "opencode":
		return true
	}
	return len(args) > 0 && strings.HasPrefix(p.name, "codex-") && strings.HasPrefix(filepath.Base(args[0]), p.name)
}
