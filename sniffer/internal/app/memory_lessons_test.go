package app

import (
	"encoding/json"
	"reflect"
	"testing"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/model"
)

func TestLessonPatternsUseDomainAndStructuredFailureIdentity(t *testing.T) {
	s := lessonSource{"session", "message", "task"}
	first := lessonEvent{"correction", s, []string{" API ", "release"}, []lessonReason{{Feedback: "Use  the dry run"}}}
	second := lessonEvent{"correction", s, []string{"release", "api"}, []lessonReason{{Feedback: "use the DRY RUN"}}}
	third := second
	third.Tags = []string{"docs"}
	rework := lessonEvent{"rework", s, nil, []lessonReason{
		{Path: "a.txt", Feedback: "first"},
		{Path: "a.txt", Feedback: "second"},
		{Command: []string{"tool", "A"}},
		{Command: []string{"tool", "a"}},
		{Criterion: " Preserve  edits "},
		{Criterion: "preserve edits"},
		{Feedback: "Format  the output"},
		{Feedback: "format the output"},
	}}
	patterns := func(e lessonEvent) []lessonPattern {
		t.Helper()
		p, err := e.patterns()
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	if patterns(first)[0].ID != patterns(second)[0].ID || patterns(first)[0].ID == patterns(third)[0].ID {
		t.Fatal("corrections must match by normalized keywords and domain")
	}
	third.Tags = nil
	withoutTags := patterns(third)[0].ID
	third.Source.Message = "different-message"
	if withoutTags == patterns(third)[0].ID {
		t.Fatal("ambiguous corrections without a domain must stay separate")
	}
	got := patterns(rework)
	if got[0].ID != got[1].ID || got[2].ID == got[3].ID || got[4].ID != got[5].ID || got[6].ID != got[7].ID {
		t.Fatalf("unexpected structured check, criterion or feedback grouping: %+v", got)
	}
}

func TestCLILessonsDeduplicateSourceAndRequireReviewedProjectMemory(t *testing.T) {
	p, _, _ := fixture(t)
	record := func(event lessonEvent) string {
		t.Helper()
		data, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		return memoryCommand(t, p.Home, string(data), "lessons", "record", "--project", "app")
	}
	list := func() []lessonCandidate {
		t.Helper()
		output := memoryCommand(t, p.Home, "", "lessons", "list", "--project", "app")
		return parseCommand[struct{ Candidates []lessonCandidate }](t, output).Candidates
	}
	e := lessonEvent{"rework", lessonSource{"session", "attempt1", "task1"}, nil, []lessonReason{{Path: "report.md"}, {Path: "report.md"}}}
	type receipt struct {
		Recorded bool
		Source   string `json:"source_hash"`
	}
	a := parseCommand[receipt](t, record(e))
	duplicate := parseCommand[receipt](t, record(e))
	if !a.Recorded || duplicate.Recorded || len(a.Source) != 64 || a.Source != duplicate.Source || len(list()) != 0 {
		t.Fatal("one original incident was not deduplicated")
	}
	e.Source.Task = "task2"
	b := parseCommand[receipt](t, record(e))
	candidates := list()
	if len(candidates) != 1 || candidates[0].Count != 2 || a.Source == b.Source || !b.Recorded ||
		!(reflect.DeepEqual(candidates[0].Sources, []string{a.Source, b.Source}) ||
			reflect.DeepEqual(candidates[0].Sources, []string{b.Source, a.Source})) {
		t.Fatalf("unexpected candidates: %+v", candidates)
	}
	if err := config.Update(p, func(c *config.Config) error { c.LessonThreshold = 3; return nil }); err != nil {
		t.Fatal(err)
	}
	if len(list()) != 0 {
		t.Fatal("two incidents should not qualify at a threshold of three")
	}
	e.Source.Task = "task3"
	record(e)
	candidates = list()
	if len(candidates) != 1 || candidates[0].Count != 3 {
		t.Fatalf("threshold override did not qualify three incidents: %+v", candidates)
	}
	const lesson = "---\nschema_version: 1\nid: m-review-report\nscope_id: project:app\ndescription: Review the report\n---\nCheck the report before submission.\n"
	memoryCommand(t, p.Home, lesson, "lessons", "save", "--project", "app", "--id", candidates[0].ID, "--input", "-", "--request-id", "save-lesson")
	saved := parseCommand[model.Memory](t, memoryCommand(t, p.Home, "", "read", "--project", "app", "--id", "m-review-report"))
	if saved.ScopeID != "project:app" || saved.Body != "Check the report before submission." {
		t.Fatalf("the reviewed project lesson was not saved: %+v", saved)
	}
}
