package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// A Venus job's brief request says so and names its starred videos' cards,
// and is briefed for plan-v4; a first-release request carries neither field
// and keeps its template (#852, the user's 2026-12-05 choice).
func TestOnlyAVenusBriefRequestSaysVenusAndNamesItsStars(t *testing.T) {
	cards := []videocutcompute.CatalogCard{{ID: "v1-0", Video: "asset:a"}, {ID: "v2-0", Video: "asset:b"}, {ID: "v2-1", Video: "asset:b"}}
	plain := domain.JobSettings{Ask: "多一点海"}
	request := venusBriefRequest(videocutcompute.PlanBriefRequest{Step: "pick", Cards: cards}, plain)
	encoded, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"venus"`) || strings.Contains(string(encoded), `"starred"`) || templateOf(plain) != PlanTemplate {
		t.Fatalf("a first-release request: %s, %s", encoded, templateOf(plain))
	}
	venus := domain.JobSettings{Venus: &domain.VenusJobSettings{Starred: []string{"asset:b"}}}
	request = venusBriefRequest(videocutcompute.PlanBriefRequest{Step: "pick", Cards: cards}, venus)
	if !request.Venus || !slices.Equal(request.Starred, []string{"v2-0", "v2-1"}) || templateOf(venus) != VenusTemplate {
		t.Fatalf("a Venus request: %+v, %s", request, templateOf(venus))
	}
	// The fields the Python side's test briefs from (domain/testdata/venus-plan-brief.json).
	raw, err := os.ReadFile(filepath.Join("..", "domain", "testdata", "venus-plan-brief.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Cards         []videocutcompute.CatalogCard `json:"cards"`
		StarredVideos []string                      `json:"starredVideos"`
		Venus         struct {
			Venus   bool     `json:"venus"`
			Starred []string `json:"starred"`
		} `json:"venus"`
	}
	if err := json.Unmarshal(raw, &sample); err != nil {
		t.Fatal(err)
	}
	request = venusBriefRequest(videocutcompute.PlanBriefRequest{Step: "pick", Cards: sample.Cards},
		domain.JobSettings{Venus: &domain.VenusJobSettings{Starred: sample.StarredVideos}})
	if request.Venus != sample.Venus.Venus || !slices.Equal(request.Starred, sample.Venus.Starred) {
		t.Fatalf("from the sample: %v %v, the sample says %+v", request.Venus, request.Starred, sample.Venus)
	}
}
