package app

import (
	"context"
	"errors"
	"path/filepath"
	"slices"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/store"
)

func (a app) memoryLessons(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("memory lessons의 하위 명령은 record, list, save 중 하나여야 합니다")
	}
	f := a.flags("memory lessons " + args[0])
	project := f.String("project", "", "등록된 프로젝트 ID")
	var input, id, req string
	switch args[0] {
	case "record":
		f.StringVar(&input, "input", "-", "교훈 사건 JSON 파일 또는 표준 입력(-)")
	case "list":
	case "save":
		f.StringVar(&id, "id", "", "교훈 후보 ID")
		f.StringVar(&input, "input", "", "검토한 교훈 Markdown 파일 또는 표준 입력(-)")
		f.StringVar(&req, "request-id", "", "중복 저장 방지 요청 ID")
	default:
		return errors.New("memory lessons의 하위 명령은 record, list, save 중 하나여야 합니다")
	}
	if err := parse(f, args[1:]); err != nil {
		return err
	}
	binding, err := a.bindProject(*project, "", false)
	if err != nil {
		return err
	}
	if !config.ValidID(binding.id) {
		return errors.New("교훈에는 등록된 프로젝트가 필요합니다")
	}
	dir := filepath.Join(a.paths.State, "lessons", binding.id)
	if args[0] == "record" {
		return a.recordLesson(dir, input)
	}
	c, err := config.Load(a.paths)
	if err != nil {
		return err
	}
	items, err := lessonCandidates(dir, c.LessonThreshold)
	if err != nil {
		return err
	}
	if args[0] == "list" {
		return a.json(map[string]any{"project_id": binding.id, "threshold": c.LessonThreshold, "candidates": items})
	}
	if id == "" || input == "" || req == "" {
		return errors.New("--id, --input, --request-id가 필요합니다")
	}
	if !slices.ContainsFunc(items, func(item lessonCandidate) bool { return item.ID == id }) {
		return errors.New("이 프로젝트에서 임계 횟수에 도달한 교훈 후보를 찾을 수 없습니다")
	}
	b, err := a.readInput(input, 128*1024)
	if err != nil {
		return err
	}
	m, err := store.Parse(b)
	if err != nil {
		return err
	}
	if m.ScopeID != "project:"+binding.id {
		return errors.New("교훈은 선택한 프로젝트 범위에만 저장할 수 있습니다")
	}
	// The operator writes the lesson; observed evidence is never promoted verbatim.
	m.Key = "lesson:" + id
	snap, err := a.projectSnapshot(ctx, binding, true)
	if err != nil {
		return err
	}
	if err := allowedScope(snap, binding.id, m.ScopeID); err != nil {
		return err
	}
	result, err := a.st().As(store.Writer{Threshold: c.LessonThreshold}).Save(ctx, m, "new", req)
	if err != nil {
		return err
	}
	return a.json(result)
}

func (a app) recordLesson(dir, input string) error {
	b, err := a.readInput(input, 384*1024)
	if err != nil {
		return err
	}
	var event lessonEvent
	if err := decodeStrict(b, &event); err != nil {
		return errors.New("교훈 사건 JSON 형식이 올바르지 않습니다")
	}
	patterns, err := event.patterns()
	if err != nil {
		return err
	}
	source := lessonHash(event.Kind, event.Source.Session, event.Source.Message, event.Source.Task)
	recorded, err := writeLessonEvent(dir, source, patterns)
	if err != nil {
		return err
	}
	return a.json(map[string]any{"recorded": recorded, "source_hash": source})
}
