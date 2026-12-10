package recall

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"ein.local/sniffer/internal/ledger"
	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/native"
)

func TestRecallLockCancellation(t *testing.T) {
	for _, phase := range []string{"session", "claim"} {
		t.Run(phase, func(t *testing.T) {
			f := newRecallFixture(t)
			b, _ := beginRecall(t, f, "first")
			_, key, base, err := f.s.resolve(b)
			if err != nil {
				t.Fatal(err)
			}
			mem := f.box.s.Memories[0]
			path := filepath.Join(f.s.Paths.State, "sessions", key+".lock")
			revalidated := make(chan struct{})
			if phase == "claim" {
				seed := f.box.s.Memories[1]
				if _, err := f.s.Ledger.Claim(base, "fixture", "seed", []model.Memory{seed}, false); err != nil {
					t.Fatal(err)
				}
				locks, err := filepath.Glob(filepath.Join(f.s.Paths.State, "deliveries", "*.lock"))
				if err != nil || len(locks) != 1 {
					t.Fatalf("ledger lock fixture: %v, %v", locks, err)
				}
				path = locks[0]
				f.s.Snapshot = func(ctx context.Context) (model.Snapshot, error) {
					defer close(revalidated)
					return f.box.read(ctx)
				}
			}
			lock, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
				lock.Close()
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			started, done := make(chan struct{}), make(chan error, 1)
			finished := make(chan struct{})
			defer func() {
				lock.Close()
				select {
				case <-finished:
				case <-time.After(2 * time.Second):
					t.Error("recall did not exit after unlocking fixture")
				}
			}()
			go func() {
				defer close(finished)
				close(started)
				var err error
				if phase == "claim" {
					_, err = f.s.Complete(ctx, b, chooseRecall(mem))
				} else {
					_, err = f.s.Begin(ctx, BeginInput{Binding: b, Query: "retry"})
				}
				done <- err
			}()
			barrier := started
			if phase == "claim" {
				barrier = revalidated
			}
			select {
			case <-barrier:
			case <-time.After(2 * time.Second):
				t.Fatal("recall did not reach the blocked stage")
			}
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("recall returned %v, want context cancellation", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("cancelled recall still waiting on flock")
			}
			unseen, err := f.s.Ledger.FilterUnseen(ledger.Session{Host: b.Host, ConversationID: b.ConversationID, ProjectID: "alpha"}, []model.Memory{mem})
			if err != nil || len(unseen) != 1 {
				t.Fatalf("cancelled recall changed delivery state: %v, %v", unseen, err)
			}
		})
	}
}

func TestRecallReadOnlyLeavesNoSessionOrLedgerFiles(t *testing.T) {
	f := newRecallFixture(t)
	project, _, base, err := f.s.resolve(f.binding)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Ledger.Epoch(base); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Ledger.FilterUnseen(base, f.box.s.Memories[:1]); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadTool(context.Background(), f.s.Snapshot, project, native.Request{}, "memory_search", []byte(`{"query":"retry"}`)); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"sessions", "deliveries"} {
		if _, err := os.Stat(filepath.Join(f.s.Paths.State, dir)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read-only path created %s or could not inspect it: %v", dir, err)
		}
	}
}
