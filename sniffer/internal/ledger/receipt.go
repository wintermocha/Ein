package ledger

// Store only the ID and digests. The content hash identifies full text, while
// the reference hash also distinguishes versions with unchanged text.
type receipt struct {
	ID            string `json:"id"`
	Hash          string `json:"content_hash"`
	ReferenceHash string `json:"reference_hash,omitempty"`
}

type receiptSet map[receipt]bool

func (known receiptSet) contains(m receipt) bool {
	return known[m] || known[receipt{ID: m.ID, Hash: m.Hash}]
}

func seen(s state, epoch int, fullOnly bool) receiptSet {
	out := receiptSet{}
	for _, r := range s.Deliveries {
		if r.Epoch != epoch || (fullOnly && r.SummaryOnly) {
			continue
		}
		// Claimed and uncertain both suppress retries, just as emitted does.
		for _, m := range r.Memories {
			// A legacy summary cannot prove which reference was delivered.
			if r.SummaryOnly && m.ReferenceHash == "" {
				continue
			}
			// Explicit recalls and legacy full receipts match by content alone.
			if fullOnly {
				m.ReferenceHash = ""
			}
			out[m] = true
		}
	}
	return out
}
