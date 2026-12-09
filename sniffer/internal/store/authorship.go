package store

import (
	"errors"
	"fmt"

	"ein.local/sniffer/internal/model"
)

// Writer identifies who requests a write. Only the human-only CLI sets Human;
// every other caller, including agent tools, writes as an agent.
type Writer struct {
	Human bool
	// Threshold is the correction count that marks an agent memory needs-human; 0 disables it.
	Threshold int
}

var (
	errHumanOwned      = errors.New("사람이 작성한 기억(by: human)은 에이전트 도구로 수정·삭제·이동할 수 없습니다. 사람 전용 CLI(sniffer memory human)를 사용하세요")
	errNeedsHuman      = errors.New("사용자 확인(needs-human)을 기다리는 기억은 에이전트 도구로 수정·이동할 수 없습니다. 사람 전용 CLI(sniffer memory human)로 확정하거나 해제하세요")
	errAgentMetadata   = errors.New("에이전트는 by: human, status, read_only를 지정할 수 없습니다")
	errCorrectionCount = errors.New("누적 교정 횟수(n)는 Sniffer가 관리하며 에이전트가 바꾸거나 초기화할 수 없습니다")
	errCountedExpiry   = errors.New("누적 교정 횟수가 있는 기억의 만료 시각은 에이전트가 바꿀 수 없습니다")
)

// As returns a store that applies the given writer's authorship rules.
func (s *Store) As(w Writer) *Store {
	c := *s
	c.writer = w
	return &c
}

func (w Writer) guardExisting(old model.Memory) error {
	if w.Human {
		return nil
	}
	if old.HumanOwned() {
		return errHumanOwned
	}
	if old.Status == model.StatusNeedsHuman {
		return errNeedsHuman
	}
	return nil
}

// save fixes the store-owned authorship fields of an agent write. A content
// change to an existing memory counts as one correction; reaching the threshold
// marks it needs-human exactly once, because later agent writes are refused.
func (w Writer) save(old model.Memory, exists bool, mem model.Memory) (model.Memory, bool, error) {
	if w.Human {
		return mem, false, nil
	}
	if exists {
		if err := w.guardExisting(old); err != nil {
			return mem, false, err
		}
	}
	if mem.By == model.ByHuman || mem.Status != "" || mem.ReadOnly != "" {
		return mem, false, errAgentMetadata
	}
	mem.By = model.ByAgent
	if !exists {
		if mem.N != 0 {
			return mem, false, errCorrectionCount
		}
		return mem, false, nil
	}
	if mem.N != 0 && mem.N != old.N {
		return mem, false, errCorrectionCount
	}
	if old.N > 0 && mem.Expires != old.Expires {
		return mem, false, errCountedExpiry
	}
	mem.N = old.N
	if model.HashMemory(mem) != model.HashMemory(old) {
		mem.N++
	}
	mem, needsHuman := w.promoted(mem)
	return mem, needsHuman, nil
}

// promoted marks an agent memory needs-human once its count reaches the threshold.
func (w Writer) promoted(mem model.Memory) (model.Memory, bool) {
	if w.Threshold > 0 && mem.N >= w.Threshold {
		mem.Status = model.StatusNeedsHuman
		return mem, true
	}
	return mem, false
}

// remaining counts the rewritten source of a partial promotion as one
// correction, so splitting a memory cannot change it outside the count.
func (w Writer) remaining(old model.Memory) (model.Memory, bool) {
	if w.Human {
		return old, false
	}
	old.N++
	return w.promoted(old)
}

// shared gives the new shared memory the source's count, so a split cannot reset it.
func (w Writer) shared(old, mem model.Memory) (model.Memory, error) {
	if w.Human {
		return mem, nil
	}
	if mem.By == model.ByHuman || mem.Status != "" || mem.ReadOnly != "" {
		return mem, errAgentMetadata
	}
	if mem.N != 0 && mem.N != old.N {
		return mem, errCorrectionCount
	}
	mem.By, mem.N = model.ByAgent, old.N
	return mem, nil
}

func needsHumanNotice(m model.Memory) string {
	return fmt.Sprintf("기억 %s의 누적 교정 횟수가 %d회에 도달해 사용자 확인(needs-human)으로 표시했습니다. 이후 에이전트는 이 기억을 바꿀 수 없으며, sniffer memory human save 또는 release로 확정하거나 해제하세요.", m.ID, m.N)
}
