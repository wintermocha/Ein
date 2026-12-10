package app

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"

	"ein.local/sniffer/internal/model"
)

var errRecoverNeedsOperator = errors.New("memory recover requires a standalone operator session")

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
	req := f.String("request-id", "", "transaction ID")
	if err := parse(f, args); err != nil {
		return err
	}
	if err := required("--request-id", *req); err != nil {
		return err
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
