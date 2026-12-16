package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// A Venus job's brief request says so and is planned with VenusTemplate; it
// names no starred cards, which the fill puts in. A first-release request
// carries no venus field and keeps its template (#852).
func TestOnlyAVenusBriefRequestSaysVenus(t *testing.T) {
	cards := []videocutcompute.CatalogCard{{ID: "v1-0", Video: "asset:a"}, {ID: "v2-0", Video: "asset:b"}, {ID: "v2-1", Video: "asset:b"}}
	plain := domain.JobSettings{Ask: "多一点海"}
	request := venusBriefRequest(videocutcompute.PlanBriefRequest{Step: "pick", Cards: cards}, plain)
	encoded, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"venus"`) || strings.Contains(string(encoded), `"starred"`) || templateOf(plain) != TwoVersionsTemplate {
		t.Fatalf("a first-release request: %s, %s", encoded, templateOf(plain))
	}
	venus := domain.JobSettings{Venus: &domain.VenusJobSettings{Starred: []string{"asset:b"}}}
	request = venusBriefRequest(videocutcompute.PlanBriefRequest{Step: "pick", Cards: cards}, venus)
	if encoded, err = json.Marshal(request); err != nil {
		t.Fatal(err)
	}
	if !request.Venus || strings.Contains(string(encoded), `"starred"`) || templateOf(venus) != VenusTemplate {
		t.Fatalf("a Venus request: %s, %s", encoded, templateOf(venus))
	}
	// The fields the Python side's test briefs from (domain/testdata/venus-plan-brief.json).
	raw, err := os.ReadFile(filepath.Join("..", "domain", "testdata", "venus-plan-brief.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Cards []videocutcompute.CatalogCard `json:"cards"`
		Venus map[string]any                `json:"venus"`
	}
	if err := json.Unmarshal(raw, &sample); err != nil {
		t.Fatal(err)
	}
	request = venusBriefRequest(videocutcompute.PlanBriefRequest{Step: "pick", Cards: sample.Cards},
		domain.JobSettings{Venus: &domain.VenusJobSettings{}})
	if want := map[string]any{"venus": request.Venus}; !reflect.DeepEqual(sample.Venus, want) {
		t.Fatalf("from the sample: %v, the sample says %v", want, sample.Venus)
	}
}
