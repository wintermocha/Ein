package worker

import (
	"fmt"
	"strings"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/host"
)

// ContextUsage is what a host reports about its main session's latest model
// request: the input it was answered over, not a running total of the session.
// Percent is 0 when the host reports no window, and CostUSD nil when it keeps
// no cost estimate, so those conditions are skipped rather than guessed.
type ContextUsage struct {
	Tokens  int64
	Percent int
	CostUSD *float64
}

// HandoffNotice decides whether usage crosses a configured threshold and, if so,
// returns the suggestion shown to the person. Callers show it once per session.
// The Claude bridge uses it too, so every host shares one policy and wording.
func HandoffNotice(c config.Handoff, u ContextUsage) string {
	if !c.Enabled {
		return ""
	}
	var reached []string
	if c.ContextTokens > 0 && u.Tokens >= c.ContextTokens {
		reached = append(reached, fmt.Sprintf("컨텍스트 %d토큰", u.Tokens))
	}
	if c.ContextPercent > 0 && u.Percent >= c.ContextPercent {
		reached = append(reached, fmt.Sprintf("컨텍스트 창 %d%%", u.Percent))
	}
	if c.CostUSD > 0 && u.CostUSD != nil && *u.CostUSD >= c.CostUSD {
		reached = append(reached, fmt.Sprintf("예상 비용 $%.2f", *u.CostUSD))
	}
	if len(reached) == 0 {
		return ""
	}
	return "Ein: 현재 세션 사용량(" + strings.Join(reached, ", ") + ")이 handoff 안내 임계치를 넘었습니다. " +
		"새 세션으로 옮기려면 `ein handoff`를 실행해 브랜치·변경 파일·검증 결과 요약을 이어 가세요. 이 안내는 세션마다 한 번만 표시합니다."
}

func canNotify(h, event string) bool {
	return h == "codex" && event == "Stop"
}

func (e *Engine) observeHandoff(v host.Event) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.handoff[v.ConversationID]
	if s == nil {
		s = &handoffState{}
		e.handoff[v.ConversationID] = s
	}
	// A sample only describes the turn that reported it: compaction discards it,
	// and a turn without its own sample never reuses an earlier turn's occupancy.
	if v.EpochReset {
		s.tokens, s.turn = 0, ""
	} else if v.ContextTokens > 0 {
		s.tokens, s.turn = v.ContextTokens, v.TurnID
	}
	if s.shown || !canNotify(e.Host, v.Name) || s.turn != v.TurnID {
		return ""
	}
	notice := HandoffNotice(e.Handoff, ContextUsage{Tokens: s.tokens})
	s.shown = notice != ""
	return notice
}

type handoffState struct {
	tokens int64
	turn   string
	shown  bool
}
