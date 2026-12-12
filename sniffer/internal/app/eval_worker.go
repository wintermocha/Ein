package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"
)

const (
	evalRead         = "read"
	evalSearch       = "search"
	evalMemorySearch = "memory_search"
	evalMemoryRead   = "memory_read"
	evalInputSize    = 32 * 1024
	evalScanBytes    = 256 * 1024
	evalRootMismatch = "ein_eval_root_mismatch\n"
)

type evalOperation struct {
	Op    string `json:"op"`
	Path  string `json:"path,omitempty"`
	Query string `json:"query,omitempty"`
	ID    string `json:"id,omitempty"`
}

func (op evalOperation) valid() bool {
	pathOK := len(op.Path) <= 1024 && filepath.IsLocal(op.Path) && filepath.Clean(op.Path) != "." && !strings.ContainsRune(op.Path, 0)
	queryOK := len(op.Query) <= 1024 && strings.TrimSpace(op.Query) != ""
	switch op.Op {
	case evalRead:
		return pathOK && op.Query == "" && op.ID == ""
	case evalSearch:
		return pathOK && queryOK && op.ID == ""
	case evalMemorySearch:
		return queryOK && op.Path == "" && op.ID == ""
	case evalMemoryRead:
		return len(op.ID) <= 128 && strings.TrimSpace(op.ID) != "" && op.Path == "" && op.Query == ""
	default:
		return false
	}
}

func evalTool() map[string]any {
	var variants []map[string]any
	for _, variant := range []struct {
		name   string
		fields []string
	}{
		{evalRead, []string{"path"}}, {evalSearch, []string{"path", "query"}},
		{evalMemorySearch, []string{"query"}}, {evalMemoryRead, []string{"id"}},
	} {
		props := map[string]any{"op": map[string]any{"const": variant.name}}
		for _, field := range variant.fields {
			props[field] = map[string]any{"type": "string", "minLength": 1}
		}
		variants = append(variants, map[string]any{"type": "object", "properties": props,
			"required": append([]string{"op"}, variant.fields...), "additionalProperties": false})
	}
	return mcpTool(evalName, "파일 읽기, 파일 내 문자열 검색과 Sniffer 기억 조회를 순서대로 실행합니다.",
		map[string]any{"operations": map[string]any{"type": "array", "minItems": 1, "maxItems": evalMaxOps,
			"items": map[string]any{"oneOf": variants}}}, []string{"operations"}, true)
}

type evalLine struct {
	Number int    `json:"line"`
	Text   string `json:"text"`
}

func (a app) evalWorker(args []string) error {
	if len(args) != 2 || !filepath.IsAbs(args[0]) || (args[1] != "" && !filepath.IsLocal(args[1])) {
		return errors.New("잘못된 조회 작업 경로입니다")
	}
	// Verify the cwd selected by exec, not the pathname checked by the parent.
	// The kernel keeps "." bound to this directory even if it is renamed.
	handle := os.NewFile(evalRootFD, "ein-eval-root")
	approved, statErr := handle.Stat()
	handle.Close()
	cwd, cwdErr := os.Stat(".")
	if statErr != nil || cwdErr != nil || !os.SameFile(approved, cwd) {
		if _, err := io.WriteString(a.err, evalRootMismatch); err != nil {
			return err
		}
		return errEvalRoot
	}
	raw, err := io.ReadAll(io.LimitReader(a.in, evalInputSize+1))
	var op evalOperation
	if err != nil || len(raw) > evalInputSize || decodeStrict(raw, &op) != nil || !op.valid() {
		return errors.New("잘못된 조회 작업 입력입니다")
	}
	result := map[string]any{"op": op.Op}
	switch op.Op {
	case evalRead, evalSearch:
		result["path"] = op.Path
		lines, err := evalFile(op)
		if err != nil {
			result["error"] = err.Error()
		} else {
			result["lines"] = lines
		}
	case evalMemorySearch, evalMemoryRead:
		binding, err := a.bindProjectAt("", "", false, evalWorkspace{args[0], args[1]})
		if err == nil {
			params := map[string]any{"id": op.ID}
			if op.Op == evalMemorySearch {
				params = map[string]any{"query": op.Query, "limit": 10}
			}
			payload, marshalErr := json.Marshal(params)
			if marshalErr != nil {
				return marshalErr
			}
			var value any
			value, err = a.mcpCall(binding, op.Op, payload)
			if err == nil {
				result["result"] = value
			}
		}
		if err != nil {
			result["error"] = "기억을 조회할 수 없습니다. 프로젝트 바인딩과 Sniffer 설정을 확인하세요."
		}
	}
	return a.json(result)
}

func evalFile(op evalOperation) ([]evalLine, error) {
	unreadable := errors.New("프로젝트 안의 일반 파일을 읽을 수 없습니다")
	root, err := os.OpenRoot(".")
	if err != nil {
		return nil, unreadable
	}
	defer root.Close()
	path := filepath.Clean(op.Path)
	if info, err := root.Stat(path); err != nil || !info.Mode().IsRegular() {
		return nil, unreadable
	}
	// Nonblocking open also covers a regular file replaced by a FIFO after Stat.
	f, err := root.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, unreadable
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, unreadable
	}
	data, err := io.ReadAll(io.LimitReader(f, evalScanBytes+1))
	if err != nil {
		return nil, unreadable
	}
	if len(data) > evalScanBytes {
		return nil, errors.New("파일 조회 크기 한도(256 KiB)를 초과했습니다")
	}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return nil, errors.New("UTF-8 텍스트 파일만 조회할 수 있습니다")
	}
	lines := []evalLine{}
	if len(data) == 0 {
		return lines, nil
	}
	number := 0
	for line := range strings.SplitSeq(strings.TrimSuffix(string(data), "\n"), "\n") {
		number++
		line = strings.TrimSuffix(line, "\r")
		if op.Op == evalRead || strings.Contains(line, op.Query) {
			lines = append(lines, evalLine{Number: number, Text: line})
		}
	}
	return lines, nil
}
