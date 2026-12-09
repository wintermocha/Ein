package ledger

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"ein.local/sniffer/internal/model"
)

func TestAutomaticClaimOmitsMemoriesExpiringAtLockedClaim(t *testing.T) {
	dir := privateDir(t)
	l := New(dir)
	session := sampleSession()
	key, err := baseKey(session)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := os.OpenFile(filepath.Join(dir, key+".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	boundary := time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	expiring, active := sampleMemory(), sampleMemory()
	expiring.Expires = boundary.Format(time.RFC3339)
	active.ID = "m-active"
	l.now = func() time.Time {
		if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); !errors.Is(err, syscall.EWOULDBLOCK) {
			t.Fatalf("claim time must be observed under the session lock, got %v", err)
		}
		return boundary
	}

	delivery, err := l.ClaimAutomatic(context.Background(), session, ClaimRequest{
		Owner: "recall", EventID: "expiry", Memories: []model.Memory{expiring, active},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(delivery.Memories) != 1 || delivery.Memories[0].ID != active.ID {
		t.Errorf("delivery must contain only the active memory: %+v", delivery.Memories)
	}
	unseen, err := l.FilterUnseen(session, []model.Memory{expiring, active})
	if err != nil {
		t.Fatal(err)
	}
	if len(unseen) != 1 || unseen[0].ID != expiring.ID {
		t.Errorf("deduplication must record only the active memory: unseen=%+v", unseen)
	}
}
