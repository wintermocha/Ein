package ledger

import (
	"context"
	"testing"

	"ein.local/sniffer/internal/model"
)

func TestAutomaticClaimRefreshesReferencesOnce(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*model.Memory)
	}{
		{"extend-expiry", func(m *model.Memory) { m.Expires = "9999-01-01T00:00:00Z" }},
		{"promote", func(m *model.Memory) { m.ScopeID = "global" }},
		{"revision-only", func(m *model.Memory) {}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir, s, m := privateDir(t), sampleSession(), sampleMemory()
			m.Expires = "9998-01-01T00:00:00Z"
			claim := func(event string, want int) {
				t.Helper()
				l := New(dir)
				unseen, err := l.FilterUnseen(s, []model.Memory{m})
				if err != nil || len(unseen) != want {
					t.Fatalf("%s: unseen = %d, want %d, err = %v", event, len(unseen), want, err)
				}
				d, err := l.ClaimAutomatic(context.Background(), s, ClaimRequest{
					Owner: "worker", EventID: event, Memories: []model.Memory{m},
				})
				if err != nil || len(d.Memories) != want {
					t.Fatalf("%s: claimed = %d, want %d, err = %v", event, len(d.Memories), want, err)
				}
				if want > 0 {
					if err := l.Emitted(s, d.ID, "worker"); err != nil {
						t.Fatal(err)
					}
				}
			}
			claim("initial", 1)
			claim("unchanged", 0)
			m.Revision = "blob-after"
			tc.change(&m)
			claim("updated", 1)
			claim("repeat", 0)
			if got := mustClaim(t, New(dir), s, "manual", "full", []model.Memory{m}, false); len(got.Memories) != 1 {
				t.Fatal("summaries blocked the first full recall")
			}
			m.Revision = "blob-after-full"
			claim("updated-again", 1)
			if got := mustClaim(t, New(dir), s, "manual", "full-repeat", []model.Memory{m}, false); len(got.Memories) != 0 {
				t.Fatal("reference changes repeated unchanged full text")
			}
		})
	}
}

func TestLegacyReceiptsDistinguishSummariesFromFullText(t *testing.T) {
	l, s, m := New(privateDir(t)), sampleSession(), sampleMemory()
	d := mustClaim(t, l, s, "worker", "legacy", []model.Memory{m}, false)
	key, err := baseKey(s)
	if err != nil {
		t.Fatal(err)
	}
	st := mustState(t, l, s)
	r := st.Deliveries[d.ID]
	r.Memories[0].ReferenceHash = ""
	for _, summary := range []bool{false, true} {
		r.SummaryOnly = summary
		st.Deliveries[d.ID] = r
		if err := l.write(context.Background(), key, st); err != nil {
			t.Fatal(err)
		}
		unseen, err := l.FilterUnseen(s, []model.Memory{m})
		if err != nil || (len(unseen) == 1) != summary {
			t.Fatalf("legacy summary=%v: unseen = %d, err = %v", summary, len(unseen), err)
		}
	}
	r.Memories[0].ReferenceHash = "invalid"
	st.Deliveries[d.ID] = r
	if err := validateState(st, key); err != ErrCorrupt {
		t.Fatalf("invalid reference hash accepted: %v", err)
	}
}
