package host

import "strings"

// literalCommands scans simple commands delimited by shell control operators.
// Quoted text remains data. Unknown words use the empty string as a sentinel.
// Substitutions and subshells are skipped as dynamic words: their contents are
// never read as top-level commands. Here-documents require a full shell parser.
func literalCommands(script string) [][]string {
	var commands [][]string
	var words []string
	var word strings.Builder
	var quote byte
	var present, dynamic, redirect bool
	flush := func() {
		if present {
			switch {
			case redirect:
				redirect = false
			case dynamic:
				words = append(words, "")
			default:
				words = append(words, word.String())
			}
		}
		word.Reset()
		present, dynamic = false, false
	}
	for i := 0; i < len(script); i++ {
		c := script[i]
		if c == '\\' && quote != '\'' {
			i++
			if i == len(script) {
				return commands
			}
			next := script[i]
			if next != '\n' {
				if quote == '"' && !strings.ContainsRune(`$"\\`+"`", rune(next)) {
					word.WriteByte(c)
				}
				word.WriteByte(next)
				present = true
			}
			continue
		}
		if c == quote && quote != 0 {
			quote = 0
			continue
		}
		if quote != 0 {
			if quote == '"' && (c == '$' || c == '`') {
				dynamic = true
			}
			word.WriteByte(c)
			continue
		}
		switch c {
		case '\'', '"':
			present, quote = true, c
		case '#':
			if present {
				word.WriteByte(c)
				continue
			}
			for i+1 < len(script) && script[i+1] != '\n' {
				i++
			}
		case ' ', '\t':
			flush()
		case ';', '|', '&', '\n':
			flush()
			commands = append(commands, words)
			words, redirect = nil, false
		case '<', '>':
			if i+1 < len(script) && script[i+1] == '<' {
				return commands
			}
			if n := word.String(); n != "" && !strings.ContainsFunc(n, func(r rune) bool { return r < '0' || r > '9' }) {
				word.Reset()
				present = false
			}
			flush()
			redirect = true
			if i+1 < len(script) && (script[i+1] == c || script[i+1] == '&') {
				i++
			}
		case '(', '`':
			if i = nestedEnd(script, i); i == len(script) {
				return commands
			}
			present, dynamic = true, true
		case ')':
			// An unmatched close, such as a case pattern, ends the current words.
			flush()
			commands = append(commands, words)
			words, redirect = nil, false
		default:
			present = true
			dynamic = dynamic || strings.ContainsRune("$*?[~", rune(c))
			word.WriteByte(c)
		}
	}
	if quote == 0 {
		flush()
		commands = append(commands, words)
	}
	return commands
}

// nestedEnd returns the index closing the substitution or subshell opened at
// start, or len(script) when it is unterminated.
func nestedEnd(script string, start int) int {
	depth := 0
	var quote byte
	for i := start; i < len(script); i++ {
		c := script[i]
		switch {
		case c == '\\' && quote != '\'':
			i++
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '\'' || c == '"':
			quote = c
		case script[start] == '`':
			if c == '`' && i > start {
				return i
			}
		case c == '(':
			depth++
		case c == ')':
			if depth--; depth == 0 {
				return i
			}
		}
	}
	return len(script)
}
