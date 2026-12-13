// Package search performs local, scope-bounded lexical retrieval. It does not
// write memory files, caches, or delivery receipts and never calls a model.
package search

import (
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"ein.local/sniffer/internal/model"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

type Hit struct {
	Memory        model.Memory `json:"memory"`
	Score         float64      `json:"score"`
	Expanded      []string     `json:"expanded,omitempty"`
	ScopeDistance int          `json:"scope_distance"`
}

func normalize(s string) string {
	s = cases.Fold().String(norm.NFC.String(s))
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsNumber(r)
	}), " ")
}

func distances(s model.Snapshot, projectID string) (map[string]int, error) {
	chain, err := s.AccessChain(projectID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]int, len(chain))
	for i, id := range chain {
		out[id] = i
	}
	return out, nil
}

// List lists committed, authorized memories. A scope filter can narrow the
// current project's ancestor set, but cannot grant access to a sibling scope.
func List(s model.Snapshot, projectID, scopeFilter string) ([]model.Memory, error) {
	dist, err := distances(s, projectID)
	if err != nil {
		return nil, err
	}
	if scopeFilter != "" {
		if _, ok := dist[scopeFilter]; !ok {
			return nil, errors.New("scope is outside the bound project's ancestry")
		}
	}
	out := []model.Memory{}
	for _, m := range s.Memories {
		if _, ok := dist[m.ScopeID]; ok && (scopeFilter == "" || m.ScopeID == scopeFilter) {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if dist[out[i].ScopeID] != dist[out[j].ScopeID] {
			return dist[out[i].ScopeID] < dist[out[j].ScopeID]
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func Read(s model.Snapshot, projectID, id string) (model.Memory, error) {
	memories, err := List(s, projectID, "")
	if err != nil {
		return model.Memory{}, err
	}
	for _, m := range memories {
		if m.ID == id {
			return m, nil
		}
	}
	// Do not disclose whether the ID exists in a private sibling project.
	return model.Memory{}, errors.New("memory not found in the bound project's ancestry")
}

var ErrExpired = errors.New("기억이 만료되었습니다")

// ReadReference applies the same checks at automatic delivery and later lookup.
// Even an unchanged blob can be superseded by a new or newly protected rule.
func ReadReference(s model.Snapshot, projectID, id, revision string, now time.Time) (model.Memory, error) {
	m, err := Read(s, projectID, id)
	if err != nil || m.Revision != revision {
		return model.Memory{}, errors.New("현재 범위에서 해당 버전의 기억을 확인할 수 없습니다")
	}
	if m.ExpiredAt(now) {
		return model.Memory{}, ErrExpired
	}
	if m.Key != "" {
		dist, err := distances(s, projectID)
		if err != nil {
			return model.Memory{}, err
		}
		for _, other := range s.Memories {
			if n, allowed := dist[other.ScopeID]; allowed && other.ID != m.ID && other.Key == m.Key &&
				!other.ExpiredAt(now) && model.Overrides(other, n, m, dist[m.ScopeID]) {
				return model.Memory{}, errors.New("더 우선하는 기억이 있습니다. 현재 프로젝트에서 다시 검색하세요")
			}
		}
	}
	return m, nil
}

func phraseIn(haystack, needle string) bool {
	if needle == "" {
		return false
	}
	// Korean suffixes often attach without spaces. Hangul phrases may therefore
	// match inside a token; Latin terms must respect normalized word boundaries.
	for _, r := range needle {
		if r >= 0xAC00 && r <= 0xD7A3 {
			return strings.Contains(haystack, needle)
		}
	}
	return strings.Contains(" "+haystack+" ", " "+needle+" ")
}

func expansions(query string, glossary [][]string) []string {
	seen := map[string]bool{query: true}
	out := []string{}
	for _, group := range glossary {
		matched := false
		for _, term := range group {
			if phraseIn(query, normalize(term)) {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		for _, term := range group {
			t := normalize(term)
			if t != "" && !seen[t] {
				seen[t] = true
				out = append(out, t)
			}
		}
	}
	sort.Strings(out)
	if len(out) > 32 {
		out = out[:32]
	}
	return out
}

func textScore(m model.Memory, query string) float64 {
	desc, body := normalize(m.Description), normalize(m.Body)
	aliases, tags := normalize(strings.Join(m.Aliases, " ")), normalize(strings.Join(m.Tags, " "))
	score := 0.0
	if phraseIn(desc, query) {
		score += 12
	}
	if phraseIn(aliases, query) {
		score += 10
	}
	if phraseIn(tags, query) {
		score += 4
	}
	if phraseIn(body, query) {
		score += 3
	}
	seen := map[string]bool{}
	for _, term := range strings.Fields(query) {
		if seen[term] || utf8.RuneCountInString(term) < 2 {
			continue
		}
		seen[term] = true
		if phraseIn(desc, term) {
			score += 4
		}
		if phraseIn(aliases, term) {
			score += 3
		}
		if phraseIn(tags, term) {
			score += 2
		}
		if phraseIn(body, term) {
			score += 1
		}
	}
	if score == 0 {
		score = hangulScore(query, desc+" "+aliases+" "+body)
	}
	return score
}

func hangulScore(query, text string) float64 {
	// A conservative spelling/spacing fallback: at least two distinct matching
	// bigrams and 60 percent coverage. Two-syllable chance matches alone cannot
	// cause a result when no lexical term matched.
	grams := map[string]bool{}
	triples := map[string]bool{}
	for _, token := range strings.Fields(query) {
		r := []rune(token)
		for i := 0; i+1 < len(r); i++ {
			if r[i] >= 0xAC00 && r[i] <= 0xD7A3 && r[i+1] >= 0xAC00 && r[i+1] <= 0xD7A3 {
				grams[string(r[i:i+2])] = true
				if i+2 < len(r) && r[i+2] >= 0xAC00 && r[i+2] <= 0xD7A3 {
					triples[string(r[i:i+3])] = true
				}
			}
		}
	}
	if len(grams) < 2 {
		return 0
	}
	hits := 0
	for g := range grams {
		if strings.Contains(text, g) {
			hits++
		}
	}
	coverage := float64(hits) / float64(len(grams))
	if hits < 2 || coverage < 0.6 {
		return 0
	}
	tripleHits := 0
	for g := range triples {
		if strings.Contains(text, g) {
			tripleHits++
		}
	}
	if len(triples) > 0 {
		coverage = 0.7*coverage + 0.3*float64(tripleHits)/float64(len(triples))
	}
	return coverage // Always lower than a whole-word match.
}

// Find ranks authorized memories without semantic embeddings. A keyed override
// is selected before output: a matching inherited rule can identify the topic,
// but its closest project/group override is what the caller receives, unless
// the inherited one is protected and the override is not (model.Overrides).
func Find(s model.Snapshot, projectID, query string, limit int) ([]Hit, error) {
	if !utf8.ValidString(query) || len(query) > 8192 {
		return nil, errors.New("query must be UTF-8 and no larger than 8192 bytes")
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		return nil, errors.New("search limit exceeds 100")
	}
	q := normalize(query)
	hits, err := rank(s, projectID, q, false)
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, err
}

func AlwaysOn(s model.Snapshot, projectID string) ([]model.Memory, error) {
	hits, err := rank(s, projectID, "", true)
	if err != nil {
		return nil, err
	}
	var out []model.Memory
	for _, hit := range hits {
		if hit.Memory.AlwaysOn {
			out = append(out, hit.Memory)
		}
	}
	return out, nil
}

func rank(s model.Snapshot, projectID, q string, alwaysOn bool) ([]Hit, error) {
	dist, err := distances(s, projectID)
	if err != nil {
		return nil, err
	}
	if alwaysOn && !slices.ContainsFunc(s.Memories, func(m model.Memory) bool { return m.AlwaysOn }) {
		return nil, nil
	}
	memories, err := List(s, projectID, "")
	if err != nil {
		return nil, err
	}
	if q == "" && !alwaysOn {
		return []Hit{}, nil
	}
	var expanded []string
	if !alwaysOn {
		expanded = expansions(q, s.Glossary)
	}
	type group struct {
		chosen   model.Memory
		score    float64
		distance int
		ids      map[string]bool
		tied     []string
	}
	groups := map[string]*group{}
	for _, m := range memories {
		if alwaysOn && m.Key == "" && !m.AlwaysOn {
			continue
		}
		key := "id:" + m.ID
		if m.Key != "" {
			key = "key:" + m.Key
		}
		score := 0.0
		if alwaysOn {
			if m.AlwaysOn {
				score = 1
			}
		} else {
			score = textScore(m, q)
			for _, term := range expanded {
				score += 0.35 * textScore(m, term)
			}
		}
		g := groups[key]
		if g == nil {
			groups[key] = &group{m, score, dist[m.ScopeID], map[string]bool{m.ID: true}, nil}
			continue
		}
		if g.ids[m.ID] {
			return nil, fmt.Errorf("duplicate memory ID in snapshot: %s", m.ID)
		}
		g.ids[m.ID] = true
		if score > g.score {
			g.score = score
		}
		switch d := dist[m.ScopeID]; {
		case model.Overrides(m, d, g.chosen, g.distance):
			g.chosen, g.distance, g.tied = m, d, nil
		case !model.Overrides(g.chosen, g.distance, m, d):
			g.tied = append(g.tied, m.ID)
		}
	}
	out := []Hit{}
	conflicts := []string{}
	for _, g := range groups {
		if g.score <= 0 || (alwaysOn && len(g.tied) > 0) {
			continue
		}
		// A stored conflict fails only the searches that reach its key.
		if len(g.tied) > 0 {
			members := append([]string{g.chosen.ID}, g.tied...)
			sort.Strings(members)
			conflicts = append(conflicts, fmt.Sprintf("ambiguous key %q in scope %s (memories %s); give all but one of them another key",
				g.chosen.Key, g.chosen.ScopeID, strings.Join(members, ", ")))
			continue
		}
		out = append(out, Hit{Memory: g.chosen, Score: g.score, Expanded: expanded, ScopeDistance: g.distance})
	}
	if len(conflicts) > 0 {
		sort.Strings(conflicts)
		return nil, errors.New(conflicts[0])
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		if out[i].ScopeDistance != out[j].ScopeDistance {
			return out[i].ScopeDistance < out[j].ScopeDistance
		}
		return out[i].Memory.ID < out[j].Memory.ID
	})
	return out, nil
}
