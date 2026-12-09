package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const agyTemplate = "../../adapters/antigravity/hooks.example.json"

func TestPrepareAgyHooksAddsKillGuardToMemoryProfile(t *testing.T) {
	profile := filepath.Join(t.TempDir(), "hooks.json")
	fresh, err := prepareHooks(profile, agyTemplate, "/opt/ein/bin/sniffer", "agy")
	if err != nil {
		t.Fatal(err)
	}
	hooks, err := hookJSON(fresh.after)
	if err != nil {
		t.Fatal(err)
	}
	// A profile installed before the kill guard has only the recall group.
	delete(hooks, "sniffer-kill-guard")
	hooks["user-lint"] = map[string]any{"PostToolUse": []any{}}
	before, err := json.Marshal(hooks)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(profile, before, 0600); err != nil {
		t.Fatal(err)
	}
	edit, err := prepareHooks(profile, agyTemplate, "/opt/ein/bin/sniffer", "agy")
	if err != nil {
		t.Fatal(err)
	}
	upgraded, err := hookJSON(edit.after)
	if err != nil {
		t.Fatal(err)
	}
	guard, err := json.Marshal(upgraded["sniffer-kill-guard"])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(guard), "'/opt/ein/bin/sniffer' hook agy --event PreToolUse") ||
		upgraded["user-lint"] == nil || upgraded["sniffer-memory"] == nil {
		t.Fatalf("upgrade lost or misrendered hook groups: %s", edit.after)
	}
}

func TestPrepareAgyHooksRejectsDifferentKillGuard(t *testing.T) {
	profile := filepath.Join(t.TempDir(), "hooks.json")
	if err := os.WriteFile(profile, []byte(`{"sniffer-kill-guard":{"enabled":false}}`), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := prepareHooks(profile, agyTemplate, "/opt/ein/bin/sniffer", "agy")
	if err == nil || !strings.Contains(err.Error(), "existing sniffer-kill-guard hook differs") {
		t.Fatalf("conflicting kill guard error = %v", err)
	}
}
