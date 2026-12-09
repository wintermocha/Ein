package recall

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"ein.local/sniffer/internal/model"
)

func TestAutomaticRecallFinishesWhenEverySelectedMemoryExpired(t *testing.T) {
	f := newRecallFixture(t)
	f.box.change(func(s *model.Snapshot) { s.Memories[0].Expires = "2000-01-01T00:00:00Z" })
	b, _ := beginRecall(t, f, "expired-only")
	snap, err := f.box.read(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	completeRecall(t, f.s, b, chooseRecall(snap.Memories[0]), "none_selected")
	// A finished request is not resumed for the same event; an unfinished one would be.
	again, r := beginRecall(t, f, "expired-only")
	if r.Status == "active" || again.RequestID == b.RequestID {
		t.Fatalf("expired-only completion left the request unfinished: %+v", r)
	}
}

func TestAutomaticRecallSkipsExpiredMemoryAndItsOverride(t *testing.T) {
	f := newRecallFixture(t)
	f.box.change(func(s *model.Snapshot) {
		s.Memories[0].Expires = "2000-01-01T00:00:00Z"
		s.Memories[0].Key = "retry"
		s.Memories[1].Key = "retry"
	})
	b, _ := beginRecall(t, f, "expiry")
	found := callRecallTool(t, f.s, b, "memory_search", `{"query":"retry"}`)
	hits, err := json.Marshal(found)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(hits), `"m-local"`) || !strings.Contains(string(hits), `"m-team"`) {
		t.Errorf("search must ignore the expired override: %s", hits)
	}
	if _, err := f.s.Tool(context.Background(), b, "memory_read", json.RawMessage(`{"id":"m-local"}`)); err == nil {
		t.Error("reading expired ID through automatic tool succeeded")
	}
	snap, err := f.box.read(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	out := completeRecall(t, f.s, b, chooseRecall(snap.Memories[0], snap.Memories[1]), "claimed")
	if strings.Contains(out.Context, "Fictional local retry rule.") || !strings.Contains(out.Context, "Fictional team retry rule.") {
		t.Fatalf("unexpected injected context: %s", out.Context)
	}
}
