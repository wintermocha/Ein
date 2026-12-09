package host

import (
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

type termination struct {
	pids                   []int
	names                  []*regexp.Regexp
	full, excludeAncestors bool
}

// terminations recognizes literal shell commands only. It never evaluates the
// shell, reads files named in the command, or executes anything from its argv.
func terminations(script, platform string) []termination {
	var out []termination
	for _, words := range literalCommands(script) {
		for len(words) > 0 {
			head := words[0]
			switch head {
			case "command", "exec", "builtin", "then", "do", "else", "!":
				words = words[1:]
				continue
			}
			if assignment.MatchString(head) {
				words = words[1:]
				continue
			}
			break
		}
		if len(words) < 2 {
			continue
		}
		switch name := filepath.Base(words[0]); name {
		case "kill":
			if pids := killPIDs(words[1:]); len(pids) != 0 {
				out = append(out, termination{pids: pids})
			}
		case "pkill", "killall":
			if target := nameTargets(words[1:], name, platform); len(target.names) != 0 {
				out = append(out, target)
			}
		}
	}
	return out
}

var assignment = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z_0-9]*=`)
var signalName = regexp.MustCompile(`^(?:[1-9][0-9]?|(?:SIG)?(?:HUP|INT|QUIT|ILL|TRAP|ABRT|IOT|BUS|FPE|KILL|USR[12]|SEGV|PIPE|ALRM|TERM|STKFLT|CHLD|CONT|STOP|TSTP|TTIN|TTOU|URG|XCPU|XFSZ|VTALRM|PROF|WINCH|IO|POLL|PWR|SYS|EMT|INFO))$`)

func killPIDs(args []string) []int {
	first := args[0]
	if first == "-s" || first == "--signal" {
		if len(args) < 2 || !signalName.MatchString(strings.ToUpper(args[1])) {
			return nil
		}
		args = args[2:]
	} else if first != "--" && strings.HasPrefix(first, "-") {
		if !signalName.MatchString(strings.ToUpper(first[1:])) {
			return nil // Includes kill -0 and signal-list queries.
		}
		args = args[1:]
	}
	if len(args) != 0 && args[0] == "--" {
		args = args[1:]
	}
	var pids []int
	for _, arg := range args {
		if pid, err := strconv.ParseInt(arg, 10, 32); err == nil {
			pids = append(pids, int(pid))
		}
	}
	return pids
}

func nameTargets(args []string, name, platform string) termination {
	pkill := name == "pkill"
	bsd := platform == "darwin"
	target := termination{excludeAncestors: pkill && bsd}
	exact, insensitive, regex := !pkill, false, pkill
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		arg := args[0]
		args = args[1:]
		if arg == "--" {
			break
		}
		flags := arg[1:]
		if signalName.MatchString(strings.ToUpper(flags)) && flags != "i" && flags != "l" {
			continue
		}
		for _, flag := range flags {
			switch {
			case pkill && flag == 'f':
				target.full = true
			case pkill && flag == 'x':
				exact = true
			case pkill && bsd && flag == 'a':
				target.excludeAncestors = false
			case !pkill && flag == 'm' && bsd, !pkill && flag == 'r' && !bsd:
				regex, exact = true, false
			case flag == 'i' && (pkill || !bsd):
				insensitive = true
			case pkill && bsd && flag == 'l', !pkill && strings.ContainsRune("qv", flag):
			default:
				// Do not guess what extra filters, selection flags, or dry-runs do.
				return termination{}
			}
		}
	}
	if pkill && !bsd && len(args) != 1 {
		return termination{}
	}
	for _, arg := range args {
		if arg == "" {
			continue
		}
		pattern := arg
		if !regex {
			pattern = regexp.QuoteMeta(arg)
		} else if _, err := regexp.CompilePOSIX(arg); err != nil {
			continue
		}
		if exact {
			pattern = "^(" + pattern + ")$"
		}
		if insensitive {
			pattern = "(?i)" + pattern
		}
		if re, err := regexp.Compile(pattern); err == nil {
			target.names = append(target.names, re)
		}
	}
	return target
}
