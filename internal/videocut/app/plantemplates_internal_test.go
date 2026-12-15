package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// planTemplate is one entry of the template list (domain/testdata/
// plan-templates.json), which root's planner and the compute Worker test
// against too (docs/development/testing.md#跨进程契约): the name a claim
// says, its mode, the fields its brief request carries besides those every
// request has, and the data only its briefs carry.
type planTemplate struct {
	Template string   `json:"template"`
	Mode     string   `json:"mode"`
	Request  []string `json:"request"`
	Data     []string `json:"data"`
}

// The template each kind of job is planned with is one of the list's, and
// its brief request asks what the list says that mode asks: the planner's
// words name the data the compute Worker gives for it.
func TestEachModeIsPlannedWithItsListedTemplateAndAsksForItsData(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "domain", "testdata", "plan-templates.json"))
	if err != nil {
		t.Fatal(err)
	}
	var list []planTemplate
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	base, err := json.Marshal(map[string]any{"outline": map[string]any{"design": "从海边开始"}, "shots": []any{}})
	if err != nil {
		t.Fatal(err)
	}
	settings := map[string]domain.JobSettings{
		"two_versions": {Ask: "多一点海"},
		"recut":        {Recut: &domain.RecutSettings{Change: "结尾留长一点", Base: base}},
		"venus":        {Venus: &domain.VenusJobSettings{}},
	}
	// Every field a mode may add to the request, as the compute Worker reads it.
	optional := []string{"venus", "change", "base"}
	modes := make([]string, 0, len(list))
	for _, entry := range list {
		modes = append(modes, entry.Mode)
		job, ok := settings[entry.Mode]
		if !ok {
			t.Fatalf("the list has a mode VideoCut has no job for: %s", entry.Mode)
		}
		if got := templateOf(job); got != entry.Template {
			t.Errorf("a %s job is planned with %s; the list says %s", entry.Mode, got, entry.Template)
		}
		for _, step := range []string{StepOutline, StepShots} {
			request, err := briefRequest(step, domain.PlanInput{Settings: job, Cards: []videocutcompute.CatalogCard{{ID: "v1-0", Video: "asset:a"}}})
			if err != nil {
				t.Fatal(err)
			}
			encoded, err := json.Marshal(request)
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &fields); err != nil {
				t.Fatal(err)
			}
			var asked []string
			for _, field := range optional {
				if _, ok := fields[field]; ok {
					asked = append(asked, field)
				}
			}
			if !slices.Equal(asked, entry.Request) && (len(asked) > 0 || len(entry.Request) > 0) {
				t.Errorf("a %s job's %s request asks %v; the list says %v", entry.Mode, step, asked, entry.Request)
			}
		}
	}
	slices.Sort(modes)
	if want := []string{"recut", "two_versions", "venus"}; !slices.Equal(modes, want) {
		t.Fatalf("the list's modes are %v, VideoCut's %v", modes, want)
	}
}
