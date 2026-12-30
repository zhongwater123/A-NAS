package app_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// assistantSearch stands in for the photo library's window search: each text
// finds hits, as a test sets them, or fails with err.
type assistantSearch struct {
	mu    sync.Mutex
	hits  []photos.WindowMatch
	err   error
	stuck bool
	// takes is how long an answer takes, as while the models start.
	takes time.Duration
	asked int
}

func (s *assistantSearch) set(hits []photos.WindowMatch, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hits, s.err, s.stuck = hits, err, false
}

// hang makes the search answer nothing until it is given up on.
func (s *assistantSearch) hang() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stuck = true
}

func (s *assistantSearch) SearchWindows(ctx context.Context, _ string, texts []string, _ int) ([][]photos.WindowMatch, error) {
	s.mu.Lock()
	s.asked++
	if takes := s.takes; takes > 0 {
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(takes):
		}
		s.mu.Lock()
	}
	if s.stuck {
		s.mu.Unlock()
		<-ctx.Done()
		return nil, ctx.Err()
	}
	defer s.mu.Unlock()
	if s.err != nil {
		return nil, s.err
	}
	out := make([][]photos.WindowMatch, len(texts))
	for i := range texts {
		out[i] = s.hits
	}
	return out, nil
}

// SearchWindowsIn finds nothing: the tags' search is venustags_test.go's.
func (*assistantSearch) SearchWindowsIn(_ context.Context, _ string, texts []string, _ int, _ []string) ([][]photos.WindowMatch, error) {
	return make([][]photos.WindowMatch, len(texts)), nil
}

// hot is every window of the library's videos (five of 2 s each, jobs_test)
// at 0.3, those of number hot at 0.9.
func hot(assets []string, hot int) []photos.WindowMatch {
	var out []photos.WindowMatch
	for _, asset := range assets {
		for i := range 5 {
			score := 0.3
			if i == hot {
				score = 0.9
			}
			out = append(out, photos.WindowMatch{AssetID: asset, Window: i, Score: score})
		}
	}
	return out
}

// searchEnv is a project made, with its timeline's beats none of the
// catalog's, so that a test says which are in the film.
type searchEnv struct {
	*uploadEnv
	search  *assistantSearch
	project string
	assets  []string
}

func newSearchEnv(t *testing.T) *searchEnv {
	t.Helper()
	return newSearchEnvWithWorker(t, &compute{})
}

func newSearchEnvWithWorker(t *testing.T, worker app.Compute) *searchEnv {
	t.Helper()
	search := &assistantSearch{}
	e := &searchEnv{uploadEnv: newVenusJobEnvSearching(t, &planner{}, worker, search), search: search}
	project := e.generating("k1", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	e.project = project.ID
	assets, err := e.store.VenusProjectAssets(t.Context(), "user:alice", project.ID)
	if err != nil || len(assets) != 2 {
		t.Fatalf("assets %v, %v", assets, err)
	}
	for _, asset := range assets {
		e.assets = append(e.assets, asset.AssetID)
	}
	e.film(func(timeline *domain.VenusTimeline) {
		for i := range timeline.Shots {
			timeline.Shots[i].Beat = fmt.Sprintf("elsewhere/%d", i+1)
		}
	})
	return e
}

// film changes the timeline as kept.
func (e *searchEnv) film(change func(*domain.VenusTimeline)) {
	e.t.Helper()
	var timeline domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(e.t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", e.project)), &timeline); err != nil {
		e.t.Fatal(err)
	}
	change(&timeline)
	encoded, err := json.Marshal(timeline)
	if err != nil {
		e.t.Fatal(err)
	}
	e.store.Exec(e.t, "UPDATE venus_timelines SET timeline_json = ? WHERE project_id = ?", string(encoded), e.project)
}

// ask registers a round of 鲸鱼 on slot and calls find_shots: the model's
// result, and the round's reply.
func (e *searchEnv) ask(slot *int) (domain.AssistantToolResult, domain.AssistantReply, string) {
	e.t.Helper()
	ctx := e.t.Context()
	round, err := e.store.RegisterRound(ctx, "user:alice", e.project, "找一段有鲸鱼的", slot, nil)
	if err != nil {
		e.t.Fatal(err)
	}
	encoded, _ := json.Marshal(map[string]string{"token": round.Token, "query": "鲸鱼"})
	result, err := e.store.CallAssistantTool(ctx, "user:alice", "find_shots", encoded)
	if err != nil {
		e.t.Fatal(err)
	}
	ended, err := e.store.EndAssistantRound(ctx, "user:alice", round.Token, true, "", app.AssistantClientTimes{})
	if err != nil || ended.Reply == nil {
		e.t.Fatalf("ended %+v, %v", ended, err)
	}
	return result, *ended.Reply, round.MessageID
}

// 找片段 (M8-2, 决策 3): the beats beneath the windows that stand out, those
// in the film or deleted from the selected shot left out, each found at its
// window's middle and taken around it as long as the shot; and a hit put in
// with replace plays the part the search offered.
func TestASearchOffersTheBeatsItFoundAroundTheirHits(t *testing.T) {
	e := newSearchEnv(t)
	ctx := t.Context()
	timeline, err := e.store.VenusTimeline(ctx, "user:alice", e.project)
	if err != nil {
		t.Fatal(err)
	}
	length := timeline.Shots[1].End - timeline.Shots[1].Start
	// The last window, 8–10 s, of each video: the beat 8–10 of each.
	e.search.set(hot(e.assets, 4), nil)
	result, reply, id := e.ask(new(2))
	if result.Status != domain.ToolStatusAccepted || !result.Final || result.Count != 2 || result.Title != "鲸鱼" {
		t.Fatalf("result %+v", result)
	}
	if reply.Kind != domain.AssistantResults || reply.Group == nil || reply.Group.Title != "鲸鱼" || reply.Group.Slot == nil || *reply.Group.Slot != 2 || len(reply.Group.Items) != 2 {
		t.Fatalf("reply %+v", reply)
	}
	assets := map[string]bool{}
	for _, item := range reply.Group.Items {
		assets[item.AssetID] = true
		// The videos are 10 s: a longer shot takes all of one, slowed.
		wantFrom, wantTo := 0.0, 10.0
		if length < 10 {
			wantFrom = math.Round(min(max(9-length/2, 0), 10-length)*1000) / 1000
			wantTo = math.Round((wantFrom+length)*1000) / 1000
		}
		if item.At == nil || *item.At != 9 || item.From != wantFrom || item.To != wantTo || item.Fitted {
			t.Fatalf("item %+v at %v, want %g–%g for %g s", item, item.At, wantFrom, wantTo, length)
		}
	}
	if len(assets) != 2 {
		t.Fatalf("items %+v", reply.Group.Items)
	}
	if query, count := e.store.Text(t, "SELECT query FROM assistant_messages WHERE id = ?", id),
		e.store.Count(t, "SELECT result_count FROM assistant_messages WHERE id = ?", id); query != "鲸鱼" || count != 2 {
		t.Fatalf("kept %s %d", query, count)
	}
	if status := e.store.AssistantStatus(ctx); !status.Search {
		t.Fatal("searching works, the status says not")
	}
	// Put in with replace at the hit (M7-1): the part the search offered.
	first := reply.Group.Items[0]
	edited, err := e.store.EditVenusTimeline(ctx, "user:alice", e.project, timeline.Revision,
		domain.VenusEdit{Kind: domain.VenusReplace, Slot: 2, Beat: first.Beat, At: first.At})
	if err != nil {
		t.Fatal(err)
	}
	if shot := edited.Shots[1]; shot.Beat != first.Beat || shot.From != first.From || shot.To != first.To {
		t.Fatalf("replaced %+v, offered %+v", shot, first)
	}
	// Now in the film, it is not offered again; the other is.
	_, reply, _ = e.ask(new(3))
	if reply.Kind != domain.AssistantResults || len(reply.Group.Items) != 1 || reply.Group.Items[0].Beat == first.Beat {
		t.Fatalf("after the replace %+v", reply)
	}
	second := reply.Group.Items[0].Beat
	// Deleted from slot 3, it is not offered to it: all used.
	e.film(func(timeline *domain.VenusTimeline) {
		timeline.Blocked = make([][]string, len(timeline.Shots))
		timeline.Blocked[2] = []string{second}
	})
	result, reply, id = e.ask(new(3))
	if result.Status != domain.ToolStatusNoneFound || !result.Final || reply.Kind != domain.AssistantNoneFound ||
		e.store.Text(t, "SELECT error FROM assistant_messages WHERE id = ?", id) != "none_found: "+domain.VenusFoundUsed {
		t.Fatalf("all used: %+v %+v", result, reply)
	}
	// Without a shot selected there is no blacklist, and the part is as long
	// as the beat itself, 8–10 s.
	_, reply, _ = e.ask(nil)
	if reply.Kind != domain.AssistantResults || reply.Group.Slot != nil || len(reply.Group.Items) != 1 {
		t.Fatalf("without a shot %+v", reply)
	}
	if item := reply.Group.Items[0]; item.Beat != second || item.From != 8 || item.To != 10 {
		t.Fatalf("without a shot %+v", item)
	}
}

type failingRetrieval struct{ compute }

func (*failingRetrieval) Retrieve(context.Context, videocutcompute.RetrievalRequest) ([]videocutcompute.SearchMatch, error) {
	return nil, domain.ErrSearchModel
}

func TestRetrievalWorkerFailureKeepsAssistantSearchEnabled(t *testing.T) {
	e := newSearchEnvWithWorker(t, &failingRetrieval{})
	e.search.set(hot(e.assets, 4), nil)
	result, reply, _ := e.ask(nil)
	if result.Status != domain.ToolStatusUnavailable || reply.Kind != domain.AssistantSearchUnavailable {
		t.Fatalf("worker failure: %+v %+v", result, reply)
	}
	if !e.store.AssistantStatus(t.Context()).Search {
		t.Fatal("worker failure disabled search")
	}
}

// Nothing standing out of the windows answered is nothing found; the photo
// library not searching is search_unavailable, the status saying so until a
// search works again (决策 3.6, 决策 5).
func TestASearchFindsNothingOrCannotSearch(t *testing.T) {
	e := newSearchEnv(t)
	ctx := t.Context()
	e.search.set(hot(e.assets, -1), nil)
	result, reply, id := e.ask(nil)
	if result.Status != domain.ToolStatusNoneFound || reply.Kind != domain.AssistantNoneFound ||
		e.store.Text(t, "SELECT error FROM assistant_messages WHERE id = ?", id) != "none_found: "+domain.VenusFoundNothing {
		t.Fatalf("nothing: %+v %+v", result, reply)
	}
	for _, failure := range []error{domain.ErrSearchUnavailable, domain.ErrSearchModel} {
		e.search.set(nil, failure)
		result, reply, id = e.ask(nil)
		if result.Status != domain.ToolStatusUnavailable || !result.Final || reply.Kind != domain.AssistantSearchUnavailable ||
			e.store.Text(t, "SELECT error FROM assistant_messages WHERE id = ?", id) != failure.Error() {
			t.Fatalf("%v: %+v %+v", failure, result, reply)
		}
		if e.store.AssistantStatus(ctx).Search {
			t.Fatalf("%v: the status says searching works", failure)
		}
	}
	e.search.set(hot(e.assets, 4), nil)
	if _, reply, _ := e.ask(nil); reply.Kind != domain.AssistantResults || !e.store.AssistantStatus(ctx).Search {
		t.Fatalf("again: %+v", reply)
	}
}

// 找片段's three final answers answer as the shared samples say
// (domain/testdata/assistant/tool-calls.json, searches), which the MCP
// server's tests read too (#902 review).
func TestFindShotsAnswersAsTheSharedSamplesSay(t *testing.T) {
	var samples struct {
		Searches []struct {
			Why    string `json:"why"`
			Text   string `json:"text"`
			Search string `json:"search"`
			Calls  []struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
				Result    struct {
					Status string `json:"status"`
					Final  bool   `json:"final"`
					Count  int    `json:"count"`
					Title  string `json:"title"`
				} `json:"result"`
			} `json:"calls"`
			Reply  map[string]any `json:"reply"`
			Intent string         `json:"intent"`
		} `json:"searches"`
	}
	readSample(t, "tool-calls.json", &samples)
	if len(samples.Searches) != 3 {
		t.Fatalf("%d searches in the samples", len(samples.Searches))
	}
	e := newSearchEnv(t)
	for _, c := range samples.Searches {
		t.Run(c.Why, func(t *testing.T) {
			switch c.Search {
			case "hits":
				e.search.set(hot(e.assets, 4), nil)
			case "nothing":
				e.search.set(hot(e.assets, -1), nil)
			case "unavailable":
				e.search.set(nil, domain.ErrSearchUnavailable)
			default:
				t.Fatalf("search %q", c.Search)
			}
			round, err := e.store.RegisterRound(t.Context(), "user:alice", e.project, c.Text, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			for i, call := range c.Calls {
				arguments, _ := substitute(call.Arguments, round).(map[string]any)
				encoded, _ := json.Marshal(arguments)
				got, err := e.store.CallAssistantTool(t.Context(), "user:alice", call.Name, encoded)
				want := call.Result
				if err != nil || got.Status != want.Status || got.Final != want.Final || got.Count != want.Count || got.Title != want.Title && want.Title != "" {
					t.Fatalf("call %d = %+v, %v; want %+v", i, got, err, want)
				}
			}
			var kept map[string]any
			if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT reply_json FROM assistant_messages WHERE id = ?", round.MessageID)), &kept); err != nil {
				t.Fatal(err)
			}
			if want, _ := substitute(c.Reply, round).(map[string]any); !contains(kept, want) {
				t.Fatalf("kept %v, want at least %v", kept, want)
			}
			if intent := e.store.Text(t, "SELECT intent FROM assistant_messages WHERE id = ?", round.MessageID); intent != c.Intent {
				t.Fatalf("intent %s", intent)
			}
		})
	}
}

// contains reports whether got has every field of want, as want has it,
// objects compared field by field.
func contains(got, want map[string]any) bool {
	for key, value := range want {
		inner, isObject := value.(map[string]any)
		switch other := got[key].(type) {
		case map[string]any:
			if !isObject || !contains(other, inner) {
				return false
			}
		default:
			if isObject || other != value {
				return false
			}
		}
	}
	return true
}

// A search the photo library does not answer in time is search_unavailable
// at once, final, and not tried again (#887 12e: the model's call holds the
// planning instance's VideoCut tools).
func TestASlowSearchIsUnavailableAndNotTriedAgain(t *testing.T) {
	app.ShortenAssistantSearch(t, 50*time.Millisecond)
	e := newSearchEnv(t)
	e.search.hang()
	started := time.Now()
	result, reply, id := e.ask(nil)
	if result.Status != domain.ToolStatusUnavailable || !result.Final || reply.Kind != domain.AssistantSearchUnavailable {
		t.Fatalf("%+v %+v", result, reply)
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("took %s", took)
	}
	if e.search.asked != 1 {
		t.Fatalf("searched %d times", e.search.asked)
	}
	if problem := e.store.Text(t, "SELECT error FROM assistant_messages WHERE id = ?", id); problem == "" {
		t.Fatal("why is not kept")
	}
}

// The sample's videos have no search data yet (after #852 G7, the user's
// decision of 12-05): a search on it is search_unavailable, why kept.
func TestTheSampleCannotBeSearchedYet(t *testing.T) {
	e := newSearchEnv(t)
	round, err := e.store.RegisterRound(t.Context(), "user:alice", app.VenusSampleID, "找一段有鲸鱼的", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(map[string]string{"token": round.Token, "query": "鲸鱼"})
	result, err := e.store.CallAssistantTool(t.Context(), "user:alice", "find_shots", encoded)
	if err != nil || result.Status != domain.ToolStatusUnavailable || !result.Final {
		t.Fatalf("%+v, %v", result, err)
	}
	if problem := e.store.Text(t, "SELECT error FROM assistant_messages WHERE id = ?", round.MessageID); problem != "the sample's videos have no search data yet" {
		t.Fatalf("kept %q", problem)
	}
	// Searching still works for the member's own projects.
	if !e.store.AssistantStatus(t.Context()).Search {
		t.Fatal("the sample turned searching off")
	}
}

// The refinement panel's search waits for models that are starting past what a
// round of the assistant can wait, though not without end.
func TestTheRefinementSearchWaitsForTheModelsToStart(t *testing.T) {
	app.ShortenAssistantSearch(t, 20*time.Millisecond)
	e := newSearchEnv(t)
	ctx := t.Context()
	e.search.set(hot(e.assets, 4), nil)
	e.search.takes = 200 * time.Millisecond
	reply, err := e.store.SearchVenusCandidates(ctx, alice, e.project, "鲸鱼", new(2))
	if err != nil || reply.Kind == domain.AssistantSearchUnavailable {
		t.Fatalf("the panel's search: %+v, %v", reply, err)
	}
	if _, reply, _ := e.ask(new(2)); reply.Kind != domain.AssistantSearchUnavailable {
		t.Fatalf("the assistant's search: %+v", reply)
	}
	app.ShortenRefineSearch(t, 20*time.Millisecond)
	reply, err = e.store.SearchVenusCandidates(ctx, alice, e.project, "鲸鱼", new(2))
	if err != nil || reply.Kind != domain.AssistantSearchUnavailable {
		t.Fatalf("past the panel's limit: %+v, %v", reply, err)
	}
}

// A film page starts its search ahead through its own project's grant; a
// project not the member's, or gone, and the sample start nothing.
func TestAFilmPageStartsItsSearchAhead(t *testing.T) {
	e := newSearchEnv(t)
	ctx := t.Context()
	e.store.KeepSearchWarm(ctx, "user:bob", e.project)
	e.store.KeepSearchWarm(ctx, alice, "venus:NOSUCHPROJECT")
	e.store.KeepSearchWarm(ctx, alice, app.VenusSampleID)
	if n := e.store.SearchHeld(); n != "" {
		t.Fatalf("kept ready through %q", n)
	}
	e.store.KeepSearchWarm(ctx, alice, e.project)
	grant := e.store.Text(t, "SELECT grant_id FROM venus_projects WHERE id = ?", e.project)
	if grant == "" || e.store.SearchHeld() != grant {
		t.Fatalf("kept ready through %q, want %q", e.store.SearchHeld(), grant)
	}
	// Closing the store ends the round and waits for it.
	if err := e.store.Close(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(e.lib.prepared, []string{grant}) {
		t.Fatalf("started through %v", e.lib.prepared)
	}
}

// preparedRetrieval keeps the documents prepared, by request, and those of
// the last search.
type preparedRetrieval struct {
	compute
	mu       sync.Mutex
	prepared [][]videocutcompute.SearchDocument
	searched []videocutcompute.SearchDocument
}

func (p *preparedRetrieval) PrepareRetrieval(_ context.Context, documents []videocutcompute.SearchDocument) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.prepared = append(p.prepared, documents)
	return nil
}

func (p *preparedRetrieval) Retrieve(ctx context.Context, request videocutcompute.RetrievalRequest) ([]videocutcompute.SearchMatch, error) {
	p.mu.Lock()
	p.searched = request.Documents
	p.mu.Unlock()
	return p.compute.Retrieve(ctx, request)
}

// searchedWords are documents without what a search adds to their words.
func searchedWords(documents []videocutcompute.SearchDocument) []videocutcompute.SearchDocument {
	var out []videocutcompute.SearchDocument
	for _, d := range documents {
		if !d.Undescribed {
			out = append(out, videocutcompute.SearchDocument{Scene: d.Scene, Summary: d.Summary, What: d.What})
		}
	}
	return out
}

// What is prepared of a film shown is what its search then compares, word for
// word, given a little at a time; not what is not described yet, nor of a
// video that is gone.
func TestAFilmsDescriptionsArePreparedAsItsSearchReadsThem(t *testing.T) {
	worker, search := &preparedRetrieval{}, &assistantSearch{}
	e := newVenusJobEnvSearching(t, &planner{}, worker, search)
	var names []string
	for i := range 15 {
		names = append(names, fmt.Sprintf("%d.mov", i))
	}
	e.write(photos.AnalysisQueued, names...)
	e.lib.described = func(asset string, analysis *photos.GrantAnalysis) {
		for i := range analysis.Descriptions {
			analysis.Descriptions[i].Description = json.RawMessage(fmt.Sprintf(
				`{"scene":"海边","summary":%q,"beats":[{"frames":[1,1],"what":"远处"},{"frames":[2,2],"what":"近处"}]}`, fmt.Sprint(asset, i)))
		}
	}
	project := e.generating("k", names...)
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	ctx := t.Context()
	prepare := func() []videocutcompute.SearchDocument {
		t.Helper()
		worker.prepared = nil
		if err := e.store.PrepareFilm(ctx, alice, project.ID); err != nil {
			t.Fatal(err)
		}
		return slices.Concat(worker.prepared...)
	}
	if got := prepare(); len(got) != 0 {
		t.Fatalf("prepared %d before they are described", len(got))
	}
	e.write(photos.AnalysisDone, names...)
	e.write(photos.AnalysisQueued, names[0])
	e.lib.set(func() {
		gone := e.lib.videos["asset:k:"+names[1]]
		gone.trashed = true
		e.lib.videos["asset:k:"+names[1]] = gone
	})
	got := prepare()
	// Thirteen videos of two cards of two beats, 48 to a request.
	if len(got) != 52 || len(worker.prepared) != 2 || len(worker.prepared[0]) != 48 {
		t.Fatalf("prepared %d in %d requests", len(got), len(worker.prepared))
	}
	search.set(hot([]string{"asset:k:" + names[2]}, 4), nil)
	if _, err := e.store.SearchVenusCandidates(ctx, alice, project.ID, "鲸鱼", new(1)); err != nil {
		t.Fatal(err)
	}
	if want := searchedWords(worker.searched); !slices.Equal(got, want) {
		t.Fatalf("prepared %v, the search compares %v", got, want)
	}
	// Another member's request prepares nothing of it.
	worker.prepared = nil
	if err := e.store.PrepareFilm(ctx, "user:bob", project.ID); err != nil || len(worker.prepared) != 0 {
		t.Fatalf("for another member: %v, %v", worker.prepared, err)
	}
}

func TestSearchVenusCandidates(t *testing.T) {
	worker := &preparedRetrieval{}
	e := newSearchEnvWithWorker(t, worker)
	ctx := t.Context()
	timeline, err := e.store.VenusTimeline(ctx, "user:alice", e.project)
	if err != nil {
		t.Fatal(err)
	}
	e.search.set(hot(e.assets, 4), nil)
	if _, err := e.store.SearchVenusCandidates(ctx, "user:bob", e.project, "鲸鱼", new(2)); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not the owner: %v", err)
	}
	if _, err := e.store.SearchVenusCandidates(ctx, "user:alice", e.project, "鲸鱼", nil); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("no slot: %v", err)
	}
	// Occupy the other video's matching window under another beat ID.
	e.film(func(film *domain.VenusTimeline) {
		for _, asset := range e.assets {
			if asset != film.Shots[1].AssetID {
				film.Shots[0].AssetID = asset
				film.Shots[0].From, film.Shots[0].To = 8, 10
			}
		}
	})
	repeated, err := e.store.SearchVenusCandidates(ctx, "user:alice", e.project, "鲸鱼", new(2))
	if err != nil || repeated.Kind != domain.AssistantResults || repeated.Group == nil || len(repeated.Group.Items) != 1 {
		t.Fatalf("the only match can still be reused: %+v, %v", repeated, err)
	}
	// Free the other asset's windows for replacement.
	e.film(func(film *domain.VenusTimeline) {
		for i := range film.Shots {
			film.Shots[i].AssetID = timeline.Shots[1].AssetID
		}
	})
	reply, err := e.store.SearchVenusCandidates(ctx, "user:alice", e.project, "鲸鱼", new(2))
	if err != nil || reply.Kind != domain.AssistantResults || reply.Group == nil || len(reply.Group.Items) != 1 {
		t.Fatalf("search: %+v, %v", reply, err)
	}
	first := reply.Group.Items[0]
	both := len(worker.searched) // the beats of the two videos, alike in number
	if first.AssetID == timeline.Shots[1].AssetID || e.store.Count(t, "SELECT result_count FROM assistant_messages WHERE id = ?", reply.ID) != 1 {
		t.Fatalf("unexpected hit or record: %+v", reply)
	}
	edit := domain.VenusEdit{Kind: domain.VenusReplace, Slot: 2, Beat: first.Beat, At: first.At, From: &first.From}
	// A stale hit can remain in the browser after the source duration changes.
	e.lib.set(func() {
		v := e.lib.videos[first.AssetID]
		v.seconds = 3
		e.lib.videos[first.AssetID] = v
	})
	if _, err := e.store.EditVenusTimeline(ctx, alice, e.project, timeline.Revision, edit); !errors.Is(err, domain.ErrEditRefused) {
		t.Fatalf("expired hit accepted: %v", err)
	}
	// Nor are its words compared, only the other video's: its beats may no
	// longer be where they were.
	refreshed, err := e.store.SearchVenusCandidates(ctx, alice, e.project, "鲸鱼", new(2))
	if err != nil || refreshed.Kind != domain.AssistantNoneFound || both == 0 || len(worker.searched) != both/2 {
		t.Fatalf("stale hit returned again: %+v, %v; compared %d of %d beats", refreshed, err, len(worker.searched), both)
	}
	e.lib.set(func() {
		v := e.lib.videos[first.AssetID]
		v.seconds = 10
		e.lib.videos[first.AssetID] = v
	})
	edited, err := e.store.EditVenusTimeline(ctx, "user:alice", e.project, timeline.Revision, edit)
	if err != nil || edited.Shots[1].AssetID != first.AssetID || edited.Shots[1].From != first.From {
		t.Fatalf("replace: %+v, %v", edited, err)
	}
	if _, err := e.store.EditVenusTimeline(ctx, "user:alice", e.project, timeline.Revision, edit); !errors.Is(err, domain.ErrTimelineConflict) {
		t.Fatalf("stale replacement: %v", err)
	}
}
