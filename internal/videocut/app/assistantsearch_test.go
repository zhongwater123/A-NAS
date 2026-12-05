package app_test

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// assistantSearch stands in for the photo library's window search: each text
// finds hits, as a test sets them, or fails with err.
type assistantSearch struct {
	mu   sync.Mutex
	hits []photos.WindowMatch
	err  error
}

func (s *assistantSearch) set(hits []photos.WindowMatch, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hits, s.err = hits, err
}

func (s *assistantSearch) SearchWindows(_ context.Context, _ string, texts []string, _ int) ([][]photos.WindowMatch, error) {
	s.mu.Lock()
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
	search := &assistantSearch{}
	e := &searchEnv{uploadEnv: newVenusJobEnvSearching(t, &planner{}, &compute{}, search), search: search}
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
	ended, err := e.store.EndAssistantRound(ctx, "user:alice", round.Token, true, "")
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
