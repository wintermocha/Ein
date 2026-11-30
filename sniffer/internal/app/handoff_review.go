package app

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"unicode"
	"unicode/utf8"
)

const handoffMaxBytes = 48 * 1024

func normalizeHandoffLines(text string) string {
	return strings.ReplaceAll(text, "\r\n", "\n")
}

func validateHandoffText(s string, limit int) error {
	if len(s) > limit {
		return fmt.Errorf("handoff text exceeds %d bytes", limit)
	}
	if !utf8.ValidString(s) || strings.ContainsFunc(s, func(r rune) bool {
		return (unicode.IsControl(r) && r != '\t' && r != '\n') || unicode.Is(unicode.Bidi_Control, r)
	}) {
		return errors.New("handoff text contains unsupported control characters or invalid UTF-8")
	}
	return nil
}

// Read just one line so the interactive host inherits the terminal and any pending input.
func (a app) handoffChoice(prompt string) (string, error) {
	const maxChoiceBytes = 64
	for {
		if _, err := io.WriteString(a.out, prompt); err != nil {
			return "", err
		}
		var line strings.Builder
		var ch [1]byte
		for {
			if _, err := io.ReadFull(a.in, ch[:]); err != nil {
				if errors.Is(err, io.EOF) {
					return "", nil
				}
				return "", err
			}
			if ch[0] == '\n' {
				break
			}
			if line.Len() <= maxChoiceBytes {
				line.WriteByte(ch[0])
			}
		}
		if line.Len() <= maxChoiceBytes {
			return strings.TrimSpace(line.String()), nil
		}
		if _, err := fmt.Fprintln(a.out, "입력이 너무 깁니다. 다시 입력하세요."); err != nil {
			return "", err
		}
	}
}

func (a app) reviewHandoff(name, draft string) (string, error) {
	for {
		if err := validateHandoffText(draft, handoffMaxBytes); err != nil {
			return "", err
		}
		if strings.TrimSpace(draft) == "" {
			return "", nil
		}
		if _, err := fmt.Fprintf(a.out, "\n%s에 보낼 첫 입력\n\n%s\n\n", name, draft); err != nil {
			return "", err
		}
		action, err := a.handoffChoice("send=전달, edit=편집, cancel 또는 Enter=취소 > ")
		if err != nil {
			return "", err
		}
		switch action {
		case "send":
			return draft, nil
		case "", "cancel":
			return "", nil
		case "edit":
			draft, err = a.editHandoff(draft)
			if err != nil {
				return "", err
			}
		default:
			if _, err := fmt.Fprintln(a.out, "send, edit, cancel 중 하나를 입력하세요."); err != nil {
				return "", err
			}
		}
	}
}

func (a app) editHandoff(draft string) (string, error) {
	f, err := os.CreateTemp("", "ein-handoff-*.md")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	_, err = io.WriteString(f, draft)
	closeErr := f.Close()
	if err := errors.Join(err, closeErr); err != nil {
		return "", err
	}
	editor := os.Getenv("VISUAL")
	if editor == "" {
		editor = os.Getenv("EDITOR")
	}
	if editor == "" {
		editor = "vi"
	}
	// VISUAL and EDITOR are user-supplied shell commands (e.g. "code --wait").
	// Pass the private filename separately so shell quoting never changes its meaning.
	cmd := exec.Command("sh", "-c", editor+` "$1"`, "ein-handoff-editor", f.Name())
	cmd.Stdin, cmd.Stdout, cmd.Stderr = a.in, a.out, a.err
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("handoff editor: %w", err)
	}
	// CRLF can take twice as many bytes as the normalized draft checked at review.
	b, err := a.readInput(f.Name(), 2*handoffMaxBytes)
	return normalizeHandoffLines(string(b)), err
}
