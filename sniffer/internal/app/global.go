package app

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"

	"ein.local/sniffer/internal/model"
)

var errRecoverNeedsOperator = errors.New("memory recover는 독립 운영자 세션에서만 실행할 수 있습니다")

var boundSessionEnv = []string{expectedProjectEnv, delegationEnv, "EIN_SNIFFER_ROLE", "EIN_SNIFFER_RUN_ID"}

func standaloneOperator() bool {
	for _, name := range boundSessionEnv {
		if os.Getenv(name) != "" {
			return false
		}
	}
	return true
}

func globalOperator(project string) error {
	if project != "" || !standaloneOperator() {
		return errors.New("--global requires a standalone operator without --project")
	}
	return nil
}

// Transaction journals are store-wide, so a request ID never lets a bound
// session read or roll back a write that belongs to another project.
func (a app) recoverMemory(ctx context.Context, args []string) error {
	if !standaloneOperator() {
		return errRecoverNeedsOperator
	}
	f := a.flags("memory recover")
	req := f.String("request-id", "", "복구할 트랜잭션 ID")
	list := f.Bool("list", false, "미완료 트랜잭션 목록 조회")
	if err := parse(f, args); err != nil {
		return err
	}
	if *list {
		if f.NFlag() != 1 {
			return errors.New("--list와 --request-id는 함께 사용할 수 없습니다")
		}
		pending, err := a.st().PendingTransactions()
		if err != nil {
			return err
		}
		return a.json(pending)
	}
	if *req == "" {
		return errors.New("--request-id 또는 --list를 지정하세요")
	}
	result, err := a.st().Recover(ctx, *req)
	if err != nil {
		return err
	}
	return a.json(result)
}

func (a app) globalMemories(ctx context.Context, scope string) (string, []model.Memory, error) {
	if scope != "" && scope != "global" {
		return "", nil, errors.New("--global은 global 범위만 조회할 수 있습니다")
	}
	memories := []model.Memory{}
	var commit string
	if _, err := os.Stat(a.paths.Store); err == nil {
		snap, err := a.st().Snapshot(ctx)
		if err != nil {
			return "", nil, err
		}
		commit = snap.Commit
		for _, m := range snap.Memories {
			if m.ScopeID == "global" {
				memories = append(memories, m)
			}
		}
		slices.SortFunc(memories, func(a, b model.Memory) int { return strings.Compare(a.ID, b.ID) })
	} else if !os.IsNotExist(err) {
		return "", nil, err
	}
	return commit, memories, nil
}
