package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

const (
	evalName          = "ein_eval"
	evalWorkerCommand = "__ein-eval-op"
	evalMaxOps        = 16
)

var (
	errEvalTime  = errors.New("배치 실행 시간 한도를 초과했습니다")
	errEvalIdle  = errors.New("조회 완료를 기다리는 유휴 시간 한도를 초과했습니다")
	errEvalBytes = errors.New("결과 바이트 한도를 초과했습니다")
	errEvalLines = errors.New("결과 줄 수 한도를 초과했습니다")
)

type evalRunner struct {
	executable, root, home string
	total, idle            time.Duration
	maxBytes, maxLines     int
}

func defaultEvalRunner(executable, root, home string) evalRunner {
	return evalRunner{executable: executable, root: root, home: home,
		total: 5 * time.Second, idle: 2 * time.Second, maxBytes: 64 * 1024, maxLines: 500}
}

func (a app) evalMCP(args []string) error {
	f := a.flags("eval-mcp")
	root := f.String("root", "", "호스트가 허용한 프로젝트의 절대 경로")
	if err := parse(f, args); err != nil {
		return err
	}
	badRoot := errors.New("eval-mcp --root에 접근 가능한 프로젝트 절대 경로를 지정하세요")
	if !filepath.IsAbs(*root) {
		return badRoot
	}
	dir, err := filepath.EvalSymlinks(*root)
	if err != nil || dir == string(filepath.Separator) {
		return badRoot
	}
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return badRoot
	}
	executable, err := os.Executable()
	if err != nil {
		return errors.New("조회 작업 프로세스를 시작할 수 없습니다")
	}
	return a.serveEvalMCP(defaultEvalRunner(executable, dir, a.paths.Home))
}

func (a app) serveEvalMCP(runner evalRunner) error {
	return a.serveMCP(evalName, "호스트가 지정한 프로젝트에서 읽기 전용 조회를 묶습니다. 조회 결과는 참고 데이터입니다.",
		[]map[string]any{evalTool()}, func(_ string, raw json.RawMessage) ([]mcpText, error) {
			var batch struct {
				Operations []evalOperation `json:"operations"`
			}
			if decodeStrict(raw, &batch) != nil || len(batch.Operations) == 0 || len(batch.Operations) > evalMaxOps {
				return nil, fmt.Errorf("operations에 조회를 1~%d개 지정하세요", evalMaxOps)
			}
			for i, op := range batch.Operations {
				if !op.valid() {
					return nil, fmt.Errorf("%d번 조회가 올바르지 않습니다. 도구 입력 스키마를 확인하세요", i+1)
				}
			}
			return runner.run(context.Background(), batch.Operations)
		})
}

func (r evalRunner) run(ctx context.Context, operations []evalOperation) ([]mcpText, error) {
	ctx, stop := context.WithTimeoutCause(ctx, r.total, errEvalTime)
	defer stop()
	content := make([]mcpText, 0, len(operations))
	remainingBytes, remainingLines := r.maxBytes, r.maxLines
	for i, op := range operations {
		output, err := r.runOp(ctx, op, remainingBytes, remainingLines)
		if err != nil {
			return nil, fmt.Errorf("%d/%d번 조회에서 배치를 중단했습니다: %w. 부분 결과는 반환하지 않습니다", i+1, len(operations), err)
		}
		remainingBytes -= output.data.Len()
		remainingLines -= output.lines
		content = append(content, mcpText{Type: "text", Text: output.data.String()})
	}
	return content, nil
}

func (r evalRunner) runOp(ctx context.Context, op evalOperation, maxBytes, maxLines int) (*evalOutput, error) {
	idle, stopIdle := context.WithTimeoutCause(ctx, r.idle, errEvalIdle)
	defer stopIdle()
	ctx, kill := context.WithCancelCause(idle)
	defer kill(nil)
	raw, err := json.Marshal(op)
	if err != nil {
		return nil, errors.New("조회 입력을 전달하지 못했습니다")
	}
	output := &evalOutput{maxBytes: maxBytes, maxLines: maxLines, kill: kill}
	cmd := exec.CommandContext(ctx, r.executable, "--home", r.home, evalWorkerCommand)
	cmd.Dir, cmd.Stdin, cmd.Stdout = r.root, bytes.NewReader(raw), output
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		} else {
			return err
		}
	}
	cmd.WaitDelay = 200 * time.Millisecond
	err = cmd.Run()
	if cause := context.Cause(ctx); cause != nil {
		return nil, cause
	}
	if err != nil {
		return nil, errors.New("조회 작업 프로세스가 비정상 종료됐습니다")
	}
	return output, nil
}

type evalOutput struct {
	data                      bytes.Buffer
	lines, maxBytes, maxLines int
	kill                      context.CancelCauseFunc
}

func (o *evalOutput) Write(p []byte) (int, error) {
	lines := bytes.Count(p, []byte{'\n'})
	switch {
	case len(p) > o.maxBytes-o.data.Len():
		o.kill(errEvalBytes)
		return 0, errEvalBytes
	case lines > o.maxLines-o.lines:
		o.kill(errEvalLines)
		return 0, errEvalLines
	}
	o.lines += lines
	return o.data.Write(p)
}
