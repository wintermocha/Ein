package store

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"ein.local/sniffer/internal/model"
)

func seedSnapshot(t testing.TB, s *Store, count, blobBytes int, from *model.Provenance) {
	t.Helper()
	dir := filepath.Join(s.root, "global")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for i := range count {
		m := fixtureMemory(fmt.Sprintf("m-%04d", i), "global")
		m.DerivedFrom = from
		data, err := Render(m)
		if err != nil {
			t.Fatal(err)
		}
		if blobBytes > 0 {
			data = append(data, strings.Repeat(" ", blobBytes-len(data))...)
		}
		if err := os.WriteFile(filepath.Join(dir, m.ID+".md"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	gitTest(t, s, "add", "--", "global")
	gitTest(t, s, "commit", "-m", "Seed snapshot fixture")
}

func TestSnapshotConstantGitProcessCount(t *testing.T) {
	empty, populated := newStore(t), newStore(t)
	original := fixtureMemory("m-original", "global")
	saved := save(t, populated, original, "new", "seed-original")
	original.Body = "Updated since the historical provenance revision."
	save(t, populated, original, saved.Revision, "update-original")
	seedSnapshot(t, populated, 12, 0, &model.Provenance{ID: original.ID, Revision: saved.Revision})

	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	trace := filepath.Join(dir, "invocations")
	script := "#!/bin/sh\nprintf 'git\\n' >> \"$SNIFFER_TEST_TRACE\" || exit 1\nexec \"$SNIFFER_TEST_GIT\" \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SNIFFER_TEST_GIT", git)
	t.Setenv("SNIFFER_TEST_TRACE", trace)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	count := func(s *Store, wantMemories int) int {
		t.Helper()
		if err := os.WriteFile(trace, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if got := len(snapshot(t, s).Memories); got != wantMemories {
			t.Fatalf("got %d memories, want %d", got, wantMemories)
		}
		data, err := os.ReadFile(trace)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Count(string(data), "\n")
	}
	small, large := count(empty, 0), count(populated, 13)
	if small == 0 || small != large {
		t.Fatalf("Git invocations grew with memory count: 0 memories = %d, 13 memories (12 derived) = %d", small, large)
	}
	t.Logf("Git invocations: 0 memories = %d, 13 memories (12 derived) = %d", small, large)
}

func TestSnapshotBlobSizeLimit(t *testing.T) {
	s := newStore(t)
	for _, size := range []int{1 << 20, 1<<20 + 1} {
		if err := os.WriteFile(filepath.Join(s.root, "glossary.json"), []byte("[]"+strings.Repeat(" ", size-2)), 0600); err != nil {
			t.Fatal(err)
		}
		gitTest(t, s, "add", "--", "glossary.json")
		gitTest(t, s, "commit", "-m", "Commit glossary size fixture")
		if size == 1<<20 {
			snapshot(t, s)
		} else if _, err := s.Snapshot(t.Context()); err == nil || !strings.Contains(err.Error(), "snapshot exceeds size limit") {
			t.Fatalf("oversized blob: got %v, want snapshot size error", err)
		}
	}
}

func TestSnapshotTotalSizeLimit(t *testing.T) {
	s := newStore(t)
	// Each valid memory is 96 KiB; together they exceed 64 MiB.
	seedSnapshot(t, s, 683, 96<<10, nil)
	if _, err := s.Snapshot(t.Context()); err == nil || !strings.Contains(err.Error(), "snapshot exceeds size limit") {
		t.Fatalf("oversized snapshot: got %v, want snapshot size error", err)
	}
}

func TestSnapshotRejectsUnsafeTrackedPath(t *testing.T) {
	s := newStore(t)
	const name = `bad\path.md`
	if err := os.WriteFile(filepath.Join(s.root, name), nil, 0600); err != nil {
		t.Fatal(err)
	}
	gitTest(t, s, "add", "--", name)
	gitTest(t, s, "commit", "-m", "Commit unsafe tracked path")
	if _, err := s.Snapshot(t.Context()); err == nil || !strings.Contains(err.Error(), "unsafe tracked path") {
		t.Fatalf("unsafe path: got %v, want path validation error", err)
	}
}

func BenchmarkSnapshot1000(b *testing.B) {
	s := newStore(b)
	seedSnapshot(b, s, 1000, 0, nil)
	b.ResetTimer()
	for b.Loop() {
		snap, err := s.Snapshot(b.Context())
		if err != nil {
			b.Fatal(err)
		}
		if len(snap.Memories) != 1000 {
			b.Fatalf("got %d memories, want 1000", len(snap.Memories))
		}
	}
}
