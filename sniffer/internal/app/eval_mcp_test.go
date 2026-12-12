package app

import (
	"bufio"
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

	"ein.local/sniffer/internal/config"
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
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return evalTestServe(t, evalTestRunner(t, executable, root, home), operations)
}

func evalTestRunner(t *testing.T, executable, root, home string) evalRunner {
	t.Helper()
	runner := defaultEvalRunner(executable, root, home)
	if err := runner.pinWorkspace(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { runner.rootHandle.Close() })
	return runner
}

func evalTestServe(t *testing.T, runner evalRunner, operations string) evalTestReply {
	t.Helper()
	// Race-instrumented workers have a slower lifecycle than the shipped binary.
	// These tests exercise framing, lookups and output caps, not execution time.
	runner.total, runner.idle = time.Minute, time.Minute
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(operations)); err != nil {
		t.Fatal(err)
	}
	input := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ein_eval","arguments":{"operations":` + compact.String() + `}}}
`
	var out bytes.Buffer
	server := app{in: strings.NewReader(input), out: &out}
	if err := server.serveEvalMCP(runner); err != nil {
		t.Fatalf("eval-mcp: %v", err)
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

func TestEvalRefusesReplacedProject(t *testing.T) {
	t.Setenv("EIN_CONFIG", filepath.Join(t.TempDir(), "absent.json"))
	t.Setenv("TEST_EIN_SNIFFER_APP_HELPER", "1")
	p, project, _ := fixture(t)
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	runner := evalTestRunner(t, executable, project, p.Home)
	if err := os.Rename(project, project+"-original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	evalTestWrite(t, project, "sample", "replacement", 0600)
	for name, op := range map[string]string{
		"file":   `[{"op":"read","path":"sample"}]`,
		"memory": `[{"op":"memory_read","id":"m-port"}]`,
	} {
		t.Run(name, func(t *testing.T) {
			reply := evalTestServe(t, runner, op)
			blocks := reply.Result.Content
			if !reply.Result.IsError || len(blocks) != 1 || !strings.Contains(blocks[0].Text, "서버를 다시 연결") {
				t.Fatalf("expected reconnect error, got %+v", reply.Result)
			}
		})
	}
}

func TestEvalRefusesWorkerInDifferentDirectory(t *testing.T) {
	base := t.TempDir()
	approved, replacement := filepath.Join(base, "approved"), filepath.Join(base, "replacement")
	for _, dir := range []string{approved, replacement} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	evalTestWrite(t, replacement, "sample", "replacement", 0600)
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_EIN_SNIFFER_APP_HELPER", "1")
	t.Setenv("EIN_CONFIG", filepath.Join(base, "absent.json"))
	t.Setenv("TEST_EVAL_EXECUTABLE", executable)
	t.Setenv("TEST_EVAL_REPLACEMENT", replacement)
	// Simulate cmd.Dir landing in the replacement while both parent pathname checks pass.
	evalTestWrite(t, base, "worker", "#!/bin/sh\ncd \"$TEST_EVAL_REPLACEMENT\" || exit 1\nexec \"$TEST_EVAL_EXECUTABLE\" \"$@\"\n", 0700)
	runner := evalTestRunner(t, filepath.Join(base, "worker"), approved, filepath.Join(base, "home"))
	reply := evalTestServe(t, runner, `[{"op":"read","path":"sample"}]`)
	blocks := reply.Result.Content
	if !reply.Result.IsError || len(blocks) != 1 || !strings.Contains(blocks[0].Text, "서버를 다시 연결") {
		t.Fatalf("expected worker to refuse the unchecked directory, got %+v", reply.Result)
	}
}

func TestEvalRelativeConfigUsesServerStartDirectory(t *testing.T) {
	start := t.TempDir()
	root := filepath.Join(start, "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(start, "project-link")
	if err := os.Symlink("project", alias); err != nil {
		t.Fatal(err)
	}
	evalTestWrite(t, start, "ein.json", `{"projects":{"app":{"path":"project"}}}`, 0600)
	evalTestWrite(t, root, "ein.json", `{"projects":{"decoy":{"path":"."}}}`, 0600)
	evalTestWrite(t, start, "note.md", "---\nschema_version: 1\nid: m-port\nscope_id: project:app\ndescription: Development port\n---\nUse port 4317.\n", 0600)
	t.Chdir(start)
	t.Setenv("EIN_CONFIG", "ein.json")
	p, err := config.Locate(filepath.Join(start, "sniffer"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cli(t, p.Home, "memory", "save", "--project", "app", "--input", "note.md", "--if-revision", "new", "--request-id", "eval-config"); err != nil {
		t.Fatal(err)
	}
	reply := evalTestCall(t, p.Home, alias, `[{"op":"memory_read","id":"m-port"}]`)
	blocks := reply.Result.Content
	if reply.Result.IsError || len(blocks) != 1 || !strings.Contains(blocks[0].Text, "Use port 4317.") {
		t.Fatalf("expected memory from the server's config, got %+v", reply.Result)
	}
}

func TestEvalProductionLimits(t *testing.T) {
	runner := defaultEvalRunner("", "", "")
	if runner.total != 5*time.Second || runner.idle != 2*time.Second ||
		runner.maxBytes != 64*1024 || runner.maxLines != 500 {
		t.Fatalf("production limits differ from the documented defaults: %+v", runner)
	}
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
		{"total", 250 * time.Millisecond, time.Minute, errEvalTime},
		{"idle", time.Minute, 250 * time.Millisecond, errEvalIdle},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runner := evalBlockedRunner(t, "")
			runner.total, runner.idle = tc.total, tc.idle
			// The watchdog is only a failure bound. A slow launch must not
			// turn the expected deadline into a missing readiness receipt.
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			_, runErr := runner.run(ctx, []evalOperation{{Op: evalRead, Path: "x"}})
			if !errors.Is(runErr, tc.cap) {
				t.Fatalf("expected %v, got %v", tc.cap, runErr)
			}
		})
	}
}

func evalBlockedRunner(t *testing.T, ready string) evalRunner {
	t.Helper()
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "wait"), 0600); err != nil {
		t.Fatal(err)
	}
	// The worker waits in the kernel for a FIFO writer, with no busy loop.
	evalTestWrite(t, dir, "block", "#!/bin/sh\n"+ready+"exec /bin/cat wait\n", 0700)
	runner := evalTestRunner(t, filepath.Join(dir, "block"), dir, dir)
	runner.total, runner.idle = time.Minute, time.Minute
	return runner
}

func TestEvalCancellationReapsRunningProcess(t *testing.T) {
	runner := evalBlockedRunner(t, "printf '%s\\n' \"$$\" > ready || exit 1\n")
	path := filepath.Join(runner.root, "ready")
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	ready, err := os.OpenFile(path, os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer ready.Close()
	watchdog, stop := context.WithTimeout(t.Context(), 30*time.Second)
	defer stop()
	// macOS named FIFOs do not support Go file deadlines. Wake the reader
	// with an empty receipt if the watchdog fires before the child is ready.
	woke := make(chan struct{})
	wake := context.AfterFunc(watchdog, func() {
		defer close(woke)
		if _, err := ready.WriteString("\n"); err != nil {
			t.Errorf("wake readiness reader: %v", err)
		}
	})
	defer func() {
		if !wake() {
			<-woke
		}
	}()
	ctx, cancel := context.WithCancel(watchdog)
	done := make(chan struct{})
	var result error
	go func() {
		_, result = runner.run(ctx, []evalOperation{{Op: evalRead, Path: "x"}})
		close(done)
	}()
	defer func() {
		cancel()
		<-done
	}()
	line, err := bufio.NewReader(ready).ReadString('\n')
	if watchdog.Err() != nil {
		t.Fatalf("worker did not signal readiness before watchdog: %v", watchdog.Err())
	}
	if err != nil {
		t.Fatalf("worker did not signal readiness: %v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(line))
	if err != nil || pid < 1 {
		t.Fatalf("invalid child PID: %q", line)
	}
	cancel()
	<-done
	if !errors.Is(result, context.Canceled) {
		t.Fatalf("expected cancellation after readiness, got %v", result)
	}
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("child was not killed and reaped: %v", err)
	}
}
