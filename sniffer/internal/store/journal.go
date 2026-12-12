package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// The reservation is durable before index acquisition, but is only a live
// journal while index.lock contains its token. A single slot suffices because
// writers hold the store lock throughout acquisition and publication.
const acquiringJournal = "transactions/.acquiring"
const maxJournalBytes = 4 << 20

var journalFilename = regexp.MustCompile(`^[a-f0-9]{64}\.json$`)

type journal struct {
	StoreRoot           string       `json:"store_root"`
	RequestID           string       `json:"request_id"`
	InputHash           string       `json:"input_hash"`
	BeforeCommit        string       `json:"before_commit"`
	AfterCommit         string       `json:"after_commit,omitempty"`
	Ref                 string       `json:"ref"`
	Changes             []fileChange `json:"changes"`
	IndexHash           string       `json:"index_hash,omitempty"`
	PreviousIndexHashes []string     `json:"previous_index_hashes,omitempty"`
	Status              string       `json:"status"`
	Result              Result       `json:"result"`
}

type PendingTransaction struct {
	RequestID string `json:"request_id"`
	Status    string `json:"status"`
}

func journalName(requestID string) string { return contentDigest([]byte(requestID)) + ".json" }

func (s *Store) journalPath(requestID string) (string, error) {
	return safeChild(s.state, "transactions/"+journalName(requestID))
}

func (s *Store) writeJournal(j journal) error {
	name, err := s.journalPath(j.RequestID)
	if err != nil {
		return err
	}
	return writeJournalFile(name, j)
}

func writeJournalFile(name string, j journal) error {
	b, err := json.MarshalIndent(j, "", "  ")
	if err != nil {
		return err
	}
	if len(b)+1 > maxJournalBytes {
		return fmt.Errorf("트랜잭션 저널이 너무 큽니다")
	}
	return atomicWrite(name, append(b, '\n'), 0600)
}

func readJournalFile(name string) ([]byte, error) {
	f, err := os.Open(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxJournalBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > maxJournalBytes {
		return nil, fmt.Errorf("트랜잭션 저널이 너무 큽니다")
	}
	return b, nil
}

func (s *Store) readJournal(requestID string) (*journal, error) {
	name, err := s.journalPath(requestID)
	if err != nil {
		return nil, err
	}
	b, err := readJournalFile(name)
	if err != nil {
		return nil, err
	}
	var j journal
	if b != nil {
		if err := strictJSON(b, &j); err != nil {
			return nil, fmt.Errorf("트랜잭션 저널 형식이 올바르지 않습니다")
		}
	}
	if b == nil || j.Status == "rolled-back" {
		staged, err := safeChild(s.state, acquiringJournal)
		if err != nil {
			return nil, err
		}
		pending, err := s.readAcquiringJournal(staged)
		if err != nil {
			return nil, err
		}
		if pending != nil && pending.RequestID == requestID {
			j = *pending
		} else if b == nil {
			return nil, nil
		}
	}
	if j.RequestID != requestID {
		return nil, fmt.Errorf("저널과 요청 ID가 일치하지 않습니다")
	}
	root, err := canonicalFuturePath(s.root)
	if err != nil {
		return nil, err
	}
	if j.StoreRoot != root {
		return nil, fmt.Errorf("트랜잭션 저널이 다른 저장소에 속합니다")
	}
	for _, ch := range j.Changes {
		if !safeRelative(ch.Path) || strings.HasPrefix(ch.Path, ".git/") || ch.Path == ".git" {
			return nil, fmt.Errorf("저널의 파일 경로가 안전하지 않습니다")
		}
		if ch.Temp != "" && (!safeRelative(ch.Temp) || filepath.Dir(ch.Temp) != filepath.Dir(ch.Path) || !strings.HasPrefix(filepath.Base(ch.Temp), ".ein-tmp-")) {
			return nil, fmt.Errorf("저널의 임시 파일 경로가 안전하지 않습니다")
		}
	}
	return &j, nil
}

func (s *Store) readAcquiringJournal(name string) (*journal, error) {
	b, err := readJournalFile(name)
	if err != nil || b == nil {
		return nil, err
	}
	var j journal
	if err := strictJSON(b, &j); err != nil || !requestPattern.MatchString(j.RequestID) || j.Status != "prepared" {
		return nil, fmt.Errorf("인덱스 잠금 준비 기록 형식이 올바르지 않습니다")
	}
	lock, err := s.readIndexLock()
	if err != nil || !bytes.Equal(lock, indexToken(j.RequestID)) {
		return nil, err
	}
	return &j, nil
}

// PendingTransactions is a read-only view. During a concurrent write it may
// reflect either side of a journal update, not a store-wide snapshot.
func (s *Store) PendingTransactions() ([]PendingTransaction, error) {
	if err := s.paths(); err != nil {
		return nil, err
	}
	root, err := canonicalFuturePath(s.root)
	if err != nil {
		return nil, err
	}
	staged, err := safeChild(s.state, acquiringJournal)
	if err != nil {
		return nil, err
	}
	reservation, err := s.readAcquiringJournal(staged)
	if err != nil {
		return nil, err
	}
	pending := make(map[string]PendingTransaction)
	if reservation != nil {
		if reservation.StoreRoot != root {
			return nil, fmt.Errorf("트랜잭션 저널이 다른 저장소에 속합니다")
		}
		pending[reservation.RequestID] = PendingTransaction{RequestID: reservation.RequestID, Status: reservation.Status}
	}
	dir := filepath.Dir(staged)
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, entry := range entries {
		if !journalFilename.MatchString(entry.Name()) {
			continue
		}
		name, err := safeChild(s.state, "transactions/"+entry.Name())
		if err != nil {
			return nil, err
		}
		b, err := readJournalFile(name)
		if err != nil {
			return nil, err
		}
		if b == nil {
			continue
		}
		// Scan only metadata; recovery validates the full journal separately.
		var header struct {
			PendingTransaction
			StoreRoot string `json:"store_root"`
		}
		if err := json.Unmarshal(b, &header); err != nil || !requestPattern.MatchString(header.RequestID) || journalName(header.RequestID) != entry.Name() {
			return nil, fmt.Errorf("트랜잭션 저널 형식이 올바르지 않습니다: %s", entry.Name())
		}
		switch header.Status {
		case "complete", "rolled-back":
			continue
		case "prepared", "ready":
			if header.StoreRoot != root {
				return nil, fmt.Errorf("트랜잭션 저널이 다른 저장소에 속합니다")
			}
			pending[header.RequestID] = header.PendingTransaction
		default:
			return nil, fmt.Errorf("알 수 없는 트랜잭션 저널 상태입니다: %s", entry.Name())
		}
	}
	result := make([]PendingTransaction, 0, len(pending))
	for _, tx := range pending {
		result = append(result, tx)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].RequestID < result[j].RequestID })
	return result, nil
}

func recoveryRequired(requestIDs []string) error {
	commands := make([]string, 0, len(requestIDs))
	for _, id := range requestIDs {
		commands = append(commands, "sniffer memory recover --request-id "+id)
	}
	return fmt.Errorf("복구가 필요한 미완료 트랜잭션이 있습니다. 독립 운영자 세션에서 실행하세요: %s", strings.Join(commands, "; "))
}
