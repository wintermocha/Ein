package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

// Exercise the installed hooks' stdin/stdout contract without running a shell command.
func TestKillHookDeniesAncestorBeforeRecall(t *testing.T) {
	t.Setenv("EIN_SNIFFER_RUN_ID", "")
	t.Setenv("EIN_SNIFFER_ROLE", "")
	command := fmt.Sprintf("kill -TERM %d", os.Getppid())
	for _, name := range []string{"claude", "codex", "agy"} {
		t.Run(name, func(t *testing.T) {
			input := map[string]any{
				"hook_event_name": "PreToolUse", "tool_name": "Bash",
				"tool_input": map[string]string{"command": command},
			}
			args := []string{"--home", t.TempDir(), "hook", name}
			if name == "agy" {
				input = map[string]any{"toolCall": map[string]any{
					"name": "run_command", "args": map[string]string{"CommandLine": command},
				}}
				args = append(args, "--event", "PreToolUse")
			}
			data, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			var out, stderr bytes.Buffer
			if err = Run(args, bytes.NewReader(data), &out, &stderr); err != nil {
				t.Fatal(err)
			}
			var result struct {
				Deny               string `json:"deny"`
				Decision           string `json:"decision"`
				Reason             string `json:"reason"`
				HookSpecificOutput struct {
					Event    string `json:"hookEventName"`
					Decision string `json:"permissionDecision"`
					Reason   string `json:"permissionDecisionReason"`
				} `json:"hookSpecificOutput"`
			}
			if err := json.Unmarshal(out.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			reason := result.Deny
			switch name {
			case "agy":
				if result.Decision != "deny" {
					t.Fatalf("agy did not deny: %s", &out)
				}
				reason = result.Reason
			case "codex":
				if result.HookSpecificOutput.Event != "PreToolUse" || result.HookSpecificOutput.Decision != "deny" {
					t.Fatalf("Codex did not deny: %s", &out)
				}
				reason = result.HookSpecificOutput.Reason
			}
			if !strings.Contains(reason, fmt.Sprintf("PID %d", os.Getppid())) {
				t.Fatalf("no protected PID reason: %s", &out)
			}
		})
	}
}
