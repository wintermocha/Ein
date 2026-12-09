package model

import "strings"

const (
	ByHuman = "human"
	ByAgent = "agent"
	// StatusNeedsHuman marks an agent memory whose repeated corrections reached
	// the configured threshold; only the human CLI may change it afterwards.
	StatusNeedsHuman = "needs-human"
	// AgreementKeyPrefix marks entries of the agreement ledger, as "lesson:" marks lessons.
	AgreementKeyPrefix = "agreement:"
	MaxCorrections     = 10000
)

// HumanOwned reports a memory only the human CLI may change. Legacy agreement
// entries written before `by` existed and read-only memories count as human.
func (m Memory) HumanOwned() bool {
	return m.By == ByHuman || m.ReadOnly == "true" || (m.By == "" && strings.HasPrefix(m.Key, AgreementKeyPrefix))
}
