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

	"ein.local/sniffer/internal/config"
)

const (
	evalName          = "ein_eval"
	evalWorkerCommand = "__ein-eval-op"
	evalMaxOps        = 16
	evalRootFD        = 3 // First exec.Cmd.ExtraFiles entry.
)

var (
	errEvalTime  = errors.New("배치 실행 시간 한도를 초과했습니다")
	errEvalIdle  = errors.New("조회 완료를 기다리는 유휴 시간 한도를 초과했습니다")
	errEvalBytes = errors.New("결과 바이트 한도를 초과했습니다")
	errEvalLines = errors.New("결과 줄 수 한도를 초과했습니다")
	errEvalRoot  = errors.New("프로젝트 디렉터리가 변경됐습니다. ein_eval 서버를 다시 연결하세요")
)

type evalRunner struct {
	executable, root, home string
	total, idle            time.Duration
	maxBytes, maxLines     int
	rootHandle             *os.File
	rootInfo               os.FileInfo
	einConfig              string
	rootRelativeEinConfig  string
}

func (r *evalRunner) pinWorkspace() error {
	badRoot := errors.New("eval-mcp --root에 접근 가능한 프로젝트 절대 경로를 지정하세요")
	if !filepath.IsAbs(r.root) {
		return badRoot
	}
	dir, err := filepath.EvalSymlinks(r.root)
	if err != nil || dir == string(filepath.Separator) {
		return badRoot
	}
	handle, err := os.Open(dir)
	if err != nil {
		return badRoot
	}
	info, err := handle.Stat()
	if err != nil || !info.IsDir() {
		handle.Close()
		return badRoot
	}
	einConfig, err := config.EinConfigPath()
	if err != nil {
		handle.Close()
		return errors.New("서버 시작 위치에서 EIN_CONFIG 경로를 확인할 수 없습니다")
	}
	r.root = dir
	r.rootHandle, r.rootInfo, r.einConfig = handle, info, einConfig
	// Keep EIN_CONFIG's logical path for relative registrations. Compare its
	// location at startup so a path alias cannot bypass the rooted read.
	configLocation := einConfig
	if !config.Within(dir, configLocation) {
		if parent, err := filepath.EvalSymlinks(filepath.Dir(einConfig)); err == nil {
			configLocation = filepath.Join(parent, filepath.Base(einConfig))
		}
	}
	if config.Within(dir, configLocation) {
		r.rootRelativeEinConfig, _ = filepath.Rel(dir, configLocation)
	}
	return nil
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
	executable, err := os.Executable()
	if err != nil {
		return errors.New("조회 작업 프로세스를 시작할 수 없습니다")
	}
	runner := defaultEvalRunner(executable, *root, a.paths.Home)
	if err := runner.pinWorkspace(); err != nil {
		return err
	}
	defer runner.rootHandle.Close()
	return a.serveEvalMCP(runner)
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
	if !r.matchesRoot() {
		return nil, errEvalRoot
	}
	// The memory store is addressed by absolute paths, not the verified cwd.
	if (op.Op == evalMemoryRead || op.Op == evalMemorySearch) && config.Within(r.root, r.home) {
		return nil, errors.New("기억을 조회하려면 EIN_HOME을 프로젝트 디렉터리 밖에 두고 서버를 다시 연결하세요")
	}
	var status evalWorkerStatus
	cmd.Args = append(cmd.Args, r.root, r.rootRelativeEinConfig)
	cmd.ExtraFiles = []*os.File{r.rootHandle}
	cmd.Env = append(cmd.Environ(), "EIN_CONFIG="+r.einConfig)
	cmd.Stderr = &status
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
	if !r.matchesRoot() || string(status.prefix[:status.n]) == evalRootMismatch {
		return nil, errEvalRoot
	}
	if err != nil {
		return nil, errors.New("조회 작업 프로세스가 비정상 종료됐습니다")
	}
	return output, nil
}

func (r evalRunner) matchesRoot() bool {
	info, err := os.Stat(r.root)
	return err == nil && os.SameFile(r.rootInfo, info)
}

// Keep only the private status prefix, not the worker's diagnostics.
type evalWorkerStatus struct {
	prefix [len(evalRootMismatch)]byte
	n      int
}

func (s *evalWorkerStatus) Write(p []byte) (int, error) {
	s.n += copy(s.prefix[s.n:], p)
	return len(p), nil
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
