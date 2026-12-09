package app

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"

	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/store"
)

func TestAgentCLICannotChangeHumanOwnedMemoryAndHasNoHumanWritePath(t *testing.T) {
	p, _, m := fixture(t)
	run := func(input string, args ...string) error {
		var out bytes.Buffer
		return Run(append([]string{"--home", p.Home, "memory"}, args...), strings.NewReader(input), &out, io.Discard)
	}
	current := func() model.Memory {
		return parseCommand[model.Memory](t, memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", m.ID))
	}
	seed := current()
	seed.By = model.ByHuman
	if _, err := store.New(p.Store, p.State).As(store.Writer{Human: true}).Save(context.Background(), seed, seed.Revision, "seed-human"); err != nil {
		t.Fatal(err)
	}
	owned := current()
	if owned.By != model.ByHuman {
		t.Fatalf("seeded memory by %q", owned.By)
	}
	md := memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", m.ID, "--format", "markdown")
	edited := strings.Replace(md, owned.Body, "에이전트가 바꾼 본문", 1)
	if err := run(edited, "save", "--project", "app", "--input", "-", "--if-revision", owned.Revision, "--request-id", "agent-edit"); err == nil || !strings.Contains(err.Error(), "by: human") {
		t.Fatalf("agent save over a human memory error = %v", err)
	}
	if err := run("", "promote", "--project", "app", "--id", m.ID, "--to", "global", "--if-revision", owned.Revision, "--request-id", "agent-move", "--apply"); err == nil || !strings.Contains(err.Error(), "by: human") {
		t.Fatalf("agent promote of a human memory error = %v", err)
	}
	if err := run(md, "human", "save", "--project", "app", "--input", "-", "--if-revision", owned.Revision, "--request-id", "human-cli"); err == nil {
		t.Fatal("a human write command exists before an owner-approved path does")
	}
	if got := current(); got.Revision != owned.Revision {
		t.Fatalf("agent attempts changed the memory: %+v", got)
	}
}
