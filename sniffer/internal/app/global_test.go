package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ein.local/sniffer/internal/store"
)

// Transaction journals are store-wide and a request ID is not a project grant
// (issue #126): bound sessions are refused before any journal is read.
func TestMemoryRecoverRejectsBoundSessionsBeforeReadingJournal(t *testing.T) {
	standaloneEnv(t)
	p, _, m := fixture(t)
	pending := m
	pending.ID = "m-pending"
	if _, err := store.New(p.Store, p.State).Save(context.Background(), pending, "new", "pending-save"); err != nil {
		t.Fatal(err)
	}
	reopenJournal(t, p.State, "pending-save")
	// Each marker that reaches this command refuses on its own. Unassigned
	// children and memory agents are stopped earlier by the command gates.
	sessions := map[string]map[string]string{
		"delegated":    {delegationEnv: "assigned", expectedProjectEnv: "app"},
		"launcher":     {expectedProjectEnv: "app", "EIN_SNIFFER_RUN_ID": "run-1"},
		"project-only": {expectedProjectEnv: "app"},
		"run-only":     {"EIN_SNIFFER_RUN_ID": "run-1"},
	}
	for session, env := range sessions {
		for _, request := range []string{"fixture-save", "pending-save", "missing-request"} {
			t.Run(session+"/"+request, func(t *testing.T) {
				for name, value := range env {
					t.Setenv(name, value)
				}
				before := journalFingerprint(t, p.State)
				out, err := cli(t, p.Home, "memory", "recover", "--request-id", request)
				if !errors.Is(err, errRecoverNeedsOperator) || out != "" || strings.Contains(err.Error(), m.ID) || strings.Contains(err.Error(), pending.ID) {
					t.Fatalf("bound session recovered %s: out=%q err=%v", request, out, err)
				}
				if journalFingerprint(t, p.State) != before {
					t.Fatalf("refused recovery of %s changed transaction state", request)
				}
			})
		}
	}
}

func TestMemoryRecoverReturnsRecordedResultToStandaloneOperator(t *testing.T) {
	standaloneEnv(t)
	p, _, m := fixture(t)
	out, err := cli(t, p.Home, "memory", "recover", "--request-id", "fixture-save")
	var got store.Result
	if err != nil || json.Unmarshal([]byte(out), &got) != nil || got.MemoryID != m.ID {
		t.Fatalf("standalone recover: %s %v", out, err)
	}
}

func TestMemoryRecoverList(t *testing.T) {
	t.Run("operator", func(t *testing.T) {
		standaloneEnv(t)
		p, _, _ := fixture(t)
		reopenJournal(t, p.State, "fixture-save")
		before := journalFingerprint(t, p.State)
		// Listing must not recreate the writer lock, even with pending journals.
		lock := filepath.Join(p.State, "store.lock")
		if err := os.Remove(lock); err != nil {
			t.Fatal(err)
		}
		out, err := cli(t, p.Home, "memory", "recover", "--list")
		var got []map[string]string
		if err != nil || json.Unmarshal([]byte(out), &got) != nil || len(got) != 1 ||
			len(got[0]) != 2 || got[0]["request_id"] != "fixture-save" || got[0]["status"] != "ready" {
			t.Fatalf("list should show only the pending request's ID and status: out=%q err=%v", out, err)
		}
		if _, err := os.Stat(lock); !errors.Is(err, os.ErrNotExist) || journalFingerprint(t, p.State) != before {
			t.Fatalf("list mutated the store state: lock stat: %v", err)
		}
		t.Setenv(expectedProjectEnv, "app")
		if out, err := cli(t, p.Home, "memory", "recover", "--list"); !errors.Is(err, errRecoverNeedsOperator) || out != "" {
			t.Fatalf("bound session listed transactions: out=%q err=%v", out, err)
		}
	})
	t.Run("uninitialized", func(t *testing.T) {
		standaloneEnv(t)
		home := filepath.Join(t.TempDir(), "absent")
		if out, err := cli(t, home, "memory", "recover", "--list"); err != nil || strings.TrimSpace(out) != "[]" {
			t.Fatalf("list on fresh home: out=%q err=%v", out, err)
		}
		if _, err := os.Stat(home); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("listing created the home: %v", err)
		}
		if out, err := cli(t, home, "memory", "recover", "--list", "--request-id", "request"); err == nil || out != "" {
			t.Fatalf("list and recover flags were accepted together: out=%q err=%v", out, err)
		}
	})
}

func standaloneEnv(t *testing.T) {
	t.Helper()
	for _, name := range boundSessionEnv {
		t.Setenv(name, "")
	}
}

func journalFingerprint(t *testing.T, state string) string {
	t.Helper()
	dir := filepath.Join(state, "transactions")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, e := range entries {
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		b.WriteString(e.Name() + "\n")
		b.Write(data)
	}
	return b.String()
}

// reopenJournal marks a finished request as published but not yet receipted,
// the interrupted state that recovery would otherwise complete in place.
func reopenJournal(t *testing.T, state, request string) {
	t.Helper()
	dir := filepath.Join(state, "transactions")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		name := filepath.Join(dir, e.Name())
		data, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		var j map[string]any
		if err := json.Unmarshal(data, &j); err != nil {
			t.Fatal(err)
		}
		if j["request_id"] != request {
			continue
		}
		if j["status"] != "complete" {
			t.Fatalf("journal for %s is %v, not complete", request, j["status"])
		}
		j["status"] = "ready"
		if data, err = json.Marshal(j); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatalf("no journal for %s", request)
}
