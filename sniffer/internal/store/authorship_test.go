package store

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/search"
)

func authorshipStore(t *testing.T) *Store {
	t.Helper()
	s := newStore(t)
	addScope(t, s, "group:payments", "global")
	addScope(t, s, "project:alpha", "group:payments")
	return s
}

func TestAuthorshipFrontmatterIsStrict(t *testing.T) {
	m := fixtureMemory("m-agreement", "global")
	m.By, m.N, m.Status, m.ReadOnly = model.ByAgent, 2, model.StatusNeedsHuman, "true"
	b, err := Render(m)
	if err != nil {
		t.Fatal(err)
	}
	got, err := Parse(b)
	if err != nil || got.By != m.By || got.N != 2 || got.Status != m.Status || got.ReadOnly != "true" {
		t.Fatalf("round trip = %+v, %v", got, err)
	}
	header := "---\nschema_version: 1\nid: m-x\nscope_id: global\ndescription: d\n"
	for _, field := range []string{"by: robot", `n: "3"`, "n: -1", "read_only: true", "status: done"} {
		if _, err := Parse([]byte(header + field + "\n---\nbody\n")); err == nil {
			t.Errorf("%s was accepted", field)
		}
	}
}

func TestAgentCannotChangeHumanOwnedMemory(t *testing.T) {
	for name, owned := range map[string]func(*model.Memory){
		"by human":         func(m *model.Memory) { m.By = model.ByHuman },
		"legacy agreement": func(m *model.Memory) { m.Key = model.AgreementKeyPrefix + "review" },
		"legacy read_only": func(m *model.Memory) { m.ReadOnly = "true" },
	} {
		t.Run(name, func(t *testing.T) {
			s := authorshipStore(t)
			m := fixtureMemory("m-rule", "project:alpha")
			owned(&m)
			r := save(t, s.As(Writer{Human: true}), m, "new", "human-rule")
			head := snapshot(t, s).Commit
			changed := m
			changed.Body = "에이전트가 바꾼 규칙"
			changed.By = ""
			ctx := context.Background()
			partial := &Partial{New: model.Memory{SchemaVersion: 1, ID: "m-shared", ScopeID: "group:payments", Description: "공유", Body: "공유 본문"}, RemainingBody: "남은 본문"}
			attempts := map[string]error{}
			_, attempts["save"] = s.Save(ctx, changed, r.Revision, "agent-edit")
			toggled := m
			toggled.AlwaysOn = true
			_, attempts["always-on"] = s.Save(ctx, toggled, r.Revision, "agent-toggle")
			_, attempts["move"] = s.Promote(ctx, m.ID, "group:payments", r.Revision, "agent-move", nil, false)
			_, attempts["split"] = s.Promote(ctx, m.ID, "group:payments", r.Revision, "agent-split", partial, false)
			_, attempts["preview"] = s.Promote(ctx, m.ID, "group:payments", r.Revision, "agent-preview", nil, true)
			for op, err := range attempts {
				if !errors.Is(err, errHumanOwned) {
					t.Errorf("agent %s error = %v", op, err)
				}
			}
			if got := snapshot(t, s).Commit; got != head {
				t.Fatalf("agent write changed HEAD %s -> %s", head, got)
			}
			save(t, s.As(Writer{Human: true}), changed, r.Revision, "human-edit")
		})
	}
}

func TestAgentCannotForgeAuthorshipMetadata(t *testing.T) {
	s := authorshipStore(t)
	for name, forge := range map[string]func(*model.Memory){
		"by human":  func(m *model.Memory) { m.By = model.ByHuman },
		"status":    func(m *model.Memory) { m.Status = model.StatusNeedsHuman },
		"read_only": func(m *model.Memory) { m.ReadOnly = "true" },
		"count":     func(m *model.Memory) { m.N = 3 },
	} {
		m := fixtureMemory("m-forged", "project:alpha")
		forge(&m)
		if _, err := s.Save(context.Background(), m, "new", "forge-"+strings.ReplaceAll(name, " ", "-")); err == nil {
			t.Errorf("agent created a memory with forged %s", name)
		}
	}
	m := fixtureMemory("m-agent", "project:alpha")
	m.Key = model.AgreementKeyPrefix + "agent"
	save(t, s, m, "new", "agent-agreement")
	got, _ := findMemory(snapshot(t, s), m.ID)
	if got.By != model.ByAgent || got.HumanOwned() {
		t.Fatalf("agent agreement was not stamped as agent: %+v", got)
	}
}

func TestCorrectionCountCannotResetAndPromotesOnceAtThreshold(t *testing.T) {
	s := authorshipStore(t)
	agent := s.As(Writer{Threshold: 3})
	m := fixtureMemory("m-count", "project:alpha")
	r := save(t, agent, m, "new", "count-new")
	revise := func(body string, n int, req string) (Result, error) {
		t.Helper()
		next := m
		next.Body, next.N = body, n
		return agent.Save(context.Background(), next, r.Revision, req)
	}
	expect := func(n int, status string) model.Memory {
		t.Helper()
		got, _ := findMemory(snapshot(t, s), m.ID)
		if got.N != n || got.Status != status || got.By != model.ByAgent {
			t.Fatalf("memory = by %q n %d status %q, want n %d status %q", got.By, got.N, got.Status, n, status)
		}
		return got
	}
	var err error
	if r, err = revise("첫 번째 교정", 0, "count-1"); err != nil || r.NeedsHuman {
		t.Fatalf("first correction = %+v, %v", r, err)
	}
	m = expect(1, "")
	if r, err = revise("두 번째 교정", 0, "count-2"); err != nil {
		t.Fatal(err)
	}
	m = expect(2, "")
	if _, err = revise("횟수 초기화 시도", 1, "count-reset"); !errors.Is(err, errCorrectionCount) {
		t.Fatalf("lowering n error = %v", err)
	}
	expiring := m
	expiring.Expires = "2000-01-01T00:00:00Z"
	if _, err = agent.Save(context.Background(), expiring, r.Revision, "count-expire"); !errors.Is(err, errCountedExpiry) {
		t.Fatalf("expiring a counted memory error = %v", err)
	}
	renamed := m
	renamed.Aliases = []string{"metadata only"}
	if r, err = agent.Save(context.Background(), renamed, r.Revision, "count-alias"); err != nil {
		t.Fatal(err)
	}
	m = expect(2, "")
	if r, err = revise("세 번째 교정", 2, "count-3"); err != nil || !r.NeedsHuman || !strings.Contains(r.Notice, m.ID) {
		t.Fatalf("threshold correction = %+v, %v", r, err)
	}
	m = expect(3, model.StatusNeedsHuman)
	if _, err = revise("네 번째 교정", 0, "count-4"); !errors.Is(err, errNeedsHuman) {
		t.Fatalf("agent write after promotion error = %v", err)
	}
	if _, err = agent.Promote(context.Background(), m.ID, "group:payments", r.Revision, "count-move", nil, false); !errors.Is(err, errNeedsHuman) {
		t.Fatalf("agent move after promotion error = %v", err)
	}
	released := m
	released.N, released.Status = 0, ""
	if r, err = s.As(Writer{Human: true, Threshold: 3}).Save(context.Background(), released, r.Revision, "count-release"); err != nil || r.NeedsHuman {
		t.Fatalf("human release = %+v, %v", r, err)
	}
	expect(0, "")
}

func TestPartialPromotionCountsTheRewrittenSourceAsACorrection(t *testing.T) {
	s := authorshipStore(t)
	agent := s.As(Writer{Threshold: 3})
	m := fixtureMemory("m-split", "project:alpha")
	m.Key = ""
	r := save(t, agent, m, "new", "split-new")
	m.Body = "교정된 본문\n공유할 문단\n둘째 공유 문단"
	r = save(t, agent, m, r.Revision, "split-correct")
	split := func(id, body, remaining, req string) (Result, error) {
		t.Helper()
		partial := &Partial{New: model.Memory{SchemaVersion: 1, ID: id, ScopeID: "group:payments", Description: "공유 " + id, Body: body}, RemainingBody: remaining}
		return agent.Promote(context.Background(), m.ID, "group:payments", r.Revision, req, partial, false)
	}
	expect := func(id string, n int, status string) model.Memory {
		t.Helper()
		got, _ := findMemory(snapshot(t, s), id)
		if got.N != n || got.Status != status || got.By != model.ByAgent {
			t.Fatalf("%s = by %q n %d status %q, want agent n %d status %q", id, got.By, got.N, got.Status, n, status)
		}
		return got
	}
	first, err := split("m-split-shared", "공유할 문단", "교정된 본문\n둘째 공유 문단", "split-1")
	if err != nil || first.NeedsHuman {
		t.Fatalf("first split = %+v, %v", first, err)
	}
	expect("m-split-shared", 1, "")
	r.Revision = expect(m.ID, 2, "").Revision
	second, err := split("m-split-shared-2", "둘째 공유 문단", "다시 쓴 본문", "split-2")
	if err != nil || !second.NeedsHuman || !strings.Contains(second.Notice, m.ID) {
		t.Fatalf("threshold split = %+v, %v", second, err)
	}
	r.Revision = expect(m.ID, 3, model.StatusNeedsHuman).Revision
	if _, err = split("m-split-shared-3", "다시 쓴", "본문", "split-3"); !errors.Is(err, errNeedsHuman) {
		t.Fatalf("split after promotion error = %v", err)
	}
}

func TestAgentWritesCannotShadowProtectedOrCountedParentMemory(t *testing.T) {
	s := authorshipStore(t)
	addScope(t, s, "project:beta", "group:payments")
	human, agent := s.As(Writer{Human: true}), s.As(Writer{Threshold: 5})
	memory := func(id, scope, key string) model.Memory {
		m := fixtureMemory(id, scope)
		m.Key = key
		return m
	}
	rule := memory("m-rule", "global", "payments.rule")
	rule.By = model.ByHuman
	save(t, human, rule, "new", "rule-new")
	stale := memory("m-stale", "global", "payments.stale")
	stale.By, stale.Expires = model.ByHuman, "2000-01-01T00:00:00Z"
	save(t, human, stale, "new", "stale-new")
	counted := memory("m-counted", "global", "payments.counted")
	r := save(t, agent, counted, "new", "counted-new")
	// Created while the global memory had no corrections, so it may exist.
	early := memory("m-early", "project:beta", "payments.counted")
	earlyRev := save(t, agent, early, "new", "early-new").Revision
	counted.Body = "교정된 본문"
	save(t, agent, counted, r.Revision, "counted-correct")
	local := memory("m-local", "project:alpha", "payments.local")
	localRev := save(t, agent, local, "new", "local-new").Revision

	head := snapshot(t, s).Commit
	refused := func(name string, err error) {
		t.Helper()
		if !errors.Is(err, errShadowsParent) {
			t.Fatalf("%s error = %v", name, err)
		}
		if got := snapshot(t, s).Commit; got != head {
			t.Fatalf("%s moved HEAD %s -> %s", name, head, got)
		}
	}
	for _, key := range []string{"payments.rule", "payments.counted"} {
		_, err := agent.Save(context.Background(), memory("m-shadow", "project:alpha", key), "new", "shadow-"+key)
		refused("new project memory with "+key, err)
	}
	rekeyed := local
	rekeyed.Key = "payments.rule"
	_, err := agent.Save(context.Background(), rekeyed, localRev, "rekey")
	refused("rekeying a project memory", err)
	_, err = agent.Promote(context.Background(), early.ID, "group:payments", earlyRev, "move-early", nil, false)
	refused("full promotion under a counted memory", err)
	split := &Partial{New: memory("m-split", "group:payments", "payments.rule"), RemainingBody: "로컬 지연은 150 ms다."}
	split.New.Body = "같은 결제 요청은 같은 멱등 키로 재시도한다."
	_, err = agent.Promote(context.Background(), local.ID, "group:payments", localRev, "split", split, false)
	refused("partial promotion with a protected key", err)
	save(t, agent, memory("m-after-expiry", "project:alpha", "payments.stale"), "new", "after-expiry")

	// The project memory predates the correction; recall now returns the corrected global one.
	hits, err := search.Find(snapshot(t, s), "project:beta", "결제 재시도", 20)
	if err != nil {
		t.Fatal(err)
	}
	for _, h := range hits {
		if h.Memory.Key == "payments.counted" && h.Memory.ID != "m-counted" {
			t.Fatalf("recall picked %s over the corrected parent memory", h.Memory.ID)
		}
	}
	if !slices.ContainsFunc(hits, func(h search.Hit) bool { return h.Memory.ID == "m-counted" }) {
		t.Fatalf("corrected parent memory missing from recall: %+v", hits)
	}
}
