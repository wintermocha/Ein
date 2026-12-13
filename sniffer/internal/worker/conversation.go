package worker

import (
	"context"
	"slices"
	"time"

	"ein.local/sniffer/internal/host"
	"ein.local/sniffer/internal/native"
	"ein.local/sniffer/internal/recall"
)

const rememberedPrompts = 64

type agyInvocation struct {
	id, promptID       string
	stopped, cancelled bool
}

type conversation struct {
	invocations                                         []agyInvocation
	root, query, history, pending, lastEvent, signature string
	prepared                                            []native.Reference
	stops                                               []string
	prompts                                             []string // prompt event IDs that started turns, current last
	binding                                             recall.Binding
	session                                             native.Session
	job                                                 *job
	suspended, invoked                                  bool
	carryUntil                                          time.Time
	eventGate                                           chan struct{}
}

// An agy invocation number may advance several times within one user request.
// Only a previously observed identity can associate a late Stop with an older
// prompt. A new number on Stop is valid and is recorded for possible retries.
func (s *conversation) acceptAgyInvocation(v host.Event) bool {
	if v.TurnID == "" {
		return true
	}
	promptID := ""
	if len(s.prompts) > 0 {
		promptID = s.prompts[len(s.prompts)-1]
	}
	stopping := v.Name == "Stop"
	index := slices.IndexFunc(s.invocations, func(prior agyInvocation) bool { return prior.id == v.TurnID })
	if index >= 0 {
		old := s.invocations[index]
		if stopping && (old.promptID != promptID || (old.stopped && (old.cancelled || !v.Cancel))) {
			return false
		}
		if !stopping && old.promptID == promptID {
			return true
		}
		s.invocations = slices.Delete(s.invocations, index, index+1)
	}
	s.invocations = append(s.invocations, agyInvocation{id: v.TurnID, promptID: promptID, stopped: stopping, cancelled: v.Cancel})
	if len(s.invocations) > rememberedPrompts {
		s.invocations = slices.Delete(s.invocations, 0, 1)
	}
	return true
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
	s.prompts = rememberEvent(s.prompts, id)
}
func rememberEvent(events []string, id string) []string {
	events = append(events, id)
	if len(events) > rememberedPrompts {
		return slices.Delete(events, 0, len(events)-rememberedPrompts)
	}
	return events
}
