package app

import (
	"context"
	"errors"
	"io"
	"os"

	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/search"
)

// agentSessionEnv names variables that agent hosts set in every tool process.
var agentSessionEnv = []string{"EIN_SNIFFER_HOST", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "CODEX_SANDBOX", "OMO_SESSION_ID", "PI_SESSION_ID", "PI_CODING_AGENT"}

var errHumanOnly = errors.New("sniffer memory human은 에이전트 세션 환경변수가 없는 대화형 터미널에서 사람이 직접 실행해야 합니다")

// interactive is a variable only so tests can simulate a terminal on stdin.
var interactive = func(in io.Reader) bool {
	f, ok := in.(*os.File)
	if !ok {
		return false
	}
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

// humanOperator accepts only a person at a terminal. Agents may own a PTY, so
// a terminal alone is not enough: no agent or bound-session variable may be set.
func (a app) humanOperator() error {
	if !standaloneOperator() || !interactive(a.in) {
		return errHumanOnly
	}
	for _, name := range agentSessionEnv {
		if os.Getenv(name) != "" {
			return errHumanOnly
		}
	}
	return nil
}

func (a app) humanMemory(ctx context.Context, args []string) error {
	if len(args) == 0 || (args[0] != "save" && args[0] != "release") {
		return errors.New("usage: memory human save|release")
	}
	if err := a.humanOperator(); err != nil {
		return err
	}
	if args[0] == "save" {
		return a.saveMemory(ctx, "memory human save", args[1:], true)
	}
	return a.releaseMemory(ctx, args[1:])
}

// releaseMemory hands a human-owned or needs-human memory back to agents with a
// fresh correction count.
func (a app) releaseMemory(ctx context.Context, args []string) error {
	f := a.flags("memory human release")
	project := f.String("project", "", "registered project ID")
	global := f.Bool("global", false, "release only global memory")
	id := f.String("id", "", "memory ID")
	revision := f.String("if-revision", "", "exact blob revision")
	req := f.String("request-id", "", "idempotency ID")
	if err := parse(f, args); err != nil {
		return err
	}
	if err := required("--id", *id, "--if-revision", *revision, "--request-id", *req); err != nil {
		return err
	}
	var m model.Memory
	if *global {
		if err := globalOperator(*project); err != nil {
			return err
		}
		_, items, err := a.globalMemories(ctx, "global")
		if err != nil {
			return err
		}
		found := false
		for _, item := range items {
			if item.ID == *id {
				m, found = item, true
			}
		}
		if !found {
			return errors.New("global 범위에서 해당 기억을 찾을 수 없습니다")
		}
	} else {
		binding, err := a.bindProject(*project, "", false)
		if err != nil {
			return err
		}
		snap, err := a.projectSnapshot(ctx, binding, false)
		if err != nil {
			return err
		}
		if m, err = search.Read(snap, binding.id, *id); err != nil {
			return err
		}
	}
	m.By, m.N, m.Status, m.ReadOnly = model.ByAgent, 0, "", ""
	s, err := a.writer(true)
	if err != nil {
		return err
	}
	result, err := s.Save(ctx, m, *revision, *req)
	if err != nil {
		return err
	}
	return a.json(result)
}
