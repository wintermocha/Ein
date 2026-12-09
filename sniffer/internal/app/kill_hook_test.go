package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

// recordingWorker makes the hook run under a launcher and returns the worker
// paths it posts to. Run posts synchronously, so paths are recorded on return.
func recordingWorker(t *testing.T) chan string {
	t.Helper()
	received := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"observed"}`)
	}))
	t.Cleanup(server.Close)
	token := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(token, []byte(strings.Repeat("t", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EIN_SNIFFER_RUN_ID", "kill-guard-test")
	t.Setenv("EIN_SNIFFER_ENDPOINT", server.URL)
	t.Setenv("EIN_SNIFFER_TOKEN_FILE", token)
	return received
}

func TestKillHookPassesUnrelatedCommands(t *testing.T) {
	codex := `{"hook_event_name":"PreToolUse","session_id":"main","cwd":%q,"tool_name":"Bash","tool_input":{"command":"go test ./..."}}`
	t.Run("codex continues to recall", func(t *testing.T) {
		p, project, _ := fixture(t)
		t.Setenv("EIN_SNIFFER_ROLE", "")
		received := recordingWorker(t)
		var out, errout bytes.Buffer
		if err := Run([]string{"--home", p.Home, "hook", "codex"}, strings.NewReader(fmt.Sprintf(codex, project)), &out, &errout); err != nil {
			t.Fatalf("hook: %v %s", err, &errout)
		}
		select {
		case path := <-received:
			if path != "/v1/event" {
				t.Fatalf("hook posted %s instead of the event", path)
			}
		default:
			t.Fatalf("allowed command never reached recall: %s %s", &out, &errout)
		}
	})
	t.Run("memory agent stays silent", func(t *testing.T) {
		p, project, _ := fixture(t)
		received := recordingWorker(t)
		t.Setenv("EIN_SNIFFER_ROLE", "memory-agent")
		var out, errout bytes.Buffer
		if err := Run([]string{"--home", p.Home, "hook", "codex"}, strings.NewReader(fmt.Sprintf(codex, project)), &out, &errout); err != nil {
			t.Fatalf("hook: %v %s", err, &errout)
		}
		if out.String() != "{}\n" || len(received) != 0 {
			t.Fatalf("memory agent output %q with %d worker calls", &out, len(received))
		}
	})
	for label, body := range map[string]string{
		"agy unrelated command": `{"toolCall":{"name":"run_command","args":{"CommandLine":"go test ./..."}}}`,
		"agy invalid event":     `not json`,
	} {
		t.Run(label, func(t *testing.T) {
			t.Setenv("EIN_SNIFFER_RUN_ID", "")
			t.Setenv("EIN_SNIFFER_ROLE", "")
			var out, errout bytes.Buffer
			if err := Run([]string{"--home", t.TempDir(), "hook", "agy", "--event", "PreToolUse"}, strings.NewReader(body), &out, &errout); err != nil {
				t.Fatalf("hook: %v %s", err, &errout)
			}
			// "allow" defers to agy's default policy; "auto_approve" would skip its prompt.
			if out.String() != "{\"decision\":\"allow\"}\n" {
				t.Fatalf("agy output %q", &out)
			}
		})
	}
}

func TestKillHookGuardsInsideMemoryAgent(t *testing.T) {
	t.Setenv("EIN_SNIFFER_RUN_ID", "")
	t.Setenv("EIN_SNIFFER_ROLE", "memory-agent")
	body := fmt.Sprintf(`{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"kill %d"}}`, os.Getppid())
	var out, errout bytes.Buffer
	if err := Run([]string{"--home", t.TempDir(), "hook", "codex"}, strings.NewReader(body), &out, &errout); err != nil {
		t.Fatalf("hook: %v %s", err, &errout)
	}
	var result struct {
		Output struct {
			Decision string `json:"permissionDecision"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal(out.Bytes(), &result); err != nil || result.Output.Decision != "deny" {
		t.Fatalf("memory agent did not deny: %q", &out)
	}
}
