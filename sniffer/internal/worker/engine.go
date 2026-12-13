// Package worker adapts persistent native conversations for Codex and agy.
// Claude uses its native mod and the standalone bridge, without a Go worker.
package worker

import (
	"context"
	"crypto/sha256"
	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/host"
	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/native"
	"ein.local/sniffer/internal/recall"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type SnapshotFunc func(context.Context) (model.Snapshot, error)
type SessionFactory func(string) (native.Session, error)
type Response = recall.Response
type Ack struct {
	ConversationID string `json:"conversation_id"`
	Epoch          int    `json:"epoch"`
	DeliveryID     string `json:"delivery_id"`
	Outcome        string `json:"outcome"`
}
type RecallRequest struct {
	ConversationID string   `json:"conversation_id"`
	IDs            []string `json:"ids"`
	Force          bool     `json:"force"`
	EventID        string   `json:"event_id"`
}
type job struct {
	done     chan struct{}
	cancel   context.CancelFunc
	binding  recall.Binding
	decision native.Decision
	err      error
}
type Engine struct {
	Host, Project, Owner string
	Paths                config.Paths
	Limits               config.Recall
	Handoff              config.Handoff
	Core                 *recall.Service
	Factory              SessionFactory
	ctx                  context.Context
	cancel               context.CancelFunc
	mu                   sync.Mutex
	wg                   sync.WaitGroup
	sessions             map[string]*conversation
	handoff              map[string]*handoffState
	latest               string
}

func New(ctx context.Context, p config.Paths, c config.Config, h, project, owner string, snapshot SnapshotFunc, factory SessionFactory) *Engine {
	ctx, cancel := context.WithCancel(ctx)
	core := recall.New(p, c, snapshot)
	core.ExpectedProject = project
	return &Engine{Host: h, Project: project, Owner: owner, Paths: p, Limits: c.Recall, Handoff: c.Handoff, Core: core, Factory: factory, ctx: ctx, cancel: cancel, sessions: map[string]*conversation{}, handoff: map[string]*handoffState{}}
}
func RandomID() string { return recall.ID() }
func (e *Engine) Close() {
	e.cancel()
	e.mu.Lock()
	for _, s := range e.sessions {
		if s.job != nil {
			s.job.cancel()
		}
	}
	e.mu.Unlock()
	done := make(chan struct{})
	go func() { e.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
	}
	e.mu.Lock()
	states := make([]*conversation, 0, len(e.sessions))
	for _, s := range e.sessions {
		states = append(states, s)
	}
	e.mu.Unlock()
	cleanupCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	for _, s := range states {
		e.mu.Lock()
		session, binding := s.session, s.binding
		e.mu.Unlock()
		if session != nil {
			_ = session.Close()
		}
		if s.enter(cleanupCtx) == nil {
			_, _ = e.Core.CancelContext(cleanupCtx, binding, false)
			s.leave()
		}
	}
}

var errWorkspaceChanged = errors.New("workspace binding changed")

func (e *Engine) validateEvent(v host.Event) (string, error) {
	if v.Host != e.Host || v.ConversationID == "" || !host.ValidQuery(v.Query) || len(v.Context) > 32*1024 {
		return "", errors.New("invalid event binding or budget")
	}
	c, err := config.Load(e.Paths)
	if err != nil {
		return "", err
	}
	id, err := c.ResolveWorkspaces(v.WorkspacePaths)
	if err != nil {
		return "", errors.Join(errWorkspaceChanged, err)
	}
	f, err := c.Folder(v.WorkspacePaths[0])
	if err != nil {
		return "", err
	}
	if f.Bound != (e.Core.ExpectedFolder != "") || (f.Bound && f.Scope() != e.Core.ExpectedFolder) {
		return "", errWorkspaceChanged
	}
	if id != e.Project {
		return "", errWorkspaceChanged
	}
	if v.ProjectID != "" && strings.TrimPrefix(v.ProjectID, "project:") != e.Project {
		return "", errors.New("wrong project binding")
	}
	return f.Root, nil
}
func canInject(h, event string) bool {
	if h == "codex" {
		return event == "SessionStart" || event == "UserPromptSubmit" || event == "PreToolUse" || event == "PostToolUse"
	}
	return h == "agy" && event == "PreInvocation"
}

// EventBudget bounds one hook request from hook entry; the hook and the worker
// share it. Events that cannot inject context only record observations or clean
// up, so they keep a short fixed budget. A zero wait turns automatic recall off,
// so every event is then recorded the same way and manual recall keeps working.
func EventBudget(h string, v host.Event, waitMillis int) time.Duration {
	if v.Cancel || v.EpochReset || waitMillis == 0 || !canInject(h, v.Name) {
		return time.Second
	}
	return time.Duration(waitMillis) * time.Millisecond
}
func clipTail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[len(s)-n:]
	for !utf8.ValidString(s) && len(s) > 0 {
		s = s[1:]
	}
	return "[older observations omitted]\n" + s
}

// Handle answers one hook event. A model-request report only records context
// occupancy; it never enters recall, since its output cannot reach the model.
func (e *Engine) Handle(ctx context.Context, v host.Event) (Response, error) {
	if v.Name == "PostModelRequest" {
		e.observeHandoff(v)
		return Response{Status: "observed", ConversationID: v.ConversationID}, nil
	}
	out, err := e.handleWithinBudget(ctx, v)
	if err == nil {
		out.Notice = e.observeHandoff(v)
	}
	return out, err
}

func (e *Engine) handleWithinBudget(ctx context.Context, v host.Event) (Response, error) {
	// Read the limit once here: the handling goroutine may outlive this call.
	waitMillis := e.Limits.WaitMillis
	wait, cancel := context.WithTimeout(ctx, EventBudget(e.Host, v, waitMillis))
	defer cancel()
	stop := context.AfterFunc(e.ctx, cancel)
	defer stop()
	type result struct {
		response Response
		err      error
	}
	done := make(chan result, 1)
	// The deadline also bounds callers when a filesystem operation cannot be
	// interrupted. The operation retains its conversation gate until it exits.
	go func() {
		out, err := e.handle(wait, v, waitMillis > 0)
		done <- result{out, err}
	}()
	select {
	case <-wait.Done():
	case r := <-done:
		if wait.Err() == nil {
			return r.response, r.err
		}
	}
	if err := ctx.Err(); err != nil {
		return Response{}, err
	}
	if err := e.ctx.Err(); err != nil {
		return Response{}, err
	}
	return Response{Status: "pending", ConversationID: v.ConversationID}, nil
}

func (e *Engine) handle(ctx context.Context, v host.Event, autoRecall bool) (Response, error) {
	if err := ctx.Err(); err != nil {
		return Response{}, err
	}
	root, err := e.validateEvent(v)
	if err != nil {
		if errors.Is(err, errWorkspaceChanged) {
			e.mu.Lock()
			s := e.sessions[v.ConversationID]
			e.mu.Unlock()
			if s != nil && s.enter(ctx) == nil {
				e.mu.Lock()
				stopJob(s)
				s.carryUntil = time.Time{}
				s.prepared = nil
				s.suspended = true
				e.mu.Unlock()
				s.leave()
			}
		}
		return Response{}, err
	}
	if v.EventID == "" {
		v.EventID = RandomID()
	}
	e.mu.Lock()
	if e.ctx.Err() != nil {
		e.mu.Unlock()
		return Response{}, e.ctx.Err()
	}
	s := e.sessions[v.ConversationID]
	if s == nil {
		s = &conversation{
			binding:   recall.Binding{Host: e.Host, ConversationID: v.ConversationID, Cwd: v.WorkspacePaths[0]},
			eventGate: make(chan struct{}, 1),
		}
		e.sessions[v.ConversationID] = s
	}
	e.mu.Unlock()
	if err := s.enter(ctx); err != nil {
		return Response{}, err
	}
	current, out, err := e.prepare(ctx, s, v, root, autoRecall)
	s.leave()
	if err != nil || current == nil {
		return out, err
	}
	select {
	case <-ctx.Done():
		return Response{}, ctx.Err()
	case <-current.done:
	}
	if err := s.enter(ctx); err != nil {
		return Response{}, err
	}
	defer s.leave()
	e.mu.Lock()
	if s.job != current || s.suspended {
		e.mu.Unlock()
		return Response{Status: "stale"}, nil
	}
	if current.err != nil {
		s.job = nil
		e.mu.Unlock()
		return Response{Status: "agent_failed"}, nil
	}
	e.mu.Unlock()
	out, err = e.Core.Complete(ctx, current.binding, current.decision)
	// A completion cut off by the deadline keeps its finished job, so the next hook
	// for the same observation revalidates the result instead of dropping it.
	if err != nil && ctx.Err() != nil {
		return Response{}, err
	}
	e.mu.Lock()
	if s.job == current {
		s.job = nil
	}
	e.mu.Unlock()
	return out, err
}

// prepare is serialized by the conversation gate. The engine mutex protects
// shared state, but is released before factory or recall I/O.
func (e *Engine) prepare(ctx context.Context, s *conversation, v host.Event, root string, autoRecall bool) (*job, Response, error) {
	e.mu.Lock()
	e.latest = v.ConversationID
	isPrompt := v.Name == "UserPromptSubmit" || v.Name == "prompt.submit"
	if e.Host == "agy" && v.Name == "PreInvocation" && v.Query != "" && (v.Query != s.query || s.suspended) {
		isPrompt = true
	}
	if v.EventID == s.lastEvent || s.currentPrompt(v.EventID) {
		isPrompt = false
	}
	// Event IDs are unique, so a remembered earlier prompt ID is a late copy from
	// a past turn even when agy repeats the current text.
	if s.earlierPrompt(v.EventID) {
		e.mu.Unlock()
		return nil, Response{Status: "stale_turn"}, nil
	}
	if !isPrompt && v.TurnID != "" && s.binding.TurnID != "" && e.Host != "agy" && v.TurnID != s.binding.TurnID {
		e.mu.Unlock()
		return nil, Response{Status: "stale_turn"}, nil
	}
	if v.Name == "Stop" && !v.EpochReset {
		if slices.Contains(s.stops, v.EventID) || (e.Host == "agy" && !s.acceptAgyInvocation(v)) {
			e.mu.Unlock()
			return nil, Response{Status: "observed"}, nil
		}
		s.stops = rememberEvent(s.stops, v.EventID)
	}
	if v.Name == "Stop" && !v.Cancel && !v.EpochReset {
		if !s.suspended {
			s.carryUntil = time.Now().Add(time.Minute)
		}
		s.suspended = true
		e.mu.Unlock()
		return nil, Response{Status: "stopped"}, nil
	}
	if v.Cancel || v.EpochReset {
		binding := s.binding
		var startingEvent string
		if s.job != nil && s.job.binding.EventID != binding.EventID {
			startingEvent = s.job.binding.EventID
		}
		if binding.RequestID == "" {
			// A background Begin may still be waiting to register this turn.
			binding.TurnID = ""
		}
		binding.EventID = v.EventID
		if v.Cancel && !v.EpochReset {
			// Interrupt locally even when Begin holds a filesystem lock.
			stopJob(s)
			s.suspended = true
			s.carryUntil = time.Time{}
			s.prepared = nil
		}
		e.mu.Unlock()
		result, err := e.Core.CancelObservation(ctx, binding, v.EpochReset, startingEvent)
		if err != nil || result.Status == "duplicate_reset" || result.Status == "stale" {
			return nil, result, err
		}
		e.mu.Lock()
		stopJob(s)
		s.carryUntil = time.Time{}
		s.prepared = nil
		s.signature = ""
		s.pending = ""
		s.suspended = v.Cancel && !v.EpochReset
		if v.EpochReset {
			s.binding.RequestID = ""
			s.pending = "The main session was compacted. Recheck the latest observation before selecting any memory.\n"
		}
		e.mu.Unlock()
		if v.EpochReset && autoRecall && canInject(e.Host, v.Name) {
			out, err := e.Core.Bootstrap(ctx, binding, "", nil, nil)
			if err != nil || out.Context != "" {
				return nil, out, err
			}
		}
		return nil, result, nil
	}
	var prior *recall.Pending
	if isPrompt {
		if s.suspended && s.job != nil && s.root == root && time.Now().Before(s.carryUntil) {
			select {
			case <-s.job.done:
				if s.job.err == nil && s.job.decision.Decision == "inject" {
					prior = &recall.Pending{RequestID: s.job.binding.RequestID, Decision: s.job.decision}
				}
			default:
			}
		}
		s.carryUntil = time.Time{}
		stopJob(s)
		s.rememberPrompt(v.EventID)
		s.query = v.Query
		s.root = root
		s.binding.Cwd = v.WorkspacePaths[0]
		s.binding.TurnID = v.TurnID
		s.binding.RequestID = ""
		s.signature = ""
		s.suspended = false
	}
	if s.suspended && v.Name != "SessionStart" {
		e.mu.Unlock()
		return nil, Response{Status: "cancelled"}, nil
	}
	if s.query == "" && v.Query != "" {
		s.query = v.Query
	}
	if v.EventID != s.lastEvent {
		s.lastEvent = v.EventID
		text := ""
		if isPrompt {
			text = "USER: " + v.Query + "\n"
		}
		if v.Context != "" {
			text += v.Name + ": " + v.Context + "\n"
		}
		if text != "" {
			s.history = clipTail(s.history+text, 24*1024)
			s.pending = clipTail(s.pending+text, 24*1024)
		}
	}
	firstInvocation := e.Host == "agy" && v.Name == "PreInvocation" && !s.invoked
	if e.Host == "agy" && v.Name == "PreInvocation" {
		s.acceptAgyInvocation(v)
		s.invoked = true
	}
	if autoRecall && e.Host == "agy" && v.Name == "SessionStart" {
		binding := s.binding
		e.mu.Unlock()
		out, err := e.Core.Prepare(ctx, binding)
		if err != nil {
			return nil, Response{}, err
		}
		e.mu.Lock()
		s.prepared = out.References
		e.mu.Unlock()
		return nil, Response{Status: "observed"}, nil
	}
	if !canInject(e.Host, v.Name) || !autoRecall {
		e.mu.Unlock()
		return nil, Response{Status: "observed"}, nil
	}
	binding := s.binding
	binding.EventID = v.EventID
	query := s.query
	first := isPrompt || firstInvocation || v.Name == "SessionStart"
	var bootstrap Response
	if first {
		prepared := s.prepared
		s.prepared = nil
		e.mu.Unlock()
		var err error
		bootstrap, err = e.Core.Bootstrap(ctx, binding, query, prior, prepared)
		if v.Name == "SessionStart" {
			return nil, bootstrap, err
		}
		if err != nil {
			bootstrap = Response{}
		}
		e.mu.Lock()
	}
	if e.Factory == nil || query == "" {
		e.mu.Unlock()
		if bootstrap.Context == "" {
			bootstrap.Status = "no_query"
			if e.Factory == nil {
				bootstrap.Status = "agent_unavailable"
			}
		}
		return nil, bootstrap, nil
	}
	current := s.job
	if current == nil {
		sha := sha256.Sum256([]byte(query + "\x00" + s.history))
		signature := hex.EncodeToString(sha[:])
		if signature == s.signature {
			e.mu.Unlock()
			return nil, Response{Status: "already_considered"}, nil
		}
		observation, session := s.pending, s.session
		if session == nil {
			observation = "This is a new Sniffer conversation. Bounded main-session history follows.\n" + s.history
		}
		if e.ctx.Err() != nil {
			e.mu.Unlock()
			return nil, Response{}, e.ctx.Err()
		}
		jobCtx, cancel := context.WithTimeout(e.ctx, time.Duration(e.Limits.TimeoutSeconds)*time.Second)
		current = &job{done: make(chan struct{}), cancel: cancel, binding: binding}
		s.job = current
		s.signature = signature
		s.pending = ""
		e.wg.Add(1)
		go e.run(jobCtx, s, current, session, query, observation)
	}
	noWait := first || v.Name == "UserPromptSubmit" || s.currentPrompt(v.EventID)
	e.mu.Unlock()
	if noWait {
		if bootstrap.Context == "" {
			bootstrap.Status = "pending"
		}
		return nil, bootstrap, nil
	}
	return current, Response{}, nil
}

// The producer owns its deadline, including the snapshot and transport setup.
// Only this job may publish a transport back into the current conversation.
func (e *Engine) run(ctx context.Context, s *conversation, j *job, session native.Session, query, observation string) {
	defer e.wg.Done()
	defer j.cancel()
	defer func() {
		e.mu.Lock()
		if j.err == nil {
			j.err = ctx.Err()
		}
		discard := session != nil && (j.err != nil || s.job != j)
		if !discard {
			close(j.done)
			e.mu.Unlock()
			return
		}
		if s.session == session {
			s.session = nil
		}
		e.mu.Unlock()
		_ = session.Close()
		close(j.done)
	}()
	begin, err := e.Core.Begin(ctx, recall.BeginInput{Binding: j.binding, Query: query, Context: observation})
	if err != nil {
		j.err = err
		return
	}
	j.binding.RequestID = begin.RequestID
	var request native.Request
	if err := json.Unmarshal([]byte(begin.Prompt), &request); err != nil {
		j.err = err
		return
	}
	if err := ctx.Err(); err != nil {
		j.err = err
		return
	}
	if session == nil {
		session, err = e.Factory(j.binding.ConversationID)
		if err != nil {
			j.err = err
			return
		}
	}
	e.mu.Lock()
	if s.job != j || ctx.Err() != nil {
		e.mu.Unlock()
		j.err = context.Canceled
		return
	}
	s.session = session
	s.binding = j.binding
	e.mu.Unlock()
	j.decision, j.err = session.Run(ctx, request, func(ctx context.Context, name string, args json.RawMessage) (any, error) {
		return e.Core.Tool(ctx, j.binding, name, args)
	})
}

func (e *Engine) Acknowledge(a Ack) error {
	return e.acknowledge(context.Background(), a)
}

func (e *Engine) acknowledge(ctx context.Context, a Ack) error {
	e.mu.Lock()
	s := e.sessions[a.ConversationID]
	var b recall.Binding
	if s != nil {
		b = s.binding
	}
	e.mu.Unlock()
	if s == nil {
		return errors.New("unknown conversation")
	}
	return e.Core.AckContext(ctx, b, a.DeliveryID, a.Epoch, a.Outcome)
}
func (e *Engine) Recall(ctx context.Context, r RecallRequest) (Response, error) {
	e.mu.Lock()
	if r.ConversationID == "" {
		r.ConversationID = e.latest
	}
	s := e.sessions[r.ConversationID]
	var b recall.Binding
	if s != nil {
		b = s.binding
	}
	e.mu.Unlock()
	if s == nil {
		return Response{}, errors.New("no active observed conversation")
	}
	b.EventID = r.EventID
	return e.Core.Manual(ctx, b, r.IDs, r.Force)
}
func Format(memories []model.Memory) string { return recall.Format(memories) }
