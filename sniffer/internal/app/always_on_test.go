package app

import (
	"strings"
	"testing"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/native"
	"ein.local/sniffer/internal/recall"
	"ein.local/sniffer/internal/store"
)

func TestCLIUpdatesAlwaysOnWithoutChangingContentHash(t *testing.T) {
	p, _, original := fixture(t)
	read := func(format string) string {
		return memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", original.ID, "--format", format)
	}
	save := func(document, revision, request string) {
		memoryCommand(t, p.Home, document, "save", "--project", "app", "--input", "-", "--if-revision", revision, "--request-id", request)
	}
	legacy := read("markdown")
	if strings.Contains(legacy, "always_on:") || original.AlwaysOn {
		t.Fatal("ordinary memory unexpectedly opted in")
	}
	save(strings.Replace(legacy, "\n---\n", "\nalways_on: true\n---\n", 1), original.Revision, "opt-in")
	enabled := parseCommand[model.Memory](t, read("json"))
	if !enabled.AlwaysOn || enabled.Revision == original.Revision || enabled.ContentHash != original.ContentHash || enabled.N != original.N {
		t.Fatal("opt-in did not persist as a metadata-only revision")
	}
	document := read("markdown")
	if !strings.Contains(document, "\nalways_on: true\n") {
		t.Fatal("Markdown output omitted the enabled flag")
	}
	save(strings.Replace(document, "always_on: true", "always_on: false", 1), enabled.Revision, "opt-out")
	disabled := parseCommand[model.Memory](t, read("json"))
	if disabled.AlwaysOn || disabled.Revision != original.Revision || disabled.ContentHash != original.ContentHash || read("markdown") != legacy {
		t.Fatal("explicit opt-out did not restore the original memory")
	}
}

func TestWorkerReusesOnlyCurrentBoundSnapshot(t *testing.T) {
	p, project, m := fixture(t)
	load := (app{paths: p}).workerSnapshots(projectBinding{id: "app", workspace: project})
	first, err := load(t.Context())
	if err != nil || len(first.Memories) != 1 {
		t.Fatal("initial read", err)
	}
	second, err := load(t.Context())
	if err != nil || &first.Memories[0] != &second.Memories[0] {
		t.Fatal("unchanged view was reloaded", err)
	}
	m.AlwaysOn = true
	if _, err := store.New(p.Store, p.State).Save(t.Context(), m, m.Revision, "change-default"); err != nil {
		t.Fatal(err)
	}
	next, err := load(t.Context())
	if err != nil || next.Commit == first.Commit || len(next.Memories) != 1 || !next.Memories[0].AlwaysOn {
		t.Fatal("stale view after commit", err)
	}
	if err := config.Update(p, func(c *config.Config) error { c.Projects = nil; return nil }); err != nil {
		t.Fatal(err)
	}
	if _, err := load(t.Context()); err == nil {
		t.Fatal("view survived revocation")
	}
}

func TestClaudeBridgeInitialSelectionAndCarry(t *testing.T) {
	p, project, m := fixture(t)
	b := recall.Binding{Host: "claude", ConversationID: "main", Cwd: project, EventID: "old"}
	begun, err := bridgeCall(t, p, "begin", recall.BeginInput{Binding: b, Query: "development port"})
	if err != nil {
		t.Fatal(err)
	}
	b.RequestID = begun["request_id"].(string)
	if _, err := bridgeCall(t, p, "cancel", bridgeInput{Binding: b}); err != nil {
		t.Fatal(err)
	}
	epoch := int(begun["epoch"].(float64))
	in := bridgeInput{Binding: recall.Binding{Host: "claude", ConversationID: "main", Cwd: project, EventID: "new"}, Query: "development port",
		PriorRequestID: b.RequestID, PriorEpoch: &epoch, Carry: []native.Reference{{ID: m.ID, Revision: m.Revision}}}
	result, err := bridgeCall(t, p, "bootstrap", in)
	if err != nil || result["status"] != "claimed" || result["context"] != recall.Format([]model.Memory{m}) {
		t.Fatal("missing carry", err)
	}
	m.AlwaysOn = true
	if _, err := store.New(p.Store, p.State).Save(t.Context(), m, m.Revision, "enable"); err != nil {
		t.Fatal(err)
	}
	in = bridgeInput{Binding: recall.Binding{Host: "claude", ConversationID: "fresh", Cwd: project, EventID: "start"}}
	pre, err := bridgeCall(t, p, "prepare", in)
	if err != nil || pre["status"] != "prepared" || pre["context"] != nil || pre["delivery_id"] != nil {
		t.Fatal("preparation claimed a delivery", err)
	}
	in.Prepared = []native.Reference{{ID: m.ID, Revision: pre["references"].([]any)[0].(map[string]any)["revision"].(string)}}
	m.Revision = in.Prepared[0].Revision
	out, err := bridgeCall(t, p, "bootstrap", in)
	if err != nil || out["status"] != "claimed" || out["context"] != recall.Format([]model.Memory{m}) {
		t.Fatal("missing default", err)
	}
	in.AgentID = "reader"
	if _, err := bridgeCall(t, p, "bootstrap", in); err == nil {
		t.Fatal("child can request main bootstrap")
	}
}
