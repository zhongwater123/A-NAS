package app_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// 成片后再补打标 (docs/decisions/2026-12-25-venus-pick-by-pictures.md): a
// film is made from its videos' pictures, and what reads their descriptions
// does so once the photo library has them.

// write makes the descriptions of the project k's videos be at state.
func (e *uploadEnv) write(state photos.AnalysisState, names ...string) {
	e.lib.set(func() {
		e.lib.writing = map[string]photos.AnalysisState{}
		for _, name := range names {
			e.lib.writing["asset:k:"+name] = state
		}
	})
}

// Descriptions waiting, being written, failed, or never to come for want of
// a text reader hold up nothing: every video counts as analysed, none is
// skipped or asked for again, and the film is made from all their cards.
func TestAFilmIsMadeWithoutDescriptions(t *testing.T) {
	for _, state := range []photos.AnalysisState{photos.AnalysisQueued, photos.AnalysisWorking, photos.AnalysisFailed, photos.AnalysisUnavailable} {
		t.Run(string(state), func(t *testing.T) {
			e := newVenusJobEnv(t)
			e.write(state, "a.mov", "b.mov")
			project := e.generating("k", "a.mov", "b.mov")
			e.sweepAfter(time.Second)
			got := e.project("user:alice", project.ID)
			if got.Progress.Analysed != 2 || got.Progress.Skipped != 0 {
				t.Fatalf("analysed %+v", got.Progress)
			}
			if made := e.runVenus(project.ID); made.State != domain.VenusReady || made.Progress.Skipped != 0 {
				t.Fatalf("made: %s %+v", made.State, made.Failure)
			}
			if len(e.lib.retried) != 0 {
				t.Fatalf("asked again for %v", e.lib.retried)
			}
			job, _ := e.venusJob(project.ID)
			var catalog struct {
				Cards   map[string]map[string]json.RawMessage `json:"cards"`
				Catalog []string                              `json:"catalog"`
			}
			if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT result_json FROM steps WHERE job_id = ? AND name = 'catalog'", job)), &catalog); err != nil {
				t.Fatal(err)
			}
			if len(catalog.Catalog) != 4 || len(catalog.Cards) != 4 {
				t.Fatalf("catalog %v of %d cards", catalog.Catalog, len(catalog.Cards))
			}
			for id, card := range catalog.Cards {
				if _, ok := card["answer"]; ok {
					t.Errorf("card %s says it is described: %s", id, card["answer"])
				}
			}
		})
	}
}

// The windows, cards and quality are still waited for.
func TestAFilmWaitsForItsPictures(t *testing.T) {
	e := newVenusJobEnv(t)
	e.lib.set(func() { e.lib.states["asset:k:a.mov"] = photos.AnalysisWorking })
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	e.store.RunOnce(t.Context())
	job, state := e.venusJob(project.ID)
	if state != app.JobWaiting || e.store.Text(t, "SELECT wait_reason FROM jobs WHERE id = ?", job) != app.WaitAnalysis {
		t.Fatalf("job %s", state)
	}
	e.lib.set(func() { delete(e.lib.states, "asset:k:a.mov") })
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
}

// The film made before the descriptions come and the one made after are of
// the same steps, so that a video described while its film is made throws
// away nothing done.
func TestDescriptionsChangeNoStepOfAFilm(t *testing.T) {
	keys := func(state photos.AnalysisState) string {
		e := newVenusJobEnv(t)
		if state != photos.AnalysisDone {
			e.write(state, "a.mov", "b.mov")
		}
		project := e.generating("k", "a.mov", "b.mov")
		e.sweepAfter(time.Second)
		if made := e.runVenus(project.ID); made.State != domain.VenusReady {
			t.Fatalf("made: %s", made.State)
		}
		job, _ := e.venusJob(project.ID)
		return e.store.Text(t, "SELECT group_concat(name || '=' || input_key, ' ') FROM (SELECT name, input_key FROM steps WHERE job_id = ? AND name IN (?, 'catalog') ORDER BY name)", job, app.VenusStepAnalysis)
	}
	before, after := keys(photos.AnalysisQueued), keys(photos.AnalysisDone)
	if before != after || strings.Count(before, "=") != 2 {
		t.Fatalf("before the descriptions %s, after %s", before, after)
	}
}

// asked is a compute Worker that keeps what searches ask it.
type asked struct {
	compute
	seen sync.Mutex
	last videocutcompute.RetrievalRequest
}

func (a *asked) Retrieve(ctx context.Context, r videocutcompute.RetrievalRequest) ([]videocutcompute.SearchMatch, error) {
	a.seen.Lock()
	a.last = r
	a.seen.Unlock()
	return a.compute.Retrieve(ctx, r)
}

func (a *asked) documents() []videocutcompute.SearchDocument {
	a.seen.Lock()
	defer a.seen.Unlock()
	return a.last.Documents
}

// A search of a film whose videos are not described yet finds by their
// pictures; once they are, by their words too, without a new film. A shot's
// facts say what it shows then, and leave it out until.
func TestDescriptionsAreReadOnceTheyAreThere(t *testing.T) {
	worker := &asked{}
	search := &assistantSearch{}
	e := &searchEnv{uploadEnv: newVenusJobEnvSearching(t, &planner{}, worker, search), search: search}
	e.write(photos.AnalysisQueued, "a.mov", "b.mov")
	project := e.generating("k", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	e.project = project.ID
	e.assets = []string{"asset:k:a.mov", "asset:k:b.mov"}
	describes := func() string {
		t.Helper()
		round, err := e.store.RegisterRound(t.Context(), "user:alice", project.ID, "这段拍的是什么", new(1), nil)
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(map[string]string{"token": round.Token})
		if _, err := e.store.CallAssistantTool(t.Context(), "user:alice", "shot_info", encoded); err != nil {
			t.Fatal(err)
		}
		ended, err := e.store.EndAssistantRound(t.Context(), "user:alice", round.Token, true, "", app.AssistantClientTimes{})
		if err != nil || ended.Reply == nil || ended.Reply.Answer == nil {
			t.Fatalf("ended %+v, %v", ended, err)
		}
		return ended.Reply.Answer.Description
	}
	if got := describes(); got != "" {
		t.Fatalf("a shot no one described: %q", got)
	}
	e.film(func(timeline *domain.VenusTimeline) {
		for i := range timeline.Shots {
			timeline.Shots[i].Beat = "elsewhere/1"
		}
	})
	e.search.set(hot(e.assets, 4), nil)
	found := func(undescribed int) {
		t.Helper()
		if result, _, _ := e.ask(nil); result.Status != domain.ToolStatusAccepted || result.Count != 2 {
			t.Fatalf("result %+v", result)
		}
		documents, wordless := worker.documents(), 0
		for _, d := range documents {
			if d.Undescribed != (d.What == "") {
				t.Fatalf("document %+v", d)
			}
			if d.Undescribed {
				wordless++
			}
		}
		if len(documents) != 8 || wordless != undescribed {
			t.Fatalf("%d of %d documents undescribed, want %d", wordless, len(documents), undescribed)
		}
	}
	found(8)
	// One video's come first.
	e.write(photos.AnalysisQueued, "b.mov")
	found(4)
	// The photo library not answering leaves the rest to the pictures.
	e.lib.set(func() { e.lib.writing, e.lib.analysisFault = nil, errors.New("connection reset") })
	found(4)
	e.lib.set(func() { e.lib.analysisFault = nil })
	found(0)
	// Read once: another search does not read them again.
	e.lib.set(func() { e.lib.analysisFault = errors.New("connection reset") })
	found(0)
	job, _ := e.venusJob(project.ID)
	e.film(func(timeline *domain.VenusTimeline) { timeline.Shots[0].Beat = "v1-0/2" })
	if got := describes(); got != "船" {
		t.Fatalf("described since: %q", got)
	}
	if again, _ := e.venusJob(project.ID); again != job {
		t.Fatal("the film was made again")
	}
}

// Cards cut again since the film was made are not the film's: their
// descriptions are of other cards.
func TestDescriptionsOfCardsCutAgainAreNotTheFilms(t *testing.T) {
	worker := &asked{}
	search := &assistantSearch{}
	e := &searchEnv{uploadEnv: newVenusJobEnvSearching(t, &planner{}, worker, search), search: search}
	e.write(photos.AnalysisQueued, "a.mov")
	project := e.generating("k", "a.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	e.project = project.ID
	e.lib.set(func() {
		e.lib.writing = nil
		e.lib.described = func(_ string, analysis *photos.GrantAnalysis) { analysis.CardsIdentity = "cut again" }
	})
	e.search.set(hot([]string{"asset:k:a.mov"}, 4), nil)
	e.ask(nil)
	for _, d := range worker.documents() {
		if !d.Undescribed {
			t.Fatalf("described by other cards: %+v", d)
		}
	}
	if len(worker.documents()) == 0 {
		t.Fatal("nothing was searched")
	}
}

// A video added on the film page can be put in before it is described, every
// card of it, those the photo library found unfit too, which it never
// describes (docs/specs/venus.md, 分析).
func TestAVideoAddedOnTheFilmPageNeedsNoDescription(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 1)
	added := "asset:added"
	e.lib.add(added, alice, "object:added", 10)
	e.lib.set(func() {
		e.lib.writing = map[string]photos.AnalysisState{added: photos.AnalysisQueued}
		e.lib.described = func(assetID string, analysis *photos.GrantAnalysis) {
			if assetID == added {
				analysis.CardList[1].Quality = &photos.CardQuality{Reasons: []string{"blurry"}}
			}
		}
	})
	if _, err := e.addCut(id, "cut", added); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	listed, _ := assetOf(t, e, id, added)
	if listed.Analysis != "done" {
		t.Fatalf("added %+v", listed)
	}
	file := e.store.Text(t, "SELECT id FROM venus_files WHERE project_id = ? AND asset_id = ?", id, added)
	replace := func(beat string) error {
		timeline, err := e.store.VenusTimeline(t.Context(), alice, id)
		if err != nil {
			t.Fatal(err)
		}
		_, err = e.store.EditVenusTimeline(t.Context(), alice, id, timeline.Revision, domain.VenusEdit{Kind: domain.VenusReplace, Slot: 1, Beat: beat})
		return err
	}
	for _, beat := range []string{"-0/2", "-1/1"} {
		if err := replace("c" + file + beat); err != nil {
			t.Fatalf("%s, which no one described: %v", beat, err)
		}
	}
}
