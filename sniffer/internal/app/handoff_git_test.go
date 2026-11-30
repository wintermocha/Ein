package app

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"ein.local/sniffer/internal/config"
)

func TestReadHandoffGit(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	dir, err := config.CanonicalDir(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c := config.Config{Projects: []config.Project{{ID: "task", Roots: []string{dir}}}}
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s: %v", args, out, err)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, path)), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, path), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	check := func(t *testing.T, path string, want handoffGit) {
		t.Helper()
		got, err := readHandoffGit(path, c)
		if err != nil || got != want {
			t.Fatalf("snapshot = %+v, %v; want %+v", got, err, want)
		}
	}

	git("init", "-b", "task")
	t.Run("unborn", func(t *testing.T) {
		check(t, dir, handoffGit{Root: dir, Branch: "task"})
	})
	subdir := filepath.Join(dir, "sub")
	write("sub/modified", "original")
	write("private[1]/sensitive", "secret")
	write("sub/gone", "outgoing")
	git("add", ".")
	git("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-m", "initial")
	t.Run("clean", func(t *testing.T) {
		check(t, dir, handoffGit{Root: dir, Branch: "task"})
	})

	write("sub/modified", "changed")
	write("sub/staged", "added")
	write("sub/file\tname", "untracked")
	write("sibling/메모", "same project")
	write("private[1]/hidden", "nested folder")
	write("private1/visible", "same project")
	write("other/hidden", "nested project")
	c.Folders = []config.FolderRegistration{{Root: filepath.Join(dir, "private[1]"), Standalone: true}}
	c.Projects = append(c.Projects, config.Project{ID: "other", Roots: []string{filepath.Join(dir, "other")}})
	git("add", "sub/staged")
	git("mv", "private[1]/sensitive", "sub/moved-in")
	git("mv", "sub/gone", "other/crossed")
	git("config", "status.relativePaths", "false")
	git("config", "color.status", "always")
	t.Run("project includes siblings and excludes nested registrations literally", func(t *testing.T) {
		t.Setenv("GIT_DIR", filepath.Join(t.TempDir(), ".git"))
		t.Setenv("GIT_INDEX_FILE", filepath.Join(t.TempDir(), "other-index"))
		check(t, subdir, handoffGit{Root: dir, Branch: "task", Changes: "D  sub/gone\n M sub/modified\nA  sub/moved-in\nA  sub/staged\n?? private1/visible\n?? sibling/메모\n?? \"sub/file\\tname\""})
	})
	t.Run("nested registration in larger git repository", func(t *testing.T) {
		other := filepath.Join(dir, "other")
		check(t, other, handoffGit{Root: other, Branch: "task", Changes: "A  crossed\n?? hidden"})
	})
	t.Run("repository inside larger Ein project", func(t *testing.T) {
		c := config.Config{Projects: []config.Project{{ID: "large", Roots: []string{filepath.Dir(dir)}}}}
		got, err := readHandoffGit(subdir, c)
		if err != nil || got.Root != dir || !strings.Contains(got.Changes, "?? sibling/메모") {
			t.Fatalf("nested Git repository = %+v, %v", got, err)
		}
	})
	git("checkout", "--detach", "HEAD")
	t.Run("detached", func(t *testing.T) {
		got, err := readHandoffGit(dir, c)
		want := "detached HEAD at " + git("rev-parse", "--short", "HEAD")
		if err != nil || got.Branch != want {
			t.Fatalf("branch = %q, %v; want %q", got.Branch, err, want)
		}
	})
	t.Run("outside repository", func(t *testing.T) {
		t.Setenv("GIT_DIR", filepath.Join(dir, ".git"))
		t.Setenv("GIT_WORK_TREE", dir)
		check(t, t.TempDir(), handoffGit{})
	})
	t.Run("broken gitfile", func(t *testing.T) {
		broken := t.TempDir()
		if err := os.WriteFile(filepath.Join(broken, ".git"), []byte("gitdir: missing\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := readHandoffGit(broken, c); err == nil {
			t.Fatal("expected error for missing linked git directory")
		}
	})
}
