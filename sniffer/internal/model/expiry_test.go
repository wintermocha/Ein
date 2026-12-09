package model

import (
	"testing"
	"time"
)

func TestMemoryExpiryBoundary(t *testing.T) {
	boundary := time.Date(2030, 2, 1, 0, 0, 0, 0, time.UTC)
	m := Memory{Expires: "2030-02-01T09:00:00+09:00"}
	for _, test := range []struct {
		name string
		at   time.Time
		want bool
	}{
		{"before", boundary.Add(-time.Nanosecond), false},
		{"at", boundary, true},
		{"after", boundary.Add(time.Nanosecond), true},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := m.ExpiredAt(test.at); got != test.want {
				t.Fatalf("expired = %v, want %v", got, test.want)
			}
		})
	}
	if (Memory{}).ExpiredAt(boundary) {
		t.Fatal("memory without an expiry must remain active")
	}
}
