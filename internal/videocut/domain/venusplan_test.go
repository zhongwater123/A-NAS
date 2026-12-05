package domain_test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// venusPlanSample is the sample the planning's two sides read (#852,
// docs/development/testing.md 跨进程契约): the music VideoCut builds from a
// song's structure, the cards, the starred videos and the request fields a
// Venus job adds; ai/tests/test_videocut_worker.py briefs from it.
const venusPlanSample = "testdata/venus-plan-brief.json"

func venusPlanContent(t *testing.T) []byte {
	t.Helper()
	// 120 bpm: a verse of 4 bars and a chorus of 4, then an outro.
	structure, _ := bars(120, "verse", 4, "chorus", 4, "outro", 1)
	music, ok := domain.VenusMusicOf(structure)
	if !ok {
		t.Fatal("no music")
	}
	card := func(id, video string, start float64) map[string]any {
		return map[string]any{"id": id, "video": video, "start": start, "end": start + 10, "times": []float64{start + 1, start + 4},
			"frames": []string{id + "/1", id + "/2"},
			"answer": map[string]any{"scene": "海边", "summary": "沿海边走", "process": []string{"走到海边", "望向远处"},
				"beats": []map[string]any{{"frames": []int{1, 1}, "shot_size": "全景", "what": "海"}, {"frames": []int{2, 2}, "shot_size": "近景", "what": "人"}}}}
	}
	sample := map[string]any{
		"music":         json.RawMessage(domain.VenusPlanMusic("海边", music)),
		"cards":         []map[string]any{card("v1-0", "photo:a", 0), card("v2-0", "photo:b", 0)},
		"starredVideos": []string{"photo:b"},
		"venus":         map[string]any{"venus": true, "starred": []string{"v2-0"}},
		"picked": map[string]any{"design": "从海边开始", "opening": "v1-0", "ending": "v2-0", "unmet": []string{},
			"parts": []map[string]any{
				{"name": "海", "summary": "海边", "link": "开场", "scenes": []map[string]any{{"query": "海边远景", "cards": []string{"v1-0"}}}},
				{"name": "人", "summary": "人", "link": "走近", "scenes": []map[string]any{{"query": "人望海", "cards": []string{"v2-0"}}}}}},
	}
	encoded, err := json.MarshalIndent(sample, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return append(encoded, '\n')
}

// The sample is what VideoCut builds now; ANAS_UPDATE_TESTDATA=1 writes it.
func TestTheVenusPlanSampleIsWhatVideoCutBuilds(t *testing.T) {
	want := venusPlanContent(t)
	if os.Getenv("ANAS_UPDATE_TESTDATA") == "1" {
		if err := os.WriteFile(filepath.FromSlash(venusPlanSample), want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(filepath.FromSlash(venusPlanSample))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s is not what VideoCut builds; run with ANAS_UPDATE_TESTDATA=1:\n%s", venusPlanSample, want)
	}
}
