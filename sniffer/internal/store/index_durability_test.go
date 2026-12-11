package store

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestIndexReleaseSyncFailureLeavesRecoverableJournal(t *testing.T) {
	for _, tc := range []struct {
		name, interrupt, status string
		committed               bool
	}{
		{"save", "", "ready", true},
		{"complete-via-recover", "after-ref", "ready", true},
		{"rollback", "before-ref", "ready", false},
		{"rollback-reservation", "after-index-acquired", "prepared", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s := newStore(t)
			before := snapshot(t, s).Commit
			const id = "sync-index"
			m := fixtureMemory("m-sync-index", "global")
			interrupted := errors.New("interrupted")
			syncFailed := errors.New("simulated Git directory sync failure")
			s.fault = func(point string) error {
				switch point {
				case tc.interrupt:
					return interrupted
				case "before-index-release-sync":
					return syncFailed
				default:
					return nil
				}
			}
			_, err := s.Save(ctx, m, "new", id)
			if tc.interrupt != "" {
				if !errors.Is(err, interrupted) {
					t.Fatalf("save did not reach %s: %v", tc.interrupt, err)
				}
				_, err = s.Recover(ctx, id)
			}
			if !errors.Is(err, syncFailed) {
				t.Fatalf("finalization did not report the sync failure: %v", err)
			}
			if _, err := os.Stat(s.indexLockPath()); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("lock should already be absent at the sync point: %v", err)
			}
			if _, err := s.Recover(ctx, id); !errors.Is(err, syncFailed) {
				t.Fatalf("recovery did not retry the directory sync with no lock present: %v", err)
			}
			if got, err := s.PendingTransactions(); err != nil || !reflect.DeepEqual(got, []PendingTransaction{{RequestID: id, Status: tc.status}}) {
				t.Fatalf("sync failure hid the pending request: got=%v err=%v", got, err)
			}
			s.fault = nil
			head := snapshot(t, s).Commit
			if r, err := s.Recover(ctx, id); err != nil || r.Commit != head || (head != before) != tc.committed {
				t.Fatalf("recover did not preserve the expected commit: result=%+v err=%v", r, err)
			}
			if got, err := s.PendingTransactions(); err != nil || len(got) != 0 {
				t.Fatalf("recovery left a pending request: got=%v err=%v", got, err)
			}
			if status := gitTest(t, s, "status", "--porcelain"); status != "" {
				t.Fatalf("dirty after recovery: %s", status)
			}
		})
	}
}

func TestTerminalRecoveryRemovesOnlyOwnIndexToken(t *testing.T) {
	for _, status := range []string{"complete", "rolled-back"} {
		t.Run(status, func(t *testing.T) {
			ctx := context.Background()
			s := newStore(t)
			const id = "terminal"
			m := fixtureMemory("m-terminal", "global")
			if status == "complete" {
				save(t, s, m, "new", id)
			} else {
				interrupted := errors.New("interrupted")
				s.fault = func(point string) error {
					if point == "before-ref" {
						return interrupted
					}
					return nil
				}
				if _, err := s.Save(ctx, m, "new", id); !errors.Is(err, interrupted) {
					t.Fatalf("save did not interrupt: %v", err)
				}
				s.fault = nil
				if _, err := s.Recover(ctx, id); err != nil {
					t.Fatal(err)
				}
			}
			head := snapshot(t, s).Commit
			indexPath := filepath.Join(s.root, ".git", "index")
			index, err := os.ReadFile(indexPath)
			if err != nil {
				t.Fatal(err)
			}
			// Real Git can hold raw index bytes, not a Sniffer ownership token.
			if err := os.WriteFile(s.indexLockPath(), index, 0600); err != nil {
				t.Fatal(err)
			}
			if r, err := s.Recover(ctx, id); err != nil || r.Commit != head {
				t.Fatalf("terminal receipt could not be read: result=%+v err=%v", r, err)
			}
			if b, err := os.ReadFile(s.indexLockPath()); err != nil || !bytes.Equal(b, index) {
				t.Fatalf("terminal recovery touched a foreign lock: %v", err)
			}
			if err := os.WriteFile(s.indexLockPath(), indexToken(id), 0600); err != nil {
				t.Fatal(err)
			}
			if r, err := s.Recover(ctx, id); err != nil || r.Commit != head {
				t.Fatalf("terminal recovery did not preserve its receipt: result=%+v err=%v", r, err)
			}
			if _, err := os.Stat(s.indexLockPath()); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("terminal recovery left the request's own token: %v", err)
			}
			if b, err := os.ReadFile(indexPath); err != nil || !bytes.Equal(b, index) || snapshot(t, s).Commit != head {
				t.Fatalf("terminal recovery changed the index or HEAD: %v", err)
			}
		})
	}
}
