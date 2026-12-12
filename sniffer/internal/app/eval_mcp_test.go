package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

type evalTestReply struct {
	ID     int
	Result struct {
		ServerInfo struct{ Name string }
		Tools      []struct{ Name string }
		Content    []mcpText
		IsError    bool
	}
}

func evalTestCall(t *testing.T, home, root, operations string) evalTestReply {
	t.Helper()
	t.Setenv("TEST_EIN_SNIFFER_APP_HELPER", "1")
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(operations)); err != nil {
		t.Fatal(err)
	}
	input := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ein_eval","arguments":{"operations":` + compact.String() + `}}}
`
	var out, stderr bytes.Buffer
	if err := Run([]string{"--home", home, "eval-mcp", "--root", root}, strings.NewReader(input), &out, &stderr); err != nil {
		t.Fatalf("eval-mcp: %v (%s)", err, stderr.String())
	}
	lines := bytes.Split(bytes.TrimSuffix(out.Bytes(), []byte("\n")), []byte("\n"))
	if len(lines) != 3 {
		t.Fatalf("expected three JSON-RPC frames: %s", out.String())
	}
	var replies [3]evalTestReply
	for i, line := range lines {
		if err := json.Unmarshal(line, &replies[i]); err != nil || replies[i].ID != i+1 {
			t.Fatalf("invalid response: %s (%v)", line, err)
		}
	}
	if replies[0].Result.ServerInfo.Name != "ein_eval" || len(replies[1].Result.Tools) != 1 ||
		replies[1].Result.Tools[0].Name != "ein_eval" {
		t.Fatalf("unexpected MCP inventory: %s", out.String())
	}
	return replies[2]
}

func evalTestWrite(t *testing.T, dir, name, data string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(data), mode); err != nil {
		t.Fatal(err)
	}
}

func TestEvalMCPBatch(t *testing.T) {
	t.Setenv("EIN_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	p, project, _ := fixture(t)
	evalTestWrite(t, project, "app.conf", "mode=dev\nport=4317\n", 0600)
	outside := t.TempDir()
	evalTestWrite(t, outside, "secret", "outside-root-secret", 0600)
	if err := os.Symlink(outside, filepath.Join(project, "external")); err != nil {
		t.Fatal(err)
	}
	reply := evalTestCall(t, p.Home, project, `[
		{"op":"read","path":"app.conf"},
		{"op":"read","path":"external/secret"},
		{"op":"search","path":"app.conf","query":"port="},
		{"op":"memory_search","query":"development port"},
		{"op":"memory_read","id":"m-port"}
	]`)
	blocks := reply.Result.Content
	if reply.Result.IsError || len(blocks) != 5 {
		t.Fatalf("batch did not preserve each lookup: %+v", reply)
	}
	type outcome struct {
		Op     string
		Lines  []evalLine
		Error  string
		Result json.RawMessage
	}
	var values [5]outcome
	for i, block := range blocks {
		if block.Type != "text" || json.Unmarshal([]byte(block.Text), &values[i]) != nil {
			t.Fatalf("invalid result block: %+v", block)
		}
	}
	if values[0].Op != "read" || len(values[0].Lines) != 2 || values[0].Lines[0].Text != "mode=dev" ||
		values[1].Op != "read" || values[1].Error == "" || len(values[1].Lines) != 0 ||
		values[2].Op != "search" || len(values[2].Lines) != 1 || values[2].Lines[0] != (evalLine{2, "port=4317"}) ||
		values[3].Op != "memory_search" || !bytes.Contains(values[3].Result, []byte(`"m-port"`)) ||
		values[4].Op != "memory_read" || !bytes.Contains(values[4].Result, []byte("Use port 4317")) {
		t.Fatalf("unexpected lookup results: %+v", blocks)
	}
}

func TestEvalMCPOutputCaps(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("EIN_CONFIG", filepath.Join(dir, "config.json"))
	for _, tc := range []struct {
		name, data string
		cap        error
	}{
		{"bytes", strings.Repeat("가", 12000), errEvalBytes},
		{"lines", strings.Repeat("x\n", 70), errEvalLines},
	} {
		t.Run(tc.name, func(t *testing.T) {
			evalTestWrite(t, dir, "sample", tc.data, 0600)
			reply := evalTestCall(t, filepath.Join(dir, "home"), dir, `[
				{"op":"read","path":"sample"},{"op":"read","path":"sample"}
			]`)
			blocks := reply.Result.Content
			if !reply.Result.IsError || len(blocks) != 1 ||
				!strings.Contains(blocks[0].Text, "2/2") || !strings.Contains(blocks[0].Text, tc.cap.Error()) {
				t.Fatalf("expected only a batch limit error for second lookup; isError=%t, blocks=%d", reply.Result.IsError, len(blocks))
			}
		})
	}
}

func TestEvalKillsBlockedProcessAtTimeCaps(t *testing.T) {
	for _, tc := range []struct {
		name        string
		total, idle time.Duration
		cap         error
	}{
		{"total", 500 * time.Millisecond, 2 * time.Second, errEvalTime},
		{"idle", 2 * time.Second, 500 * time.Millisecond, errEvalIdle},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := syscall.Mkfifo(filepath.Join(dir, "wait"), 0600); err != nil {
				t.Fatal(err)
			}
			// Wait in the kernel for a FIFO writer; no CPU or fixed test sleep.
			evalTestWrite(t, dir, "block", "#!/bin/sh\nprintf '%s' \"$$\" > pid\nexec /bin/cat wait\n", 0700)
			runner := evalRunner{executable: filepath.Join(dir, "block"), root: dir, home: dir,
				total: tc.total, idle: tc.idle, maxBytes: 1024, maxLines: 100}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_, runErr := runner.run(ctx, []evalOperation{{Op: evalRead, Path: "x"}})
			if !errors.Is(runErr, tc.cap) {
				t.Errorf("expected %v, got %v", tc.cap, runErr)
			}
			pidBytes, err := os.ReadFile(filepath.Join(dir, "pid"))
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(string(pidBytes))
			if err != nil || pid < 1 {
				t.Fatalf("invalid child PID: %q", pidBytes)
			}
			if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
				t.Fatalf("child was not killed and reaped: %v", err)
			}
		})
	}
}
