package host

import "testing"

func TestProcessTerminationMatchesOnlyProtectedProcesses(t *testing.T) {
	table := map[int]process{
		100: {pid: 100, parent: 101, group: 104, name: "sniffer"},
		101: {pid: 101, parent: 104, group: 104, name: "claude", args: "/bin/claude --resume"},
		102: {pid: 102, parent: 1, group: 102, name: "ein", args: "/opt/ein/bin/ein slack connect"},
		103: {pid: 103, parent: 1, group: 103, name: "herdr", args: "/opt/bin/herdr server"},
		104: {pid: 104, parent: 103, group: 104, name: "zsh", args: "-zsh"},
		105: {pid: 105, parent: 103, group: 105, name: "zsh", args: "-zsh"},
		106: {pid: 106, parent: 105, group: 106, foreground: 106, name: "codex", args: "/opt/bin/codex"},
		107: {pid: 107, parent: 101, group: 107, name: "node", args: "node test-server.js"},
		108: {pid: 108, parent: 101, group: 108, name: "bun", args: "bun run ein build"},
		109: {pid: 109, parent: 1, group: 109, name: "bun", args: "bun run ein orchestrate"},
		110: {pid: 110, parent: 1, group: 110, name: "ein", args: "/opt/ein/bin/ein listen"},
		111: {pid: 111, parent: 103, group: 111, foreground: 105, name: "agy", args: "agy"},
		112: {pid: 112, parent: 1, group: 112, name: "herdr", args: "herdr --session ein server"},
		113: {pid: 113, parent: 112, group: 113, name: "zsh", args: "-zsh"},
		114: {pid: 114, parent: 113, group: 114, foreground: 114, name: "senpi", args: "senpi"},
	}
	for _, tc := range []struct {
		label, command string
		want           int
	}{
		{"literal PID", `kill -s TERM "101"`, 101},
		{"protected group", `kill -TERM -- -106`, 106},
		{"mixed PID targets", `kill -9 107 104`, 104},
		{"binary path and command list", `true && command /bin/kill 102 >/dev/null`, 102},
		{"full receiver argv and quotes", `pkill -f 'ein slack connect'`, 102},
		{"second pane foreground agent", `pkill -x codex`, 106},
		{"named server", `killall herdr`, 103},
		{"regex with a quoted alternation", `killall -m '^(herdr|fake)$'`, 103},
		{"bun launch form", `pkill -fi 'EIN ORCHESTRATE'`, 109},
		{"listen by numeric PID", `kill -- 110`, 110},
		{"ancestor explicitly included", `pkill -ax claude`, 101},
		{"ancestor excluded by default on macOS", `pkill -x claude`, 0},
		{"unrelated child PID", `kill 107`, 0},
		{"unrelated child pattern", `pkill -f 'node test-server.js'`, 0},
		{"Ein build is not a receiver", `kill 108`, 0},
		{"background agent is not a pane foreground agent", `kill 111`, 0},
		{"killall is exact by default", `killall herd`, 0},
		{"health probe", `kill -0 101 && kill -s 0 102`, 0},
		{"dry run", `killall -d herdr`, 0},
		{"quoted text and comments are not commands", `echo "again; kill 101" # kill 102`, 0},
		{"here-document body is not a command", "cat <<EOF\nkill 103\nEOF", 0},
		{"partial dynamic target is not a literal PID", `kill "101${suffix}"`, 0},
		{"Ein herdr session server", `kill 112`, 112},
		{"pane agent under the Ein herdr session", `kill 114`, 114},
		{"command after a substitution", `echo $(date); kill 101`, 101},
		{"command after an assigned substitution", `PID=$(pwd) && kill -TERM 101`, 101},
		{"command after backticks", "echo `date`; kill 102", 102},
		{"command after a subshell", `(sleep 1; true) && kill 102`, 102},
		{"command after a case pattern", `case x in a) kill 102;; esac`, 102},
		{"long signal option", `kill --signal=TERM 101`, 101},
		{"attached signal option", `kill -sTERM 101`, 101},
		{"lowercase signal starting with s", `kill -stop 101`, 101},
		{"pkill option cluster is not SIGIO", `pkill -io '^ein$'`, 0},
	} {
		t.Run(tc.label, func(t *testing.T) {
			got, _, err := protectedMatch(terminations(tc.command, "darwin"), table, 100)
			if err != nil || got != tc.want {
				t.Fatalf("protected PID = %d (%v), want %d", got, err, tc.want)
			}
		})
	}
	t.Run("lowest protected PID wins", func(t *testing.T) {
		for range 20 {
			if got, _, _ := protectedMatch(terminations("kill 104 102 103", "darwin"), table, 100); got != 102 {
				t.Fatalf("protected PID = %d, want 102", got)
			}
		}
	})
	t.Run("hook missing from the snapshot", func(t *testing.T) {
		if got, _, err := protectedMatch(terminations("kill 102", "darwin"), table, 999); got != 0 || err == nil {
			t.Fatalf("protected PID = %d (%v), want fail-open error", got, err)
		}
	})
}

func TestHerdrServerSkipsGlobalOptions(t *testing.T) {
	for args, want := range map[string]bool{
		"herdr server":                           true,
		"/opt/bin/herdr --session ein server":    true,
		"herdr --session=ein server":             true,
		"herdr --socket-path /tmp/h.sock server": true,
		"herdr --session ein status server":      false,
		"herdr --session server":                 false,
		"herdr":                                  false,
	} {
		if got := herdrServer(process{name: "herdr", args: args}); got != want {
			t.Errorf("herdrServer(%q) = %v, want %v", args, got, want)
		}
	}
}
