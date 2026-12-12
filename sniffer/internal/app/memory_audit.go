package app

import (
	"context"
	"slices"
	"sort"
	"strings"
	"time"

	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/search"
)

func filterExpired(items []model.Memory, onlyExpired bool) []model.Memory {
	if !onlyExpired {
		return items
	}
	now := time.Now()
	return slices.DeleteFunc(items, func(m model.Memory) bool { return !m.ExpiredAt(now) })
}

type duplicateMemories struct {
	Scope string   `json:"scope_id"`
	IDs   []string `json:"ids"`
}

func sameScopeDuplicates(memories []model.Memory) []duplicateMemories {
	type key struct{ scope, body string }
	groups := map[key][]string{}
	for _, memory := range memories {
		k := key{memory.ScopeID, memory.Body} // Store snapshots already canonicalize Markdown bodies.
		groups[k] = append(groups[k], memory.ID)
	}
	result := []duplicateMemories{}
	for k, ids := range groups {
		sort.Strings(ids)
		ids = slices.Compact(ids)
		if len(ids) > 1 {
			result = append(result, duplicateMemories{k.scope, ids})
		}
	}
	slices.SortFunc(result, func(a, b duplicateMemories) int {
		if n := strings.Compare(a.Scope, b.Scope); n != 0 {
			return n
		}
		return strings.Compare(a.IDs[0], b.IDs[0])
	})
	return result
}

// needsHuman lists the agent memories promoted to the owner's confirmation queue.
func needsHuman(memories []model.Memory) []string {
	ids := []string{}
	for _, m := range memories {
		if m.Status == model.StatusNeedsHuman {
			ids = append(ids, m.ID)
		}
	}
	sort.Strings(ids)
	return ids
}

func (a app) auditMemories(ctx context.Context, args []string) error {
	f := a.flags("memory audit")
	project := f.String("project", "", "등록된 프로젝트 ID")
	global := f.Bool("global", false, "전역 기억만 점검")
	scope := f.String("scope", "", "점검할 범위")
	if err := parse(f, args); err != nil {
		return err
	}
	if *global {
		if err := globalOperator(*project); err != nil {
			return err
		}
		commit, items, err := a.globalMemories(ctx, *scope)
		if err != nil {
			return err
		}
		return a.json(map[string]any{"snapshot": commit, "duplicates": sameScopeDuplicates(items), "needs_human": needsHuman(items)})
	}
	binding, err := a.bindProject(*project, "", false)
	if err != nil {
		return err
	}
	snap, err := a.projectSnapshot(ctx, binding, false)
	if err != nil {
		return err
	}
	items, err := search.List(snap, binding.id, *scope)
	if err != nil {
		return err
	}
	return a.json(map[string]any{"snapshot": snap.Commit, "duplicates": sameScopeDuplicates(items), "needs_human": needsHuman(items)})
}
