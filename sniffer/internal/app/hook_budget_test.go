package app

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ein.local/sniffer/internal/config"
)

// A zero recall wait turns automatic recall off, not event recording: every
// event must still reach the worker so the conversation stays observed.
func TestHookDeliversEventsWhenRecallWaitIsZero(t *testing.T) {
	for _, tc := range []struct{ name, host, event, body string }{
		{"agy observation", "agy", "PostToolUse", `{"conversationId":"main","workspacePaths":[%q],"toolCall":{"name":"read_file","args":{}}}`},
		{"codex prompt", "codex", "", `{"hook_event_name":"UserPromptSubmit","session_id":"main","cwd":%q,"prompt":"development port"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, project, _ := fixture(t)
			if err := config.Update(p, func(c *config.Config) error { c.Recall.WaitMillis = 0; return nil }); err != nil {
				t.Fatal(err)
			}
			received := make(chan string, 4)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				received <- r.URL.Path
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"status":"observed"}`)
			}))
			defer server.Close()
			token := filepath.Join(t.TempDir(), "token")
			if err := os.WriteFile(token, []byte(strings.Repeat("t", 32)), 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("EIN_SNIFFER_RUN_ID", "observation-test")
			t.Setenv("EIN_SNIFFER_ROLE", "")
			t.Setenv("EIN_SNIFFER_ENDPOINT", server.URL)
			t.Setenv("EIN_SNIFFER_TOKEN_FILE", token)
			args := []string{"--home", p.Home, "hook", tc.host}
			if tc.event != "" {
				args = append(args, "--event", tc.event)
			}
			var out, errout bytes.Buffer
			if err := Run(args, strings.NewReader(fmt.Sprintf(tc.body, project)), &out, &errout); err != nil {
				t.Fatalf("hook: %v %s", err, errout.String())
			}
			// Run posts synchronously, so a delivered event is already recorded here.
			select {
			case path := <-received:
				if path != "/v1/event" {
					t.Fatalf("hook posted %s instead of the event", path)
				}
			default:
				t.Fatalf("event never reached the worker: %s", errout.String())
			}
		})
	}
}
