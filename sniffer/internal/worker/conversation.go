package worker

import (
	"context"
	"slices"

	"ein.local/sniffer/internal/native"
	"ein.local/sniffer/internal/recall"
)

const rememberedPrompts = 64

type conversation struct {
	query, history, pending, lastEvent, signature string
	prompts                                       []string // prompt event IDs that started turns, current last
	binding                                       recall.Binding
	session                                       native.Session
	job                                           *job
	suspended                                     bool
	eventGate                                     chan struct{}
}

// Keep disk transitions ordered within this conversation, not across workers.
func (s *conversation) enter(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case s.eventGate <- struct{}{}:
		if err := ctx.Err(); err != nil {
			s.leave()
			return err
		}
		return nil
	}
}

func (s *conversation) leave() { <-s.eventGate }

// Detach a busy transport before accepting another prompt. Native APIs are
// sequential; a cancelled Run must never race a new Run on the same thread.
func stopJob(s *conversation) {
	if s.job == nil {
		return
	}
	select {
	case <-s.job.done:
	default:
		s.job.cancel()
		s.session = nil
	}
	s.job = nil
}

func (s *conversation) currentPrompt(id string) bool {
	return len(s.prompts) > 0 && s.prompts[len(s.prompts)-1] == id
}

func (s *conversation) earlierPrompt(id string) bool {
	i := slices.Index(s.prompts, id)
	return i >= 0 && i < len(s.prompts)-1
}

func (s *conversation) rememberPrompt(id string) {
	s.prompts = append(s.prompts, id)
	if len(s.prompts) > rememberedPrompts {
		s.prompts = slices.Delete(s.prompts, 0, len(s.prompts)-rememberedPrompts)
	}
}
