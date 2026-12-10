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

// Protected reports a memory an unprotected one must not override by key: a
// human-owned rule, one awaiting the owner, or one with counted corrections.
func (m Memory) Protected() bool {
	return m.HumanOwned() || m.Status == StatusNeedsHuman || m.N > 0
}

// Overrides reports whether a, at scope distance da, takes a shared key from b
// at distance db. A protected memory outranks an unprotected one from any
// scope, so a nearer agent memory cannot hide it; otherwise the nearer wins.
func Overrides(a Memory, da int, b Memory, db int) bool {
	if a.Protected() != b.Protected() {
		return a.Protected()
	}
	return da < db
}
