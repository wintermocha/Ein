package model

import (
	"slices"
	"time"
)

func (m Memory) ExpiredAt(now time.Time) bool {
	if m.Expires == "" {
		return false
	}
	end, err := time.Parse(time.RFC3339, m.Expires)
	return err != nil || !now.Before(end)
}

// ActiveAt filters before ranking and scope precedence, without changing the committed view.
func (s Snapshot) ActiveAt(now time.Time) Snapshot {
	s.Memories = slices.DeleteFunc(slices.Clone(s.Memories), func(m Memory) bool { return m.ExpiredAt(now) })
	return s
}
