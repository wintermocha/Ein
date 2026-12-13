package recall

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"ein.local/sniffer/internal/ledger"
	"ein.local/sniffer/internal/model"
)

func TestPreparedDefaultsRecheckScopeExpiryKeyAndRevision(t *testing.T) {
	f := newRecallFixture(t)
	f.box.change(func(s *model.Snapshot) {
		for i := range s.Memories {
			s.Memories[i].AlwaysOn = true
		}
		s.Memories[1].Key = "shared"
		s.Memories[2].Key = "shared"
	})
	pre, err := f.s.Prepare(t.Context(), f.binding)
	if err != nil || !slices.Equal(pre.References, chooseRecall(f.box.s.Memories[:2]...).References) ||
		pre.DeliveryID != "" || pre.Context != "" {
		t.Fatalf("unexpected preparation: %+v, %v", pre, err)
	}
	f.box.change(func(s *model.Snapshot) {
		s.Memories[0].Body = "Revised local content"
		s.Memories[0].Revision = strings.Repeat("a", 40)
		s.Memories[1].Expires = "2000-01-01T00:00:00Z"
	})
	b := f.binding
	b.EventID = "new"
	out, err := f.s.Bootstrap(t.Context(), b, "", nil, pre.References)
	want := Format([]model.Memory{f.box.s.Memories[0], f.box.s.Memories[2]})
	if err != nil || out.Context != want {
		t.Fatalf("wrong initial selection: %s %v", out.Status, err)
	}
	b.EventID = "next"
	if again, err := f.s.Bootstrap(t.Context(), b, "", nil, pre.References); err != nil || again.Context != "" {
		t.Fatalf("unacknowledged content repeated: %s %v", again.Status, err)
	}
	if err := f.s.Ack(b, out.DeliveryID, out.Epoch, "emitted"); err != nil {
		t.Fatal(err)
	}
}

func TestAlwaysOnUsesEffectiveKeyBeforeOptIn(t *testing.T) {
	for _, scenario := range []string{"unmarked-override", "human-ancestor", "ambiguous"} {
		t.Run(scenario, func(t *testing.T) {
			f := newRecallFixture(t)
			f.box.change(func(s *model.Snapshot) {
				s.Memories[2].AlwaysOn = true
				s.Memories[0].Key, s.Memories[2].Key = "topic", "topic"
				s.Memories[1].AlwaysOn = true
				switch scenario {
				case "human-ancestor":
					s.Memories[2].By = "human"
					s.Memories[0].AlwaysOn = true
				case "ambiguous":
					s.Memories[2].ScopeID = s.Memories[0].ScopeID
					s.Memories[0].AlwaysOn = true
				}
			})
			b := f.binding
			b.EventID = "prompt"
			out, err := f.s.Bootstrap(t.Context(), b, "", nil, nil)
			want := []model.Memory{f.box.s.Memories[1]}
			if scenario == "human-ancestor" {
				want = append(want, f.box.s.Memories[2])
			}
			if err != nil || out.Context != Format(want) {
				t.Fatalf("incorrect key resolution: %s %v", out.Status, err)
			}
		})
	}
}

func TestInitialDeliveryAppliesBudgetsAfterRemovingSeenNotes(t *testing.T) {
	f := newRecallFixture(t)
	f.s.Config.Recall.OutputCount = 1
	f.s.Config.Recall.OutputBytes = 750
	f.box.change(func(s *model.Snapshot) {
		s.Memories[0].AlwaysOn = true
		s.Memories[0].Description = strings.Repeat("글", 200)
		s.Memories[1].AlwaysOn = true
		s.Memories[2].AlwaysOn = true
	})
	b := f.binding
	pre, err := f.s.Prepare(t.Context(), b)
	if err != nil || len(pre.References) != 1 || pre.References[0].ID != "m-team" {
		t.Fatalf("preparation budget: %+v %v", pre, err)
	}
	for _, id := range []string{"m-team", "m-global"} {
		b.EventID = id
		out, err := f.s.Bootstrap(t.Context(), b, "", nil, pre.References)
		if err != nil || len(out.Context) > 750 || !strings.Contains(out.Context, id) || strings.Count(out.Context, `"id":`) != 1 {
			t.Fatalf("budget for %s: %s, %v", id, out.Status, err)
		}
	}
}

func TestInitialSelectionCrossesLedgerBatchBoundary(t *testing.T) {
	f := newRecallFixture(t)
	f.s.Config.Recall.OutputBytes = 750
	f.box.change(func(s *model.Snapshot) {
		s.Memories[1].AlwaysOn = true
		for i := range ledger.MaxCandidates {
			m := s.Memories[0]
			m.ID = fmt.Sprintf("large-%04d", i)
			m.AlwaysOn = true
			m.Description = strings.Repeat("글", 200)
			s.Memories = append(s.Memories, m)
		}
	})
	b := f.binding
	b.EventID = "large-store"
	out, err := f.s.Bootstrap(t.Context(), b, "", nil, nil)
	if err != nil || !strings.Contains(out.Context, "m-team") || len(out.Context) > 750 {
		t.Fatalf("missing eligible note after full batch: %s %v", out.Status, err)
	}
}

func TestClaudePendingReferencesBoundToSourceBeforeNextBegin(t *testing.T) {
	for _, scenario := range []string{"matching", "other-request", "other-epoch", "scope-changed", "expired", "replaced", "malformed", "unrelated"} {
		t.Run(scenario, func(t *testing.T) {
			f := newRecallFixture(t)
			b, begin := beginRecall(t, f, "source")
			decision := chooseRecall(f.box.s.Memories[0])
			if _, err := f.s.Cancel(b, false); err != nil {
				t.Fatal(err)
			}
			p := &Pending{RequestID: b.RequestID, Epoch: &begin.Epoch, Decision: decision}
			query := "retry"
			switch scenario {
			case "other-request":
				p.RequestID = "unknown"
			case "other-epoch":
				begin.Epoch++
			case "scope-changed":
				f.box.change(func(s *model.Snapshot) { s.Registry.Scopes[2].Parent = "global" })
			case "expired":
				f.box.change(func(s *model.Snapshot) { s.Memories[0].Expires = "2000-01-01T00:00:00Z" })
			case "replaced":
				beginRecall(t, f, "replacement")
			case "malformed":
				p.Decision.References = append(p.Decision.References, decision.References[0])
			case "unrelated":
				query = "astronomy"
			}
			next := f.binding
			next.EventID = "next"
			out, err := f.s.Bootstrap(t.Context(), next, query, p, nil)
			if err != nil || strings.Contains(out.Context, "m-local") != (scenario == "matching") {
				t.Fatalf("carry validation: %s %v", out.Status, err)
			}
		})
	}
}

func TestLongTurnKeepsCarryWithoutExtendingReaderAccess(t *testing.T) {
	for _, adapter := range []string{"worker", "claude"} {
		t.Run(adapter, func(t *testing.T) {
			f := newRecallFixture(t)
			if adapter == "worker" {
				f.binding.Host = "codex"
			}
			b, begin := beginRecall(t, f, "long")
			_, key, _, err := f.s.resolve(b)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(f.s.Paths.State, "sessions", key+".json")
			a, err := readActive(path)
			if err != nil {
				t.Fatal(err)
			}
			a.Expires = time.Now().Add(-time.Minute).Unix()
			if err := writeActive(path, a); err != nil {
				t.Fatal(err)
			}
			p := &Pending{RequestID: b.RequestID, Decision: chooseRecall(f.box.s.Memories[0])}
			if _, err := f.s.Tool(t.Context(), b, "memory_context", []byte(`{}`)); err == nil {
				t.Fatal("expired reader could still use tools")
			}
			completeRecall(t, f.s, b, p.Decision, "stale")
			if adapter == "claude" {
				if _, err := f.s.Cancel(b, false); err != nil {
					t.Fatal(err)
				}
				p.Epoch = &begin.Epoch
			}
			next := f.binding
			next.EventID = "immediate-follow-up"
			out, err := f.s.Bootstrap(t.Context(), next, "retry", p, nil)
			if err != nil || out.Status != "claimed" || out.Context != Format(f.box.s.Memories[:1]) {
				t.Fatalf("lost carry after long turn: %s %v", out.Status, err)
			}
		})
	}
}

func TestInitialAckCanFollowCancelledBackgroundReader(t *testing.T) {
	f := newRecallFixture(t)
	f.box.change(func(s *model.Snapshot) { s.Memories[0].AlwaysOn = true })
	b, _ := beginRecall(t, f, "older")
	next := f.binding
	next.EventID = "new-event"
	out, err := f.s.Bootstrap(t.Context(), next, "", nil, nil)
	if err != nil || out.DeliveryID == "" {
		t.Fatal(out.Status, err)
	}
	if _, err := f.s.Cancel(b, false); err != nil {
		t.Fatal(err)
	}
	if err := f.s.Ack(next, out.DeliveryID, out.Epoch, "emitted"); err != nil {
		t.Fatal(err)
	}
	paths, err := filepath.Glob(filepath.Join(f.s.Paths.State, "deliveries", "*.json"))
	if err != nil || len(paths) != 1 {
		t.Fatal("missing delivery ledger", err)
	}
	data, err := os.ReadFile(paths[0])
	if err != nil || !strings.Contains(string(data), `"emitted"`) || strings.Contains(string(data), "Fictional") {
		t.Fatal("delivery not acknowledged or contains raw text", err)
	}
	if got, err := f.s.Bootstrap(t.Context(), next, "", nil, nil); err != nil || got.Context != "" {
		t.Fatalf("duplicate event: %s %v", got.Status, err)
	}
}
