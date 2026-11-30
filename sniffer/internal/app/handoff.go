package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/host"
)

const handoffHelp = `ein handoff [claude|codex|agy]
ein handoff prepare [--test-result TEXT] [--question TEXT] [--next TEXT]

prepare는 현재 작업 폴더와 브랜치에 인수인계 메모를 저장합니다.
handoff에서 요약을 확인하고 send(전달), edit(편집), cancel(취소) 중 하나를 입력하세요.
`

const handoffGuide = `When a test failure or unfinished investigation will carry over to another agent, prepare its handoff from the task directory with "$EIN_SNIFFER_BIN" handoff prepare [--test-result TEXT] [--question TEXT] [--next TEXT]. Summarize the last test you actually observed, open questions and next check. Omit unknown results. The user reviews and sends it with ein handoff.`

type handoffNotes struct {
	Test     string    `json:"test,omitempty"`
	Question string    `json:"question,omitempty"`
	Next     string    `json:"next,omitempty"`
	SavedAt  time.Time `json:"savedAt"`
}

func (a app) handoff(args []string) error {
	prepare := len(args) > 0 && args[0] == "prepare"
	if prepare {
		args = args[1:]
	}
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		_, err := io.WriteString(a.out, handoffHelp)
		return err
	}
	name := ""
	var err error
	if !prepare && len(args) > 0 {
		if len(args) != 1 {
			return errors.New("usage: ein handoff [claude|codex|agy]")
		}
		name, err = host.Canonical(args[0])
		if err != nil {
			return err
		}
	}
	c, err := config.Load(a.paths)
	if err != nil {
		return err
	}
	binding, err := a.resolveDelegation(c, "", "")
	if err != nil {
		return err
	}
	git, err := readHandoffGit(binding.Directory, c)
	if err != nil {
		return err
	}
	key := strings.Join([]string{binding.ProjectID, binding.Env[expectedFolderEnv], binding.Directory, git.Branch}, "\x00")
	path := filepath.Join(a.paths.State, "handoffs", fmt.Sprintf("%x.json", sha256.Sum256([]byte(key))))
	if prepare {
		return a.prepareHandoff(path, args)
	}
	if name == "" {
		choice, err := a.handoffChoice("받을 실행기를 입력하세요 [claude/codex/agy, Enter=취소] ")
		if err != nil || choice == "" || choice == "cancel" {
			return err
		}
		name, err = host.Canonical(choice)
		if err != nil {
			return err
		}
	}
	var notes handoffNotes
	data, err := a.readInput(path, handoffMaxBytes*6)
	if err == nil {
		if err := json.Unmarshal(data, &notes); err != nil {
			return fmt.Errorf("read handoff notes: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	draft, err := a.reviewHandoff(name, notes.summary(binding, git))
	if err != nil || draft == "" {
		return err
	}
	current, err := readHandoffGit(binding.Directory, c)
	if err != nil {
		return err
	}
	if current.Branch != git.Branch {
		return errors.New("검토 중 브랜치가 바뀌었습니다. ein handoff로 다시 확인하세요")
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	run := []string{self, "run", name, "--"}
	if name == "agy" {
		return binding.exec(append(run, "--prompt-interactive="+draft))
	}
	return binding.exec(append(run, "--", draft))
}

func (a app) prepareHandoff(path string, args []string) error {
	var notes handoffNotes
	f := a.flags("handoff prepare")
	f.StringVar(&notes.Test, "test-result", "", "last observed test command and result")
	f.StringVar(&notes.Question, "question", "", "open questions")
	f.StringVar(&notes.Next, "next", "", "next action")
	if err := parse(f, args); err != nil {
		return err
	}
	notes.Test = normalizeHandoffLines(notes.Test)
	notes.Question = normalizeHandoffLines(notes.Question)
	notes.Next = normalizeHandoffLines(notes.Next)
	context := strings.Join([]string{notes.Test, notes.Question, notes.Next}, "\n")
	if strings.TrimSpace(context) == "" {
		return errors.New("handoff prepare requires --test-result, --question, or --next")
	}
	if err := validateHandoffText(context, handoffMaxBytes/2); err != nil {
		return err
	}
	notes.SavedAt = time.Now().UTC()
	b, err := json.Marshal(notes)
	if err != nil {
		return err
	}
	if err = config.AtomicWrite(path, b, 0600); err != nil {
		return err
	}
	_, err = fmt.Fprintln(a.out, "인수인계 메모를 저장했습니다. 같은 폴더에서 ein handoff로 검토하세요.")
	return err
}

func (n handoffNotes) summary(b delegatedProject, git handoffGit) string {
	branch, changes := git.Branch, git.Changes
	switch {
	case branch == "":
		branch, changes = "Git 저장소 없음", "미확인"
	case changes == "":
		changes = "없음"
	case len(changes) > 12*1024:
		end := strings.LastIndexByte(changes[:12*1024], '\n') + 1
		changes = changes[:end] + "… (나머지 변경 파일 생략)"
	}
	test := n.Test
	if strings.TrimSpace(test) == "" {
		test = "미확인"
	} else {
		test += "\n그 외 테스트: 미확인"
	}
	when := ""
	if !n.SavedAt.IsZero() {
		when = "메모 작성 시각: " + n.SavedAt.Local().Format(time.RFC3339) + "\n"
	}
	filesLabel := "변경 파일"
	if git.Root != "" {
		filesLabel += " (" + git.Root + " 기준)"
	}
	return fmt.Sprintf("작업 인수인계\n프로젝트: %s\n작업 폴더: %s\n브랜치: %s\n%s:\n%s\n\n%s마지막으로 확인한 테스트: %s\n미해결 질문: %s\n다음 작업: %s",
		b.ProjectID, b.Directory, branch, filesLabel, changes, when, test, emptyNote(n.Question), emptyNote(n.Next))
}

func emptyNote(s string) string {
	if strings.TrimSpace(s) == "" {
		return "기록 없음"
	}
	return s
}
