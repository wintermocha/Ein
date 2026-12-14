package recall

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"
	"unicode/utf8"

	"ein.local/sniffer/internal/host"
	"ein.local/sniffer/internal/ledger"
	"ein.local/sniffer/internal/model"
	"ein.local/sniffer/internal/native"
	"ein.local/sniffer/internal/search"
)

type Pending struct {
	RequestID string
	Epoch     *int
	Decision  native.Decision
}

func (s *Service) Prepare(ctx context.Context, b Binding) (Response, error) {
	project, _, _, err := s.resolve(b)
	if err != nil {
		return Response{}, err
	}
	snap, err := s.Snapshot(ctx)
	if err != nil {
		return Response{}, err
	}
	memories, err := search.AlwaysOn(snap.ActiveAt(time.Now()), project)
	if err != nil {
		return Response{}, err
	}
	out := Response{Status: "prepared", ProjectID: project, ConversationID: b.ConversationID}
	for _, m := range s.fit(memories, nil) {
		out.References = append(out.References, native.Reference{ID: m.ID, Revision: m.Revision})
	}
	return out, nil
}

func (s *Service) fit(memories []model.Memory, prepared []native.Reference) []model.Memory {
	if len(prepared) > 0 && len(prepared) <= s.Config.Recall.OutputCount &&
		slices.EqualFunc(memories, prepared, func(m model.Memory, r native.Reference) bool {
			return m.ID == r.ID && m.Revision == r.Revision
		}) && len(Format(memories)) <= s.Config.Recall.OutputBytes {
		return memories
	}
	var out []model.Memory
	for _, m := range memories {
		next := append(out, m)
		if len(Format(next)) <= s.Config.Recall.OutputBytes {
			out = next
			if len(out) == s.Config.Recall.OutputCount {
				break
			}
		}
	}
	return out
}

func carried(path string, epoch int, prior *Pending, snap model.Snapshot, project, query string) []model.Memory {
	if prior == nil || prior.RequestID == "" || query == "" {
		return nil
	}
	a, err := readActive(path)
	if err != nil || a.Request.RequestID != prior.RequestID || a.Project != project || a.Epoch != epoch {
		return nil
	}
	if prior.Epoch != nil {
		if *prior.Epoch != epoch {
			return nil
		}
	} else if a.Finished {
		return nil
	}
	anc, err := snap.AccessChain(project)
	if err != nil || !slices.Equal(anc, a.Ancestors) {
		return nil
	}
	raw, err := json.Marshal(prior.Decision)
	if err != nil {
		return nil
	}
	d, err := native.ParseDecision(raw)
	if err != nil || d.Decision != "inject" {
		return nil
	}
	// Only the lexical carry check has search.Find's smaller input budget.
	const lookupBytes = 8192
	if len(query) > lookupBytes {
		end := lookupBytes
		for !utf8.RuneStart(query[end]) {
			end--
		}
		query = query[:end]
	}
	hits, err := search.Find(snap, project, query, 20)
	if err != nil {
		return nil
	}
	var out []model.Memory
	for _, hit := range hits {
		m := hit.Memory
		if !m.AlwaysOn && slices.Contains(d.References, native.Reference{ID: m.ID, Revision: m.Revision}) {
			out = append(out, m)
		}
	}
	return out
}

func (s *Service) Bootstrap(ctx context.Context, b Binding, query string, prior *Pending, prepared []native.Reference) (Response, error) {
	if !host.ValidQuery(query) {
		return Response{}, errors.New("invalid prompt size or encoding")
	}
	if b.EventID == "" {
		return Response{}, errors.New("memory bootstrap requires an event ID")
	}
	project, key, base, err := s.resolve(b)
	if err != nil {
		return Response{}, err
	}
	path, unlock, err := s.lock(ctx, key)
	if err != nil {
		return Response{}, err
	}
	defer unlock()
	base.Epoch, err = s.Ledger.Epoch(base)
	if err != nil {
		return Response{}, err
	}
	out := Response{Status: "none_selected", ProjectID: project, ConversationID: b.ConversationID, Epoch: base.Epoch}
	snap, err := s.Snapshot(ctx)
	if err != nil {
		return Response{}, err
	}
	snap = snap.ActiveAt(time.Now())
	memories, err := search.AlwaysOn(snap, project)
	if err != nil {
		return Response{}, err
	}
	memories = append(memories, carried(path, base.Epoch, prior, snap, project, query)...)
	var batch []model.Memory
	for chunk := range slices.Chunk(memories, ledger.MaxCandidates) {
		if err := ctx.Err(); err != nil {
			return Response{}, err
		}
		unseen, err := s.Ledger.FilterUnseen(base, chunk)
		if err != nil {
			return Response{}, err
		}
		batch = s.fit(append(batch, unseen...), prepared)
		if len(batch) == s.Config.Recall.OutputCount {
			break
		}
	}
	if len(batch) == 0 {
		return out, nil
	}
	delivery, err := s.Ledger.ClaimAutomatic(ctx, base, ledger.ClaimRequest{
		Owner: "session-" + key, EventID: "bootstrap-" + b.EventID, Memories: batch,
	})
	if err != nil {
		return Response{}, err
	}
	if len(delivery.Memories) != 0 {
		out.Status, out.DeliveryID, out.Context = "claimed", delivery.ID, Format(delivery.Memories)
	}
	return out, nil
}
