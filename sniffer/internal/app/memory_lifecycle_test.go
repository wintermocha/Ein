package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"reflect"
	"strings"
	"testing"

	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/store"
)

func memoryCommand(t *testing.T, home, input string, args ...string) string {
	t.Helper()
	var out bytes.Buffer
	if err := Run(append([]string{"--home", home, "memory"}, args...), strings.NewReader(input), &out, io.Discard); err != nil {
		t.Fatalf("memory %v: %v", args, err)
	}
	return out.String()
}

func parseCommand[T any](t *testing.T, output string) T {
	t.Helper()
	var result T
	if err := json.Unmarshal([]byte(output), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestCLIListsAndRenewsExpiredMemory(t *testing.T) {
	p, _, m := fixture(t)
	const old = "2000-01-01T00:00:00Z"
	const future = "9999-01-01T00:00:00Z"
	md := memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", m.ID, "--format", "markdown")
	md = strings.Replace(md, "\n---\n", "\nexpires: "+old+"\n---\n", 1)
	save := func(md, revision, request string) {
		memoryCommand(t, p.Home, md, "save", "--project", "app", "--input", "-", "--if-revision", revision, "--request-id", request)
	}
	expired := func() []model.Memory {
		out := memoryCommand(t, p.Home, "", "list", "--project", "app", "--expired")
		return parseCommand[struct{ Memories []model.Memory }](t, out).Memories
	}
	save(md, m.Revision, "expire-port")
	list := expired()
	if len(list) != 1 || list[0].ID != m.ID || list[0].Expires != old {
		t.Fatalf("expired list = %+v", list)
	}
	if out, err := cli(t, p.Home, "memory", "read", "--project", "app", "--id", m.ID, "--if-revision", list[0].Revision); err == nil || out != "" {
		t.Fatal("a matching revision allowed an expired reference")
	}
	save(strings.Replace(md, old, future, 1), list[0].Revision, "renew-port")
	if got := expired(); len(got) != 0 {
		t.Fatalf("renewed memory remains expired: %+v", got)
	}
	hits := memoryCommand(t, p.Home, "", "search", "--project", "app", "--query", "development port")
	if !strings.Contains(hits, `"m-port"`) {
		t.Fatalf("renewed memory did not return to search: %s", hits)
	}
}

func TestCLIReadReferenceChecksCurrentBindingAndVersion(t *testing.T) {
	p, project, m := fixture(t)
	t.Chdir(project)
	lookup := func(id, revision string) (string, error) {
		return cli(t, p.Home, "memory", "read", "--id", id, "--if-revision", revision, "--format", "markdown")
	}
	if out, err := lookup(m.ID, m.Revision); err != nil || !strings.Contains(out, m.Body) {
		t.Fatalf("matching reference did not return full Markdown: %v", err)
	}
	for _, ref := range [][2]string{{"missing", m.Revision}, {m.ID, ""}, {m.ID, "new"}} {
		if out, err := lookup(ref[0], ref[1]); err == nil || out != "" {
			t.Fatal("unavailable reference returned content")
		}
	}
	t.Setenv("EIN_SNIFFER_EXPECT_PROJECT", "other")
	if out, err := lookup(m.ID, m.Revision); err == nil || out != "" {
		t.Fatal("a different turn binding allowed a read")
	}
	t.Setenv("EIN_SNIFFER_EXPECT_PROJECT", "app")
	m.Body = "Updated port 4201."
	if _, err := store.New(p.Store, p.State).Save(context.Background(), m, m.Revision, "change-port"); err != nil {
		t.Fatal(err)
	}
	if out, err := lookup(m.ID, m.Revision); err == nil || out != "" {
		t.Fatal("old revision returned new content")
	}
	out := memoryCommand(t, p.Home, "", "read", "--id", m.ID)
	if got := parseCommand[model.Memory](t, out); got.Body != m.Body || got.Revision == m.Revision {
		t.Fatal("ordinary read did not return the updated memory")
	}
}

func TestMCPReaderSearchSkipsExpiredMemory(t *testing.T) {
	p, _, m := fixture(t)
	searchMCP := func() string {
		t.Helper()
		input := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"development port"}}}
`
		var out bytes.Buffer
		if err := Run([]string{"--home", p.Home, "mcp", "--role", "reader", "--project", "app"}, strings.NewReader(input), &out, io.Discard); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	if !strings.Contains(searchMCP(), `m-port`) {
		t.Fatal("active memory missing from MCP search")
	}
	md := memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", m.ID, "--format", "markdown")
	md = strings.Replace(md, "\n---\n", "\nexpires: 2000-01-01T00:00:00Z\n---\n", 1)
	memoryCommand(t, p.Home, md, "save", "--project", "app", "--input", "-", "--if-revision", m.Revision, "--request-id", "expire-for-mcp")
	if out := searchMCP(); strings.Contains(out, `m-port`) {
		t.Fatalf("expired memory returned by MCP search: %s", out)
	}
}

func TestCLIAuditReportsOnlySameScopeDuplicateIDsWithoutWriting(t *testing.T) {
	p, _, m := fixture(t)
	s := store.New(p.Store, p.State)
	for id, scope := range map[string]string{"m-project-copy": "project:app", "m-global-copy": "global"} {
		copy := model.Memory{ID: id, ScopeID: scope, SchemaVersion: 1, Description: "Different description", Body: "\n" + m.Body + "\r\n"}
		if _, err := s.Save(context.Background(), copy, "new", "save-"+id); err != nil {
			t.Fatal(err)
		}
	}
	before, err := s.Snapshot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	output := memoryCommand(t, p.Home, "", "audit", "--project", "app")
	type duplicate struct {
		Scope string   `json:"scope_id"`
		IDs   []string `json:"ids"`
	}
	got := parseCommand[struct{ Duplicates []duplicate }](t, output).Duplicates
	want := []duplicate{{"project:app", []string{"m-port", "m-project-copy"}}}
	if !reflect.DeepEqual(got, want) || strings.Contains(output, m.Body) {
		t.Fatalf("unexpected audit output: %s", output)
	}
	after, err := s.Snapshot(context.Background())
	if err != nil || before.Commit != after.Commit {
		t.Fatalf("audit changed HEAD: %s -> %s (%v)", before.Commit, after.Commit, err)
	}
}
