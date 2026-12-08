package app

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"ein.local/sniffer/internal/config"
)

type handoffFixture struct {
	executable, home, cwd, receipt string
}

func newHandoffFixture(t *testing.T) handoffFixture {
	t.Helper()
	base, home := delegationFixture(t)
	// The fixture repository must not inherit the developer's Git settings, templates or hooks.
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_TEMPLATE_DIR", "")
	t.Setenv("EIN_CONFIG", filepath.Join(base, "ein.json"))
	t.Setenv(expectedFolderEnv, "")
	t.Setenv("TEST_EIN_SNIFFER_APP_HELPER", "1")
	t.Setenv("EIN_SNIFFER_RUN_ID", "previous-run")
	t.Setenv("EIN_SNIFFER_ENDPOINT", "previous-endpoint")
	t.Setenv("EIN_SNIFFER_TOKEN_FILE", "previous-token")
	receipt := filepath.Join(base, "host-receipt")
	t.Setenv("TEST_HANDOFF_RECEIPT", receipt)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p, err := config.Locate(home)
	if err != nil {
		t.Fatal(err)
	}
	if err := config.Update(p, func(c *config.Config) error {
		for name, agent := range c.Agents {
			agent.Executable = filepath.Join(base, name)
			script := `#!/bin/sh
printf '%s\0' "${0##*/}" "$(pwd -P)" "$EIN_SNIFFER_EXPECT_PROJECT" "$EIN_SNIFFER_RUN_ID" "$EIN_SNIFFER_ENDPOINT" "$EIN_SNIFFER_TOKEN_FILE" "$@" > "$TEST_HANDOFF_RECEIPT"
`
			if err := os.WriteFile(agent.Executable, []byte(script), 0700); err != nil {
				return err
			}
			c.Agents[name] = agent
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := config.AtomicWrite(filepath.Join(p.Adapters, "claude-mod", ".claude-plugin", "plugin.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	f := handoffFixture{self, home, filepath.Join(base, "alpha", "sub"), receipt}
	f.git(t, "init", "-b", "handoff-source", filepath.Dir(f.cwd))
	f.git(t, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "baseline")
	return f
}

func (f handoffFixture) git(t *testing.T, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = f.cwd
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %q: %s (%v)", args, out, err)
	}
}

func (f handoffFixture) command(input string, args ...string) *exec.Cmd {
	cmd := exec.Command(f.executable, append([]string{"--home", f.home, "handoff"}, args...)...)
	cmd.Dir = f.cwd
	cmd.Stdin = strings.NewReader(input)
	return cmd
}

func (f handoffFixture) run(t *testing.T, input string, args ...string) string {
	t.Helper()
	out, err := f.command(input, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("handoff %q: %s (%v)", args, out, err)
	}
	return string(out)
}

func (f handoffFixture) noLaunch(t *testing.T) {
	t.Helper()
	if _, err := os.Stat(f.receipt); !os.IsNotExist(err) {
		t.Fatalf("expected no host launch, receipt stat: %v", err)
	}
}

func (f handoffFixture) prompt(t *testing.T, host string) string {
	t.Helper()
	raw, err := os.ReadFile(f.receipt)
	if err != nil {
		t.Fatal(err)
	}
	fields := strings.Split(strings.TrimSuffix(string(raw), "\x00"), "\x00")
	if len(fields) < 7 || fields[0] != host || fields[1] != f.cwd || fields[2] != "alpha" {
		t.Fatalf("unexpected host, cwd, or project: %q", fields)
	}
	if fields[3] == "previous-run" || fields[4] == "previous-endpoint" || fields[5] == "previous-token" {
		t.Fatalf("inherited a stale worker binding: %q", fields[3:6])
	}
	argv := fields[6:]
	prompt := argv[len(argv)-1]
	options := argv[:len(argv)-1]
	if host == "agy" {
		var ok bool
		if prompt, ok = strings.CutPrefix(prompt, "--prompt-interactive="); !ok {
			t.Fatalf("expected the interactive prompt in one flag argument: %q", argv)
		}
	} else {
		if len(options) == 0 || options[len(options)-1] != "--" {
			t.Fatalf("missing end of options before prompt: %q", argv)
		}
		options = options[:len(options)-1]
	}
	for _, arg := range options {
		switch arg {
		case "exec", "resume", "fork", "--resume", "--continue", "--print", "-p", "--conversation":
			t.Fatalf("unexpected native mode %q in %q", arg, argv)
		}
	}
	return prompt
}

func TestHandoffSendsReviewedContextToSelectedHost(t *testing.T) {
	f := newHandoffFixture(t)
	const changed = "pending-lease-check.go"
	if err := os.WriteFile(filepath.Join(f.cwd, changed), []byte("package lease\n"), 0600); err != nil {
		t.Fatal(err)
	}
	f.run(t, "", "prepare", "--test-result", "TestRetry\r\nFAIL: got 2 attempts",
		"--question", "Expired lease?\r\nRetry?", "--next", "Trace lease\r\nCheck attempts")
	f.noLaunch(t)
	for _, host := range []string{"claude", "codex", "agy"} {
		t.Run(host, func(t *testing.T) {
			args, input := []string{host}, "send\n"
			if host == "claude" {
				args, input = nil, "claude\nsend\n"
			}
			review := f.run(t, input, args...)
			prompt := f.prompt(t, host)
			for _, value := range []string{"TestRetry\nFAIL: got 2 attempts", "Expired lease?\nRetry?", "Trace lease\nCheck attempts", "handoff-source", changed, f.cwd} {
				if !strings.Contains(prompt, value) {
					t.Errorf("delivered prompt missing %q: %s", value, prompt)
				}
			}
			if !strings.Contains(review, prompt) {
				t.Fatalf("delivered draft %q differs from review %q", prompt, review)
			}
		})
	}
}

func TestHandoffOmitsNotesOutsideTheirContext(t *testing.T) {
	f := newHandoffFixture(t)
	const note = "Investigate failing TestStaleLease"
	checkMissing := func(t *testing.T, f handoffFixture) {
		t.Helper()
		review := f.run(t, "cancel\n", "codex")
		if strings.Contains(review, note) || !strings.Contains(review, "미확인") {
			t.Fatalf("expected unconfirmed context, got %q", review)
		}
		f.noLaunch(t)
	}
	t.Run("no notes", func(t *testing.T) { checkMissing(t, f) })
	f.run(t, "", "prepare", "--test-result", note)
	t.Run("different cwd", func(t *testing.T) {
		other := f
		other.cwd = filepath.Dir(f.cwd)
		checkMissing(t, other)
	})
	t.Run("canonical cwd alias", func(t *testing.T) {
		alias := f
		alias.cwd = filepath.Join(t.TempDir(), "alias")
		if err := os.Symlink(f.cwd, alias.cwd); err != nil {
			t.Fatal(err)
		}
		if review := alias.run(t, "cancel\n", "codex"); !strings.Contains(review, note) {
			t.Fatalf("canonical cwd lost its prepared context: %q", review)
		}
	})
	t.Run("same cwd assigned to another project", func(t *testing.T) {
		file := filepath.Join(filepath.Dir(os.Getenv("EIN_CONFIG")), "reassigned.json")
		if err := os.WriteFile(file, []byte(`{"projects":{"replacement":{"path":"alpha"}}}`), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("EIN_CONFIG", file)
		t.Setenv(expectedProjectEnv, "replacement")
		checkMissing(t, f)
	})
	t.Run("different branch", func(t *testing.T) {
		f.git(t, "checkout", "-b", "another-branch")
		checkMissing(t, f)
	})
}

func TestHandoffRequiresConfirmationAfterEditing(t *testing.T) {
	f := newHandoffFixture(t)
	const edited = "--resume\nlook into the retry; $(exit 9) *"
	t.Setenv("TEST_HANDOFF_EDIT", strings.ReplaceAll(edited, "\n", "\r\n"))
	editor := filepath.Join(t.TempDir(), "editor")
	if err := os.WriteFile(editor, []byte("#!/bin/sh\nprintf '%s' \"$TEST_HANDOFF_EDIT\" > \"$1\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EDITOR", editor)
	t.Setenv("VISUAL", "")
	for _, tc := range []struct{ name, input string }{
		{"cancel", "cancel\n"}, {"blank", "\n"}, {"EOF", ""},
		{"edit then cancel", "edit\ncancel\n"}, {"edit then EOF", "edit\n"},
		{"edit then typo then cancel", "edit\nsned\ncancel\n"},
		{"overlong choice ending in send", "edit\n" + strings.Repeat("x", 64) + "send\ncancel\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			review := f.run(t, tc.input, "codex")
			if strings.HasPrefix(tc.input, "edit") && !strings.Contains(review, edited) {
				t.Fatalf("missing edited preview: %s", review)
			}
			f.noLaunch(t)
		})
	}
	t.Setenv("EDITOR", filepath.Join(t.TempDir(), "absent"))
	t.Setenv("VISUAL", editor)
	for _, host := range []string{"codex", "agy"} {
		t.Run("edit then typo then send to "+host, func(t *testing.T) {
			review := f.run(t, "edit\nsned\nsend\n", host)
			if !strings.Contains(review, edited) || f.prompt(t, host) != edited {
				t.Fatalf("edited prompt was not reviewed and delivered byte for byte: %s", review)
			}
		})
	}
}

func TestHandoffRejectsControlCharacters(t *testing.T) {
	f := newHandoffFixture(t)
	t.Setenv("VISUAL", `printf '%s' "$TEST_HANDOFF_EDIT" >`)
	for _, tc := range []struct {
		name, input, edited string
		args                []string
	}{
		{"lone CR at end of note field", "", "", []string{"prepare", "--test-result", "first\r", "--question", "second"}},
		{"escape in edited draft", "edit\nsend\n", "first\r\n\x1b[2Jsecond", []string{"agy"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TEST_HANDOFF_EDIT", tc.edited)
			out, err := f.command(tc.input, tc.args...).CombinedOutput()
			if err == nil || !strings.Contains(string(out), "control characters") {
				t.Fatalf("expected rejection of control character, got %q (%v)", out, err)
			}
			f.noLaunch(t)
		})
	}
}
