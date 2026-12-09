package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

type lessonCandidate struct {
	lessonPattern
	Sources []string `json:"source_hashes"`
	Count   int      `json:"count"`
}

// Each immutable file represents one original incident, even when it had multiple failed checks.
func writeLessonEvent(dir, source string, patterns []lessonPattern) (bool, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	f, err := os.CreateTemp(dir, ".event-")
	if err != nil {
		return false, err
	}
	defer os.Remove(f.Name())
	writeErr := json.NewEncoder(f).Encode(patterns)
	if writeErr == nil {
		writeErr = f.Sync()
	}
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return false, err
	}
	if err := os.Link(f.Name(), filepath.Join(dir, source+".json")); err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, nil
		}
		return false, err
	}
	d, err := os.Open(dir)
	if err != nil {
		return false, err
	}
	return true, errors.Join(d.Sync(), d.Close())
}

func lessonCandidates(dir string, threshold int) ([]lessonCandidate, error) {
	out := []lessonCandidate{}
	files, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	grouped := map[string]lessonCandidate{}
	for _, file := range files {
		source, ok := strings.CutSuffix(file.Name(), ".json")
		if !ok || len(source) != 64 || !file.Type().IsRegular() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, file.Name()))
		if err != nil {
			return nil, err
		}
		var patterns []lessonPattern
		if err := decodeStrict(b, &patterns); err != nil {
			return nil, errors.New("교훈 사건 기록을 읽을 수 없습니다")
		}
		for _, pattern := range patterns {
			item, exists := grouped[pattern.ID]
			if !exists {
				item.lessonPattern = pattern
			}
			if item.Count != 0 && item.Sources[item.Count-1] == source {
				continue
			}
			item.Sources = append(item.Sources, source)
			item.Count++
			grouped[pattern.ID] = item
		}
	}
	for _, item := range grouped {
		if item.Count >= threshold {
			out = append(out, item)
		}
	}
	slices.SortFunc(out, func(a, b lessonCandidate) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}
