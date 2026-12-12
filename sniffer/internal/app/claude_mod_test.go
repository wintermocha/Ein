package app

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ein.local/sniffer/internal/config"
)

func TestClaudeModLoadability(t *testing.T) {
	base := t.TempDir()
	project := filepath.Join(base, "checkout")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	p, err := config.Locate(filepath.Join(base, "sniffer"))
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(base, "ein.json")
	t.Setenv("EIN_CONFIG", file)
	if err := config.AtomicWrite(file, []byte(`{"projects":{"app":{"path":"checkout"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(base, "validate-calls")
	t.Setenv("TEST_VALIDATE_CALLS", calls)
	t.Setenv("EIN_SNIFFER_ENDPOINT", "http://127.0.0.1:1234")
	t.Setenv("EIN_SNIFFER_TOKEN_FILE", filepath.Join(base, "parent-token"))
	t.Setenv("DISABLE_AUTOUPDATER", "0")
	fake := filepath.Join(base, "claude")
	script := "#!/bin/sh\ncase \"$1\" in\n--version) echo '0.0.0 (Claude Code)' ;;\n--help) echo '--plugin-dir' ;;\n" +
		"plugin) echo \"$2 $3\" >> \"$TEST_VALIDATE_CALLS\"\n" +
		"printf 'endpoint=%s token_file=%s autoupdater_disabled=%s\\n' \"${EIN_SNIFFER_ENDPOINT+set}\" \"${EIN_SNIFFER_TOKEN_FILE+set}\" \"$DISABLE_AUTOUPDATER\" >> \"$TEST_VALIDATE_CALLS\"\n" +
		"exit \"$TEST_VALIDATE_EXIT\" ;;\n*) echo started ;;\nesac\n"
	if err := os.WriteFile(fake, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	if err := config.Update(p, func(c *config.Config) error {
		agent := c.Agents["claude"]
		agent.Executable = fake
		c.Agents["claude"] = agent
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	mod := filepath.Join(p.Adapters, "claude-mod")
	if err := config.AtomicWrite(filepath.Join(mod, ".claude-plugin", "plugin.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(project)
	run := func(args ...string) (string, string, error) {
		var out, errout bytes.Buffer
		err := Run(append([]string{"--home", p.Home}, args...), strings.NewReader(""), &out, &errout)
		return out.String(), errout.String(), err
	}
	validations := func() int {
		b, _ := os.ReadFile(calls)
		return strings.Count(string(b), "validate "+mod+"\n")
	}

	t.Setenv("TEST_VALIDATE_EXIT", "1")
	out, _, err := run("doctor", "--host", "claude")
	var report struct {
		Ready  bool            `json:"local_capabilities_ready"`
		Checks map[string]bool `json:"checks"`
	}
	if jsonErr := json.Unmarshal([]byte(out), &report); jsonErr != nil || err == nil || report.Ready || report.Checks["mod_loadable"] || !report.Checks["mod_installed"] {
		t.Fatalf("doctor with a rejecting validator: %v %+v %s", err, report, out)
	}
	for range 2 {
		out, errout, err := run("run", "claude")
		if err != nil || out != "started\n" || !strings.Contains(errout, mod) {
			t.Fatalf("run with a rejecting validator: %v stdout=%q stderr=%q", err, out, errout)
		}
	}
	if got := validations(); got != 3 {
		t.Fatalf("a rejected mod must be validated on every start, got %d validations", got)
	}

	t.Setenv("TEST_VALIDATE_EXIT", "0")
	out, _, err = run("doctor", "--host", "claude")
	if jsonErr := json.Unmarshal([]byte(out), &report); jsonErr != nil || err != nil || !report.Ready || !report.Checks["mod_loadable"] {
		t.Fatalf("doctor with an accepting validator: %v %+v %s", err, report, out)
	}
	for range 2 {
		out, errout, err := run("run", "claude")
		if err != nil || out != "started\n" || errout != "" {
			t.Fatalf("run with an accepting validator: %v stdout=%q stderr=%q", err, out, errout)
		}
	}
	if got := validations(); got != 5 {
		t.Fatalf("an accepted mod must be validated once until Claude Code or the mod changes, got %d validations", got)
	}
	log, err := os.ReadFile(calls)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(log), "endpoint= token_file= autoupdater_disabled=1\n"); got != 3 {
		t.Errorf("run claude: want 3 validations without parent bindings and with auto-update disabled, got %d", got)
	}
	if got := strings.Count(string(log), "endpoint=set token_file=set autoupdater_disabled=1\n"); got != 2 {
		t.Errorf("doctor: want 2 validations with parent bindings and auto-update disabled, got %d", got)
	}
}
