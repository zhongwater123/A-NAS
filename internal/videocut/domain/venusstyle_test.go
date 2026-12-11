package domain_test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func TestTheStyleIsWordsForThePlanningModel(t *testing.T) {
	// 智能推荐 says nothing, and 时间顺序 keeps the shooting order instead
	// (VenusPlanning).
	for _, style := range domain.VenusStyles {
		said := domain.VenusStylePrompt(domain.VenusSettings{Style: style.ID})
		quiet := style.ID == domain.VenusStyleSmart || style.ID == domain.VenusStyleChronological
		if quiet != (said == "") || strings.HasSuffix(said, "。") {
			t.Errorf("%s says %q", style.ID, said)
		}
	}
	// 人物优先 and 风景优先 ask for more of a kind, never for that kind alone.
	for _, style := range []string{domain.VenusStylePeople, domain.VenusStyleScenery} {
		if said := domain.VenusStylePrompt(domain.VenusSettings{Style: style}); !strings.Contains(said, "多用") || !strings.Contains(said, "照样") {
			t.Errorf("%s asks for that kind alone: %q", style, said)
		}
	}
	// While the page offers no 自定义, a project's words from before 12-11
	// are not said: 自定义 is 智能推荐, and a preset is its sentence alone
	// (用户 2026-12-11, #1076).
	if said := domain.VenusStylePrompt(domain.VenusSettings{Style: domain.VenusStyleCustom, StyleText: "先风景后人物"}); said != "" {
		t.Errorf("custom = %q", said)
	}
	if said := domain.VenusStylePrompt(domain.VenusSettings{Style: domain.VenusStylePeople, StyleText: " 多拍孩子 "}); said != "多用有人物的镜头，风景镜头照样可以用" {
		t.Errorf("people with words = %q", said)
	}
}

// The style's planning fields, as the compute Worker's tests read them too
// (ai/tests/test_videocut_worker.py): the same sample on both sides of the
// plan_brief request (docs/development/testing.md, 跨进程契约).
func TestTheStyleIsTheAskOfThePlanningJob(t *testing.T) {
	raw, err := os.ReadFile("testdata/venus-style-planning.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples []struct {
		Settings domain.VenusSettings `json:"settings"`
		Planning struct {
			Ask           string `json:"ask"`
			Chronological bool   `json:"chronological"`
		} `json:"planning"`
	}
	if err := json.Unmarshal(raw, &samples); err != nil {
		t.Fatal(err)
	}
	covered := map[string]bool{}
	for _, sample := range samples {
		covered[sample.Settings.Style] = true
		got := domain.VenusPlanning(sample.Settings)
		if got.Ask != sample.Planning.Ask || got.Chronological != sample.Planning.Chronological {
			t.Errorf("%+v plans as %q, %v; the sample says %+v", sample.Settings, got.Ask, got.Chronological, sample.Planning)
		}
	}
	for _, style := range domain.VenusStyles {
		if !covered[style.ID] {
			t.Errorf("the sample has no %s", style.ID)
		}
	}
	if !covered[domain.VenusStyleCustom] {
		t.Error("the sample has no custom")
	}
}
