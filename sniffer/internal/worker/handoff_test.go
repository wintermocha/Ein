package worker

import (
	"strings"
	"testing"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/host"
)

func TestHandoffNoticeThresholds(t *testing.T) {
	on := config.Handoff{Enabled: true, ContextPercent: 80, ContextTokens: 200_000, CostUSD: 5}
	cost := func(v float64) *float64 { return &v }
	for _, tt := range []struct {
		name  string
		c     config.Handoff
		u     ContextUsage
		shown bool
	}{
		{"below every threshold", on, ContextUsage{Tokens: 150_000, Percent: 75, CostUSD: cost(4.99)}, false},
		{"token threshold without a window", on, ContextUsage{Tokens: 200_000}, true},
		{"percent threshold", on, ContextUsage{Tokens: 160_000, Percent: 80}, true},
		{"cost threshold", on, ContextUsage{Tokens: 10, Percent: 1, CostUSD: cost(5)}, true},
		{"no cost estimate skips the cost condition", config.Handoff{Enabled: true, CostUSD: 0.01}, ContextUsage{Tokens: 1}, false},
		{"zero thresholds are off", config.Handoff{Enabled: true}, ContextUsage{Tokens: 1 << 40, Percent: 100, CostUSD: cost(1e5)}, false},
		{"disabled", config.Handoff{ContextPercent: 1, ContextTokens: 1, CostUSD: 0.01}, ContextUsage{Tokens: 1 << 40, Percent: 100, CostUSD: cost(1e5)}, false},
	} {
		notice := HandoffNotice(tt.c, tt.u)
		if (notice != "") != tt.shown || (tt.shown && !strings.Contains(notice, "ein handoff")) {
			t.Errorf("%s: notice %q", tt.name, notice)
		}
	}
}

func TestCodexHandoffNoticeShowsOncePerConversationAtStop(t *testing.T) {
	f := newEngineFixture(t, "codex", nil)
	usage := func(id string, tokens int64) host.Event {
		v := f.event(id, "")
		v.Name, v.ContextTokens = "PostModelRequest", tokens
		return v
	}
	stop := func(id string) host.Event {
		v := f.event(id, "")
		v.Name, v.Cancel = "Stop", true
		return v
	}
	handleHookOK(t, f.e, usage("small", 1_000))
	if out := handleHookOK(t, f.e, stop("stop-small")); out.Notice != "" {
		t.Fatalf("below threshold: %q", out.Notice)
	}
	if out := handleHookOK(t, f.e, usage("large", 250_000)); out.Notice != "" || out.Status != "observed" {
		t.Fatalf("model request must only observe: %+v", out)
	}
	if out := handleHookOK(t, f.e, stop("stop-large")); !strings.Contains(out.Notice, "ein handoff") {
		t.Fatalf("crossed threshold without notice: %+v", out)
	}
	handleHookOK(t, f.e, usage("larger", 300_000))
	if out := handleHookOK(t, f.e, stop("stop-again")); out.Notice != "" {
		t.Fatalf("repeated notice in one session: %q", out.Notice)
	}
	other := usage("other", 250_000)
	other.ConversationID = "another-session"
	handleHookOK(t, f.e, other)
	otherStop := stop("other-stop")
	otherStop.ConversationID = "another-session"
	if out := handleHookOK(t, f.e, otherStop); out.Notice == "" {
		t.Fatal("a different session must get its own notice")
	}
}

func TestCodexHandoffNoticeDisabled(t *testing.T) {
	f := newEngineFixture(t, "codex", nil)
	f.e.Handoff.Enabled = false
	v := f.event("usage", "")
	v.Name, v.ContextTokens = "PostModelRequest", 1<<40
	handleHookOK(t, f.e, v)
	stop := f.event("stop", "")
	stop.Name, stop.Cancel = "Stop", true
	if out := handleHookOK(t, f.e, stop); out.Notice != "" {
		t.Fatalf("disabled config showed %q", out.Notice)
	}
}

func TestCodexHandoffNoticeIgnoresSamplesFromEarlierTurnsAndBeforeCompaction(t *testing.T) {
	f := newEngineFixture(t, "codex", nil)
	usage := func(id, turn string, tokens int64) host.Event {
		v := f.event(id, "")
		v.Name, v.TurnID, v.ContextTokens = "PostModelRequest", turn, tokens
		return v
	}
	stop := func(id, turn string) host.Event {
		v := f.event(id, "")
		v.Name, v.TurnID, v.Cancel = "Stop", turn, true
		return v
	}
	handleHookOK(t, f.e, usage("large-1", "turn-1", 250_000))
	if out := handleHookOK(t, f.e, stop("stop-2", "turn-2")); out.Notice != "" {
		t.Fatalf("an earlier turn's sample showed a notice: %q", out.Notice)
	}
	handleHookOK(t, f.e, usage("large-3", "turn-3", 250_000))
	compact := f.event("compact", "")
	compact.Name, compact.TurnID, compact.EpochReset = "PreCompact", "turn-3", true
	handleHookOK(t, f.e, compact)
	if out := handleHookOK(t, f.e, stop("stop-3", "turn-3")); out.Notice != "" {
		t.Fatalf("a sample from before compaction showed a notice: %q", out.Notice)
	}
	handleHookOK(t, f.e, usage("large-4", "turn-4", 250_000))
	if out := handleHookOK(t, f.e, stop("stop-4", "turn-4")); !strings.Contains(out.Notice, "ein handoff") {
		t.Fatalf("the once-per-session notice was spent without being shown: %+v", out)
	}
}
