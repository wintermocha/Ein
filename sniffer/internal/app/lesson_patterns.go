package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"golang.org/x/text/unicode/norm"
)

type lessonSource struct {
	Session string `json:"session"`
	Message string `json:"message"`
	Task    string `json:"task"`
}

type lessonReason struct {
	Path      string   `json:"path,omitempty"`
	Command   []string `json:"command,omitempty"`
	Criterion string   `json:"criterion,omitempty"`
	Feedback  string   `json:"feedback,omitempty"`
}

type lessonEvent struct {
	Kind    string         `json:"kind"`
	Source  lessonSource   `json:"source"`
	Tags    []string       `json:"tags,omitempty"`
	Reasons []lessonReason `json:"reasons"`
}

type lessonPattern struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Example string `json:"example"`
}

func lessonHash(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		// Length framing is provided by JSON for arbitrary source text.
		b, _ := json.Marshal(part)
		h.Write(b)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func lessonWords(s string) string {
	return norm.NFC.String(strings.ToLower(strings.Join(strings.Fields(s), " ")))
}

func (e lessonEvent) patterns() ([]lessonPattern, error) {
	if e.Source.Session == "" || e.Source.Message == "" || e.Source.Task == "" ||
		len(e.Reasons) == 0 || len(e.Reasons) > 20 || len(e.Tags) > 16 {
		return nil, errors.New("출처 식별자와 1~20개의 교훈 사유가 필요합니다")
	}
	tags := make([]string, 0, len(e.Tags))
	for _, tag := range e.Tags {
		normalized := lessonWords(tag)
		if normalized == "" || len(normalized) > 128 {
			return nil, errors.New("교훈 도메인 태그가 올바르지 않습니다")
		}
		tags = append(tags, normalized)
	}
	slices.Sort(tags)
	tagJSON, _ := json.Marshal(slices.Compact(tags))
	patterns := make([]lessonPattern, 0, len(e.Reasons))
	for _, reason := range e.Reasons {
		var kind, key, example string
		switch e.Kind {
		case "correction":
			kind, key, example = "correction", lessonWords(reason.Feedback), reason.Feedback
			if len(e.Reasons) != 1 || reason.Path != "" || reason.Command != nil || reason.Criterion != "" {
				return nil, errors.New("사용자 정정에는 정정 텍스트만 지정할 수 있습니다")
			}
			// A terse response can mean different things even within one domain.
			if len(tags) == 0 || len(strings.Fields(key)) < 3 {
				key = lessonHash(e.Source.Session, e.Source.Message, e.Source.Task, key)
			}
		case "rework":
			switch {
			case reason.Path != "":
				kind, key, example = "check_path", reason.Path, reason.Path
			case len(reason.Command) != 0:
				command, _ := json.Marshal(reason.Command)
				kind, key, example = "check_command", string(command), string(command)
			case lessonWords(reason.Criterion) != "":
				kind, key, example = "criterion", lessonWords(reason.Criterion), reason.Criterion
			default:
				kind, key, example = "feedback", lessonWords(reason.Feedback), reason.Feedback
			}
		default:
			return nil, errors.New("교훈 사건 유형은 correction 또는 rework여야 합니다")
		}
		if strings.TrimSpace(example) == "" || len(example) > 16*1024 {
			return nil, errors.New("교훈 사유는 비어 있지 않은 16 KiB 이하의 텍스트여야 합니다")
		}
		patterns = append(patterns, lessonPattern{
			ID: lessonHash(kind, string(tagJSON), key), Kind: kind, Example: example,
		})
	}
	return patterns, nil
}
