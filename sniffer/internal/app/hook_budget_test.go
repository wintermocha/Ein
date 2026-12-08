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

// An observation cannot inject context, so a zero recall wait must not drop it
// before the worker records it.
func TestHookDeliversObservationWhenRecallWaitIsZero(t *testing.T) {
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
	event := fmt.Sprintf(`{"conversationId":"main","workspacePaths":[%q],"toolCall":{"name":"read_file","args":{}}}`, project)
	var out, errout bytes.Buffer
	if err := Run([]string{"--home", p.Home, "hook", "agy", "--event", "PostToolUse"}, strings.NewReader(event), &out, &errout); err != nil {
		t.Fatalf("hook: %v %s", err, errout.String())
	}
	// Run posts synchronously, so a delivered event is already recorded here.
	select {
	case path := <-received:
		if path != "/v1/event" {
			t.Fatalf("hook posted %s instead of the event", path)
		}
	default:
		t.Fatalf("observation never reached the worker: %s", errout.String())
	}
}
