package worker

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"ein.local/sniffer/internal/host"
	"ein.local/sniffer/internal/ledger"
	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/native"
)

func startBudgetHook(e *Engine, v host.Event) <-chan Response {
	out := make(chan Response, 1)
	go func() {
		r, err := e.Handle(context.Background(), v)
		if err != nil {
			r.Status = err.Error()
		}
		out <- r
	}()
	return out
}

func budgetReply(t *testing.T, reply <-chan Response) Response {
	t.Helper()
	select {
	case r := <-reply:
		return r
	case <-time.After(2 * time.Second):
		t.Fatal("hook did not return while I/O remained blocked")
		return Response{}
	}
}

func TestHookBudgetIncludesSnapshots(t *testing.T) {
	for _, phase := range []string{"bootstrap", "complete"} {
		t.Run(phase, func(t *testing.T) {
			started, proceed := make(chan struct{}), make(chan struct{})
			var runs atomic.Int32
			f := newEngineFixture(t, "codex", func(ctx context.Context, _ native.Request, _ native.ToolHandler) (native.Decision, error) {
				if phase == "complete" && runs.Add(1) == 1 {
					close(started)
					select {
					case <-proceed:
					case <-ctx.Done():
						return native.Decision{}, ctx.Err()
					}
				}
				return native.Decision{Decision: "inject", References: []native.Reference{
					{ID: "m-project", Revision: workerSnapshot().Memories[0].Revision},
				}}, nil
			})
			blockAt := int32(1)
			if phase == "complete" {
				blockAt = 3
			}
			var calls atomic.Int32
			blocked, release := make(chan context.Context, 1), make(chan struct{})
			t.Cleanup(func() { close(release) })
			f.e.Core.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
				if calls.Add(1) == blockAt {
					blocked <- ctx
					<-release // Model an operation that does not cooperate with cancellation.
				}
				return f.box.read(ctx)
			}
			v := f.event("blocked", "retry")
			if phase == "complete" {
				// Finish the run outside the budget; the redelivered hook then
				// only revalidates the result.
				startRecall(t, f.e, v, started)
				done := currentJobDone(t, f.e, v.ConversationID)
				close(proceed)
				waitSignal(t, done)
				v = drainEvent(v)
			}
			f.e.Limits.WaitMillis = 200
			reply := startBudgetHook(f.e, v)
			var snapshotCtx context.Context
			select {
			case snapshotCtx = <-blocked:
			case <-time.After(2 * time.Second):
				t.Fatal("snapshot did not start")
			}
			if r := budgetReply(t, reply); r.Status != "pending" || r.Context != "" || r.DeliveryID != "" {
				t.Fatalf("slow snapshot did not fail open: %+v", r)
			}
			if snapshotCtx.Err() != context.DeadlineExceeded {
				t.Fatalf("snapshot did not receive hook deadline: %v", snapshotCtx.Err())
			}
			assertUnclaimed(t, f)

			// Only blocking is under test here, so wait for the full recall.
			f.e.Limits.WaitMillis = completionHookWaitMillis
			other := f.event("other", "retry")
			other.ConversationID = "independent"
			if r := handleOK(t, f.e, other); r.Status != "claimed" {
				t.Fatalf("independent conversation blocked by snapshot: %+v", r)
			}
		})
	}
}

func TestHookBudgetZeroWaitObservesWithoutAutomaticRecall(t *testing.T) {
	f := newEngineFixture(t, "codex", func(context.Context, native.Request, native.ToolHandler) (native.Decision, error) {
		t.Error("automatic recall started with a zero wait")
		return native.Decision{}, context.Canceled
	})
	f.e.Limits.WaitMillis = 0
	if r := handleHookOK(t, f.e, f.event("prompt", "retry")); r.Status != "observed" {
		t.Fatalf("zero wait prompt was not observed: %+v", r)
	}
	out, err := f.e.Recall(context.Background(), RecallRequest{IDs: []string{"m-project"}, EventID: "manual"})
	if err != nil || out.Status != "claimed" || out.Context == "" {
		t.Fatalf("manual recall after a zero wait prompt: %+v %v", out, err)
	}
}

func TestHookBudgetStopSkipsUnrelatedLedger(t *testing.T) {
	f := newEngineFixture(t, "codex", noneDecision)
	other := ledger.Session{Host: "codex", ConversationID: "unrelated", ProjectID: "alpha"}
	if _, err := f.e.Core.Ledger.Claim(other, "another-owner", "old", workerSnapshot().Memories[:1], false); err != nil {
		t.Fatal(err)
	}
	locks, err := filepath.Glob(filepath.Join(f.paths.State, "deliveries", "*.lock"))
	if err != nil || len(locks) != 1 {
		t.Fatalf("ledger lock fixture: %v, %v", locks, err)
	}
	lock, err := os.Open(locks[0])
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	stop := f.event("stop", "")
	stop.Name, stop.Cancel = "Stop", true
	reply := startBudgetHook(f.e, stop)
	if r := budgetReply(t, reply); r.Status != "cancelled" {
		t.Fatalf("Stop did not complete with an unrelated ledger locked: %+v", r)
	}
	next := f.event("next", "another conversation")
	next.ConversationID = "independent"
	if r := handleOK(t, f.e, next); r.Status != "none_selected" || r.Context != "" {
		t.Fatalf("unexpected independent prompt response: %+v", r)
	}
}

func TestHookBudgetRetriesCompletionCutOffByDeadline(t *testing.T) {
	started, proceed := make(chan struct{}), make(chan struct{})
	f := newEngineFixture(t, "codex", func(ctx context.Context, _ native.Request, _ native.ToolHandler) (native.Decision, error) {
		close(started)
		select {
		case <-proceed:
		case <-ctx.Done():
			return native.Decision{}, ctx.Err()
		}
		return native.Decision{Decision: "inject", References: []native.Reference{
			{ID: "m-project", Revision: workerSnapshot().Memories[0].Revision},
		}}, nil
	})
	var calls atomic.Int32
	cutOff := make(chan struct{})
	f.e.Core.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
		// Bootstrap and Begin read the first two snapshots; only the first completion runs out of budget.
		if calls.Add(1) == 3 {
			close(cutOff)
			<-ctx.Done()
			return model.Snapshot{}, ctx.Err()
		}
		return f.box.read(ctx)
	}
	// Finish the run outside the budget; the next tool callback then only revalidates.
	prompt := f.event("prompt", "retry")
	startRecall(t, f.e, prompt, started)
	done := currentJobDone(t, f.e, prompt.ConversationID)
	close(proceed)
	waitSignal(t, done)
	f.e.Limits.WaitMillis = pendingHookWaitMillis
	if r := budgetReply(t, startBudgetHook(f.e, drainEvent(prompt))); r.Status != "pending" || r.Context != "" {
		t.Fatalf("cut-off completion did not fail open: %+v", r)
	}
	select {
	case <-cutOff:
	default:
		t.Fatal("the first hook never reached result revalidation")
	}
	assertUnclaimed(t, f)
	// The same observation without new history: only the earlier result can answer it.
	f.e.Limits.WaitMillis = completionHookWaitMillis
	unchanged := func(id string) Response {
		v := f.event(id, "retry")
		v.Name = "PreToolUse"
		return handleHookOK(t, f.e, v)
	}
	if r := unchanged("tool-1"); r.Status != "claimed" || r.Context == "" {
		t.Fatalf("next hook dropped the finished result: %+v", r)
	}
	if r := unchanged("tool-2"); r.Status != "already_considered" || r.Context != "" {
		t.Fatalf("finished result was delivered twice: %+v", r)
	}
}
