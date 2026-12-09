package app

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"

	"ein.local/sniffer/internal/model"
)

func TestHumanMemoryCLIIsPersonOnlyAndBlocksAgentEdits(t *testing.T) {
	p, _, m := fixture(t)
	for _, name := range append(append([]string{}, agentSessionEnv...), boundSessionEnv...) {
		t.Setenv(name, "")
	}
	terminal := false
	restore := interactive
	interactive = func(io.Reader) bool { return terminal }
	t.Cleanup(func() { interactive = restore })
	run := func(input string, args ...string) (string, error) {
		var out bytes.Buffer
		err := Run(append([]string{"--home", p.Home, "memory"}, args...), strings.NewReader(input), &out, io.Discard)
		return out.String(), err
	}
	current := func() model.Memory {
		return parseCommand[model.Memory](t, memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", m.ID))
	}
	md := memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", m.ID, "--format", "markdown")
	humanSave := func(request string) error {
		_, err := run(md, "human", "save", "--project", "app", "--input", "-", "--if-revision", current().Revision, "--request-id", request)
		return err
	}
	if err := humanSave("human-no-tty"); !errors.Is(err, errHumanOnly) {
		t.Fatalf("human save without a terminal error = %v", err)
	}
	terminal = true
	t.Setenv("CLAUDECODE", "1")
	if err := humanSave("human-in-agent"); !errors.Is(err, errHumanOnly) {
		t.Fatalf("human save inside an agent session error = %v", err)
	}
	t.Setenv("CLAUDECODE", "")
	if err := humanSave("human-ok"); err != nil {
		t.Fatal(err)
	}
	owned := current()
	if owned.By != model.ByHuman {
		t.Fatalf("human save stamped by %q", owned.By)
	}
	edited := strings.Replace(md, m.Body, "에이전트가 바꾼 본문", 1)
	if _, err := run(edited, "save", "--project", "app", "--input", "-", "--if-revision", owned.Revision, "--request-id", "agent-edit"); err == nil || !strings.Contains(err.Error(), "by: human") {
		t.Fatalf("agent save over a human memory error = %v", err)
	}
	if _, err := run("", "promote", "--project", "app", "--id", m.ID, "--to", "global", "--if-revision", owned.Revision, "--request-id", "agent-move", "--apply"); err == nil || !strings.Contains(err.Error(), "by: human") {
		t.Fatalf("agent promote of a human memory error = %v", err)
	}
	if got := current(); got.Revision != owned.Revision {
		t.Fatalf("agent attempts changed the memory: %+v", got)
	}
	if _, err := run("", "human", "release", "--project", "app", "--id", m.ID, "--if-revision", owned.Revision, "--request-id", "human-release"); err != nil {
		t.Fatal(err)
	}
	if got := current(); got.By != model.ByAgent || got.N != 0 || got.Body != owned.Body {
		t.Fatalf("released memory = %+v", got)
	}
}
