package worker

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ein.local/sniffer/internal/host"
	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/native"
	"ein.local/sniffer/internal/recall"
)

func TestFirstTurnDeliversMarkedMemoryBeforeHeldAgent(t *testing.T) {
	for _, h := range []string{"codex", "agy"} {
		for _, marked := range []bool{false, true} {
			name := h + "/unmarked"
			if marked {
				name = h + "/marked"
			}
			t.Run(name, func(t *testing.T) {
				started := make(chan struct{})
				f := newEngineFixture(t, h, func(ctx context.Context, _ native.Request, _ native.ToolHandler) (native.Decision, error) {
					close(started)
					<-ctx.Done()
					return native.Decision{}, ctx.Err()
				})
				f.box.change(func(s *model.Snapshot) { s.Memories[0].AlwaysOn = marked })
				prompt := f.event("user", "Write a release headline")
				first := prompt
				if h == "codex" {
					first.Name, first.EventID, first.Query = "SessionStart", "start", ""
				}
				out := budgetReply(t, startBudgetHook(f.e, first))
				want := ""
				if marked {
					want = recall.Format(f.box.snapshot.Memories[:1])
				}
				if out.Context != want || (out.DeliveryID != "") != marked {
					t.Fatalf("first context: %+v", out)
				}
				if marked {
					acknowledge(t, f.e, out)
				}
				if h == "codex" {
					if out := budgetReply(t, startBudgetHook(f.e, prompt)); out.Context != "" || out.Status != "pending" {
						t.Fatalf("prompt fallback duplicated start: %+v", out)
					}
				}
				waitSignal(t, started)
				if out := budgetReply(t, startBudgetHook(f.e, prompt)); out.Context != "" {
					t.Fatalf("replay repeated memory: %+v", out)
				}
			})
		}
	}
}

func TestNextPromptReviewsOnlyNormallyStoppedDecision(t *testing.T) {
	for _, scenario := range []string{"finished-before-stop", "finished-after-stop", "pending", "new-topic", "interrupt", "session-end", "compact", "expired", "changed-revision", "replaced-request", "workspace-changed"} {
		t.Run(scenario, func(t *testing.T) {
			read, release := make(chan struct{}), make(chan struct{})
			f := newEngineFixture(t, "codex", func(ctx context.Context, req native.Request, tools native.ToolHandler) (native.Decision, error) {
				if req.TurnID != "turn-first" {
					return noneDecision(ctx, req, tools)
				}
				d, err := oneDecision(ctx, req, tools)
				close(read)
				select {
				case <-release:
					return d, err
				case <-ctx.Done():
					return native.Decision{}, ctx.Err()
				}
			})
			query := f.event("first", "Check local retry key")
			query.TurnID = "turn-first"
			startRecall(t, f.e, query, read)
			done := currentJobDone(t, f.e, query.ConversationID)
			if scenario != "finished-after-stop" && scenario != "pending" {
				close(release)
				waitSignal(t, done)
			}
			stop := query
			stop.Name, stop.EventID, stop.Query = "Stop", "stop", ""
			if out := handleHookOK(t, f.e, stop); out.Context != "" || out.Status != "stopped" {
				t.Fatal(out)
			}
			if out := handleHookOK(t, f.e, drainEvent(query)); out.Context != "" || out.Status != "cancelled" {
				t.Fatalf("late tool drained a stopped turn: %+v", out)
			}
			if scenario == "finished-after-stop" {
				close(release)
				waitSignal(t, done)
			}
			switch scenario {
			case "interrupt", "session-end", "compact":
				stop.EventID = scenario
				stop.Name = map[string]string{"interrupt": "Interrupt", "session-end": "SessionEnd", "compact": "SessionStart"}[scenario]
				stop.Cancel = scenario != "compact"
				stop.EpochReset = scenario == "compact"
				if out := handleHookOK(t, f.e, stop); out.Context != "" {
					t.Fatal(out)
				}
			case "workspace-changed":
				other := query
				other.WorkspacePaths = []string{f.beta}
				other.Query = "different workspace"
				other.EventID = "workspace-change"
				if _, err := f.e.Handle(context.Background(), other); err == nil {
					t.Fatal("unexpected workspace accepted")
				}
			case "expired":
				f.e.mu.Lock()
				f.e.sessions[query.ConversationID].carryUntil = time.Now().Add(-time.Second)
				f.e.mu.Unlock()
			case "changed-revision":
				f.box.change(func(s *model.Snapshot) { s.Memories[0].Revision = strings.Repeat("c", 40) })
			case "replaced-request":
				f.e.mu.Lock()
				b := f.e.sessions[query.ConversationID].binding
				f.e.mu.Unlock()
				b.EventID = "superseding"
				if _, err := f.e.Core.Begin(context.Background(), recall.BeginInput{Binding: b, Query: "other request"}); err != nil {
					t.Fatal(err)
				}
			}
			next := f.event("next", "retry key")
			if scenario == "new-topic" {
				next.Query = "astronomy"
			}
			next.TurnID = "turn-next"
			out := budgetReply(t, startBudgetHook(f.e, next))
			want := scenario == "finished-before-stop" || scenario == "finished-after-stop"
			wantContext := ""
			if want {
				wantContext = recall.Format(f.box.snapshot.Memories[:1])
			}
			if (out.DeliveryID != "") != want || out.Context != wantContext {
				t.Fatalf("carry: %+v", out)
			}
			if want {
				acknowledge(t, f.e, out)
			} else {
				assertUnclaimed(t, f)
			}
			if scenario == "pending" {
				waitSignal(t, done)
			}
			if out := handleHookOK(t, f.e, next); out.Context != "" {
				t.Fatalf("replayed prompt: %+v", out)
			}
			third := f.event("third", "retry key")
			third.TurnID = "turn-third"
			if out := handleHookOK(t, f.e, third); out.Context != "" {
				t.Fatalf("carried beyond next request: %+v", out)
			}
		})
	}
}

func TestBootstrapFailureStillStartsBackgroundRecall(t *testing.T) {
	for _, scenario := range []string{"deadline", "read-error"} {
		t.Run(scenario, func(t *testing.T) {
			f := newEngineFixture(t, "codex", oneDecision)
			var calls atomic.Int32
			f.e.Core.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
				if calls.Add(1) == 1 {
					if scenario == "deadline" {
						<-ctx.Done()
						return model.Snapshot{}, ctx.Err()
					}
					return model.Snapshot{}, errors.New("first local lookup failed")
				}
				return f.box.read(ctx)
			}
			f.e.Limits.WaitMillis = pendingHookWaitMillis
			prompt := f.event("first", "retry key")
			if out := budgetReply(t, startBudgetHook(f.e, prompt)); out.Status != "pending" || out.Context != "" {
				t.Fatalf("bootstrap did not fail open: %s", out.Status)
			}
			f.e.Limits.WaitMillis = completionHookWaitMillis
			stop := f.event("stop", "")
			stop.Name = "Stop"
			if out := handleHookOK(t, f.e, stop); out.Status != "stopped" {
				t.Fatal(out.Status)
			}
			waitSignal(t, currentJobDone(t, f.e, prompt.ConversationID))
			next := f.event("next", "retry key")
			next.TurnID = "turn-next"
			out := handleHookOK(t, f.e, next)
			if out.Status != "claimed" || out.Context != recall.Format(workerSnapshot().Memories[:1]) {
				t.Fatalf("lost independent search after failed bootstrap: %s", out.Status)
			}
		})
	}
}

func TestBackgroundSetupDoesNotHoldSubmittingHook(t *testing.T) {
	blocked, release := make(chan struct{}), make(chan struct{})
	f := newEngineFixture(t, "codex", oneDecision)
	var calls atomic.Int32
	f.e.Core.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
		if calls.Add(1) == 2 { // Begin follows the local bootstrap snapshot.
			close(blocked)
			select {
			case <-release:
			case <-ctx.Done():
				return model.Snapshot{}, ctx.Err()
			}
		}
		return f.box.read(ctx)
	}
	prompt := f.event("first", "retry")
	reply := startBudgetHook(f.e, prompt)
	waitSignal(t, blocked)
	if out := budgetReply(t, reply); out.Status != "pending" || out.Context != "" {
		t.Fatal(out)
	}
	close(release)
	if out := handleHookOK(t, f.e, drainEvent(prompt)); out.Status != "claimed" || out.Context == "" {
		t.Fatal(out)
	}
}

func TestCodexFirstPromptFallbackAndCompaction(t *testing.T) {
	f := newEngineFixture(t, "codex", nil)
	f.box.change(func(s *model.Snapshot) { s.Memories[0].AlwaysOn = true })
	prompt := f.event("prompt", "Write a release headline")
	first := handleHookOK(t, f.e, prompt)
	if first.Epoch != 0 || first.DeliveryID == "" || first.Context == "" {
		t.Fatalf("fallback failed: %+v", first)
	}
	acknowledge(t, f.e, first)
	reset := prompt
	reset.EventID, reset.Name, reset.Query, reset.EpochReset = "compact", "SessionStart", "", true
	second := handleHookOK(t, f.e, reset)
	if second.Epoch != 1 || second.DeliveryID == "" || second.Context != first.Context {
		t.Fatalf("compact start failed: %+v", second)
	}
	acknowledge(t, f.e, second)
	if out := handleHookOK(t, f.e, reset); out.Context != "" || out.Status != "duplicate_reset" {
		t.Fatalf("repeated compaction: %+v", out)
	}
}

func TestAgyPreparedDefaultsRevalidateAtFirstInvocation(t *testing.T) {
	f := newEngineFixture(t, "agy", nil)
	f.box.change(func(s *model.Snapshot) { s.Memories[0].AlwaysOn = true })
	start := f.event("start", "")
	start.Name = "SessionStart"
	if out := handleHookOK(t, f.e, start); out.Context != "" || out.DeliveryID != "" {
		t.Fatalf("start claimed before invocation: %+v", out)
	}
	assertUnclaimed(t, f)
	f.box.change(func(s *model.Snapshot) { s.Memories[0].AlwaysOn = false; s.Memories[1].AlwaysOn = true })
	out := handleHookOK(t, f.e, f.event("invocation", "Write a release headline"))
	if strings.Contains(out.Context, "m-project") || !strings.Contains(out.Context, "m-team") {
		t.Fatalf("stale prepared memory: %+v", out)
	}
}

func TestRepeatedAgyStopCannotSuspendNextInvocation(t *testing.T) {
	f := newEngineFixture(t, "agy", oneDecision)
	first := f.event("first", "unrelated initial request")
	if out := handleHookOK(t, f.e, first); out.Status != "pending" {
		t.Fatal(out)
	}
	waitSignal(t, currentJobDone(t, f.e, first.ConversationID))
	stop := first
	stop.Name, stop.EventID, stop.Query = "Stop", "stop", ""
	if out := handleHookOK(t, f.e, stop); out.Status != "stopped" {
		t.Fatal(out)
	}
	next := f.event("next", "astronomy")
	if out := handleHookOK(t, f.e, next); out.Status != "pending" {
		t.Fatal(out)
	}
	if out := handleHookOK(t, f.e, stop); out.Status != "observed" {
		t.Fatal(out)
	}
	if out := handleHookOK(t, f.e, drainEvent(next)); out.Context == "" || out.Status != "claimed" {
		t.Fatalf("stale stop suspended next invocation: %+v", out)
	}
}

func TestInterruptCancelsBlockedBackgroundBegin(t *testing.T) {
	blocked := make(chan struct{})
	f := newEngineFixture(t, "codex", oneDecision)
	var calls atomic.Int32
	f.e.Core.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
		if calls.Add(1) == 2 {
			close(blocked)
			<-ctx.Done()
			return model.Snapshot{}, ctx.Err()
		}
		return f.box.read(ctx)
	}
	prompt := f.event("old", "retry")
	if out := handleHookOK(t, f.e, prompt); out.Status != "pending" {
		t.Fatal(out)
	}
	waitSignal(t, blocked)
	done := currentJobDone(t, f.e, prompt.ConversationID)
	stop := prompt
	stop.Name, stop.Cancel, stop.EventID = "Interrupt", true, "interrupt"
	if out := budgetReply(t, startBudgetHook(f.e, stop)); out.Status != "cancelled" {
		t.Fatal(out)
	}
	waitSignal(t, done)
	if _, runs := f.agents.observations(); len(runs) != 0 {
		t.Fatal("interrupted Begin launched a native run")
	}
	if out := handleHookOK(t, f.e, drainEvent(prompt)); out.Status != "cancelled" || out.Context != "" {
		t.Fatal(out)
	}
}

func TestCompactDuringToolBegin(t *testing.T) {
	for _, phase := range []string{"snapshot", "before-publication"} {
		t.Run(phase, func(t *testing.T) {
			f := newEngineFixture(t, "codex", func(context.Context, native.Request, native.ToolHandler) (native.Decision, error) {
				return native.Decision{}, errors.New("retire the first transport")
			})
			f.box.change(func(s *model.Snapshot) { s.Memories[1].AlwaysOn = true })
			prompt := f.event("first", "retry")
			first := handleHookOK(t, f.e, prompt)
			if first.Epoch != 0 || first.Context == "" {
				t.Fatalf("missing original default: %s", first.Status)
			}
			acknowledge(t, f.e, first)
			if out := handleHookOK(t, f.e, drainEvent(prompt)); out.Status != "agent_failed" {
				t.Fatal(out.Status)
			}
			blocked := make(chan struct{})
			hold, release := context.WithCancel(t.Context())
			defer release()
			if phase == "snapshot" {
				var calls atomic.Int32
				f.e.Core.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
					if calls.Add(1) == 1 {
						close(blocked)
						<-ctx.Done()
						return model.Snapshot{}, ctx.Err()
					}
					return f.box.read(ctx)
				}
			} else {
				f.e.Factory = func(id string) (native.Session, error) {
					close(blocked)
					<-hold.Done()
					return f.agents.factory(id)
				}
			}
			tool := startBudgetHook(f.e, f.toolEvent("tool", "new observation"))
			waitSignal(t, blocked)
			reset := f.event("compact", "")
			reset.Name, reset.EpochReset = "SessionStart", true
			out := budgetReply(t, startBudgetHook(f.e, reset))
			if out.Epoch != 1 || out.Status != "claimed" || out.Context != first.Context {
				t.Fatalf("compact lost during %s: %s epoch %d", phase, out.Status, out.Epoch)
			}
			acknowledge(t, f.e, out)
			if again := handleHookOK(t, f.e, reset); again.Status != "duplicate_reset" || again.Epoch != 1 || again.Context != "" {
				t.Fatalf("replayed compact: %s epoch %d", again.Status, again.Epoch)
			}
			release()
			if late := budgetReply(t, tool); late.Status != "stale" || late.Context != "" {
				t.Fatalf("old tool job survived compact: %s", late.Status)
			}
			if _, runs := f.agents.observations(); len(runs) != 1 {
				t.Fatalf("old reader ran after compact: %d runs", len(runs))
			}
		})
	}
}

func TestAgyStopWithoutEventID(t *testing.T) {
	for _, key := range []string{"invocationNum", "turnId"} {
		t.Run(key, func(t *testing.T) {
			f := newEngineFixture(t, "agy", oneDecision)
			event := func(name string, number int, query, reason string) host.Event {
				payload := map[string]any{"hookEventName": name, "conversationId": "conversation-fixture", "workspacePaths": []string{f.alpha}, key: number, "lastUserInput": query, "terminationReason": reason, "fullyIdle": true}
				b, err := json.Marshal(payload)
				if err != nil {
					t.Fatal(err)
				}
				v, err := host.Decode("agy", b)
				if err != nil || v.EventID != "" || v.TurnID == "" {
					t.Fatalf("invalid native fixture: %+v %v", v, err)
				}
				v.EventID = RandomID() // The hook command assigns a new ID on each invocation.
				return v
			}
			first := event("PreInvocation", 1, "first request", "")
			if out := handleHookOK(t, f.e, first); out.Status != "pending" {
				t.Fatal(out)
			}
			waitSignal(t, currentJobDone(t, f.e, first.ConversationID))
			if out := handleHookOK(t, f.e, event("Stop", 2, "", "model_stop")); out.Status != "stopped" {
				t.Fatal(out)
			}
			next := event("PreInvocation", 3, "astronomy", "")
			if out := handleHookOK(t, f.e, next); out.Status != "pending" {
				t.Fatal(out)
			}
			for _, old := range []host.Event{event("Stop", 2, "", "model_stop"), event("Stop", 2, "", "user_cancel"), event("Stop", 1, "", "model_stop")} {
				if out := handleHookOK(t, f.e, old); out.Status != "observed" {
					t.Fatalf("old invocation affected new prompt: %+v", out)
				}
			}
			if out := handleHookOK(t, f.e, event("PreInvocation", 4, "astronomy", "")); out.Status != "claimed" {
				t.Fatalf("new invocation lost result: %+v", out)
			}
			if out := handleHookOK(t, f.e, event("Stop", 5, "", "model_stop")); out.Status != "stopped" {
				t.Fatalf("unseen number rejected: %+v", out)
			}
			if out := handleHookOK(t, f.e, event("Stop", 5, "", "user_cancel")); out.Status != "cancelled" {
				t.Fatalf("active stop cancellation rejected: %+v", out)
			}
		})
	}
}
