package store

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
)

type blobBatch struct {
	cancel context.CancelFunc
	cmd    *exec.Cmd
	input  io.WriteCloser
	output *bufio.Reader
}

func (s *Store) startBlobBatch(ctx context.Context) (*blobBatch, error) {
	ctx, cancel := context.WithCancel(ctx)
	cmd := s.gitCommand(ctx, nil, "cat-file", "--batch")
	input, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		_ = input.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("git cat-file --batch: %w", err)
	}
	return &blobBatch{cancel, cmd, input, bufio.NewReader(output)}, nil
}

func (b *blobBatch) read(oid string, limit int) ([]byte, error) {
	// Request one blob at a time so neither pipe can fill while the other
	// waits, and parse the size before allocating or reading its body.
	if _, err := io.WriteString(b.input, oid+"^{blob}\n"); err != nil {
		return nil, fmt.Errorf("write Git blob request: %w", err)
	}
	header, err := b.output.ReadSlice('\n')
	if err != nil {
		return nil, fmt.Errorf("read Git blob header: %w", err)
	}
	fields := strings.Fields(string(header))
	if len(fields) != 3 || fields[1] != "blob" {
		return nil, fmt.Errorf("Git object is missing or not a blob")
	}
	size, err := strconv.ParseUint(fields[2], 10, 64)
	if err != nil {
		return nil, fmt.Errorf("invalid Git blob size")
	}
	if size > uint64(limit) {
		return nil, fmt.Errorf("snapshot exceeds size limit")
	}
	data := make([]byte, int(size))
	if _, err := io.ReadFull(b.output, data); err != nil {
		return nil, fmt.Errorf("read Git blob contents: %w", err)
	}
	if end, err := b.output.ReadByte(); err != nil || end != '\n' {
		return nil, fmt.Errorf("invalid Git blob terminator")
	}
	return data, nil
}

func (b *blobBatch) finish(err error) error {
	defer b.cancel()
	closeErr := b.input.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		if _, end := b.output.ReadByte(); end != io.EOF {
			err = fmt.Errorf("unexpected output after Git blob batch")
		}
	}
	if err != nil {
		// An unread rejected blob may have left Git blocked writing stdout.
		b.cancel()
	}
	if waitErr := b.cmd.Wait(); err == nil && waitErr != nil {
		err = fmt.Errorf("git cat-file --batch: %w", waitErr)
	}
	return err
}
