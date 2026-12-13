package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEvalMemoryKeepsApprovedConfigDuringPathSwap(t *testing.T) {
	base := t.TempDir()
	t.Setenv("EIN_CONFIG", filepath.Join(base, "absent.json"))
	p, project, _ := fixture(t)
	replacement := filepath.Join(base, "replacement")
	if err := os.Mkdir(replacement, 0700); err != nil {
		t.Fatal(err)
	}
	evalTestWrite(t, project, "ein.json", `{}`, 0600)
	evalTestWrite(t, replacement, "ein.json", `{"projects":{"decoy":{"path":"."}}}`, 0600)
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	configAlias := filepath.Join(base, "config-parent")
	if err := os.Symlink(project, configAlias); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EIN_CONFIG", filepath.Join(configAlias, "ein.json"))
	t.Setenv("TEST_EIN_SNIFFER_APP_HELPER", "1")
	t.Setenv("TEST_EVAL_EXECUTABLE", executable)
	t.Setenv("TEST_EVAL_PROJECT", project)
	t.Setenv("TEST_EVAL_REPLACEMENT", replacement)

	// Rename after cmd.Dir selected the approved cwd, and restore before the
	// parent checks the pathname again. The worker must not open the decoy.
	evalTestWrite(t, base, "worker", `#!/bin/sh
held="$TEST_EVAL_PROJECT.held"
/bin/mv "$TEST_EVAL_PROJECT" "$held" || exit 1
trap '/bin/mv "$TEST_EVAL_PROJECT" "$TEST_EVAL_REPLACEMENT"; /bin/mv "$held" "$TEST_EVAL_PROJECT"' EXIT
/bin/mv "$TEST_EVAL_REPLACEMENT" "$TEST_EVAL_PROJECT" || exit 1
"$TEST_EVAL_EXECUTABLE" "$@"
`, 0700)
	runner := evalTestRunner(t, filepath.Join(base, "worker"), project, p.Home)
	reply := evalTestServe(t, runner, `[{"op":"memory_read","id":"m-port"}]`)
	blocks := reply.Result.Content
	if reply.Result.IsError || len(blocks) != 1 || !strings.Contains(blocks[0].Text, "Use port 4317.") {
		t.Fatalf("expected approved config and memory during a transient swap, got %+v", reply.Result)
	}
}
