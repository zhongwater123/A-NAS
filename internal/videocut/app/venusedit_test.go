package app_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// madeFilm generates a film of four videos and gives each slot n
// candidates of its own, beats no catalog has (#852 G5 makes the real ones):
// x<slot>/<k>, each from its own video of 20 seconds, 4 to 6.
func madeFilm(t *testing.T, e *uploadEnv, n int) (string, domain.VenusTimeline) {
	t.Helper()
	project := e.generating("k1", "a.mov", "b.mov", "c.mov", "d.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	var kept domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", project.ID)), &kept); err != nil {
		t.Fatal(err)
	}
	for i := range kept.Candidates {
		kept.Candidates[i] = nil
		for k := 1; k <= n; k++ {
			beat := fmt.Sprintf("x%d/%d", i+1, k)
			kept.Candidates[i] = append(kept.Candidates[i], domain.VenusShot{Beat: beat, AssetID: "asset:" + beat,
				SourceDuration: 20, From: 4, To: 6, Speed: 1})
		}
	}
	encoded, err := json.Marshal(kept)
	if err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "UPDATE venus_timelines SET timeline_json = ? WHERE project_id = ?", string(encoded), project.ID)
	return project.ID, kept
}

const alice = "user:alice"

// 撤销只有一步、重做与刷新 (M6-5): a replace, undone, puts the shot and its
// candidates back; undone again there is nothing; redone it is replaced
// again; a read after says the same, with nothing to redo.
func TestAVenusEditIsUndoneAndRedoneOnce(t *testing.T) {
	e := newVenusJobEnv(t)
	id, kept := madeFilm(t, e, 2)
	// This fixture's synthetic candidate is now checked through the grant.
	grantCandidate(t, e, id, kept.Candidates[0][1])
	ctx := t.Context()
	before, err := e.store.VenusCandidates(ctx, alice, id, 1, false)
	if err != nil || len(before.Items) != 2 || before.Items[0].Beat != "x1/1" {
		t.Fatalf("candidates %+v %v", before, err)
	}
	replaced, err := e.store.EditVenusTimeline(ctx, alice, id, 1, domain.VenusEdit{Kind: domain.VenusReplace, Slot: 1, Beat: "x1/2"})
	if err != nil {
		t.Fatal(err)
	}
	if replaced.Revision != 2 || !replaced.CanUndo || replaced.CanRedo || !slices.Equal(replaced.ChangedSlots, []int{1}) ||
		replaced.Shots[0].Beat != "x1/2" || !replaced.Shots[0].Anchor {
		t.Fatalf("replaced %+v", replaced)
	}
	after, _ := e.store.VenusCandidates(ctx, alice, id, 1, false)
	if after.Items[0].Beat != kept.Shots[0].Beat {
		t.Fatalf("the beat taken out does not lead: %+v", after.Items)
	}
	undone, err := e.store.UndoVenusTimeline(ctx, alice, id, 2)
	if err != nil {
		t.Fatal(err)
	}
	if undone.Revision != 3 || undone.CanUndo || !undone.CanRedo || !reflect.DeepEqual(undone.Shots[0], kept.Answer(false, false).Shots[0]) || !slices.Equal(undone.ChangedSlots, []int{1}) {
		t.Fatalf("undone %+v", undone)
	}
	if again, _ := e.store.VenusCandidates(ctx, alice, id, 1, false); !slices.Equal(again.Items, before.Items) {
		t.Fatalf("candidates after undo %+v", again.Items)
	}
	if _, err := e.store.UndoVenusTimeline(ctx, alice, id, 3); !errors.Is(err, domain.ErrNothingToUndo) {
		t.Fatalf("a second undo: %v", err)
	}
	redone, err := e.store.RedoVenusTimeline(ctx, alice, id, 3)
	if err != nil || redone.Revision != 4 || redone.Shots[0].Beat != "x1/2" || !redone.CanUndo || redone.CanRedo {
		t.Fatalf("redone %+v %v", redone, err)
	}
	if _, err := e.store.RedoVenusTimeline(ctx, alice, id, 4); !errors.Is(err, domain.ErrNothingToRedo) {
		t.Fatalf("a second redo: %v", err)
	}
	read, err := e.store.VenusTimeline(ctx, alice, id)
	if err != nil || read.Revision != 4 || read.Shots[0].Beat != "x1/2" || !read.CanUndo || read.CanRedo || read.ChangedSlots != nil {
		t.Fatalf("read %+v %v", read, err)
	}
	// The JSON's revision is written as the table's.
	var stored domain.VenusTimeline
	_ = json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", id)), &stored)
	if stored.Revision != 4 {
		t.Fatalf("the JSON says revision %d", stored.Revision)
	}
	// Undone and edited anew, there is nothing to redo.
	if _, err := e.store.UndoVenusTimeline(ctx, alice, id, 4); err != nil {
		t.Fatal(err)
	}
	edited, err := e.store.EditVenusTimeline(ctx, alice, id, 5, domain.VenusEdit{Kind: domain.VenusRemove, Slot: 2})
	if err != nil || edited.CanRedo || !edited.CanUndo {
		t.Fatalf("edited after an undo %+v %v", edited, err)
	}
}

// 删除直到候选用尽 (M7-3), undo of a remove giving the candidate back and the
// removed beat off the blacklist.
func TestVenusRemoveUntilNoCandidateIsLeft(t *testing.T) {
	e := newVenusJobEnv(t)
	id, kept := madeFilm(t, e, 2)
	ctx := t.Context()
	revision := 1
	for range 2 {
		answer, err := e.store.EditVenusTimeline(ctx, alice, id, revision, domain.VenusEdit{Kind: domain.VenusRemove, Slot: 1})
		if err != nil {
			t.Fatal(err)
		}
		revision = answer.Revision
		if !answer.Shots[0].Anchor || answer.Duration != kept.Duration {
			t.Fatalf("removed %+v", answer.Shots[0])
		}
	}
	_, err := e.store.EditVenusTimeline(ctx, alice, id, revision, domain.VenusEdit{Kind: domain.VenusRemove, Slot: 1})
	var refusal *domain.VenusRefusal
	if !errors.As(err, &refusal) || refusal.Reason != domain.VenusNoCandidate {
		t.Fatalf("a third remove: %v", err)
	}
	undone, err := e.store.UndoVenusTimeline(ctx, alice, id, revision)
	if err != nil {
		t.Fatal(err)
	}
	if list, _ := e.store.VenusCandidates(ctx, alice, id, 1, false); len(list.Items) != 1 || list.Items[0].Beat != "x1/2" || undone.Shots[0].Beat != "x1/1" {
		t.Fatalf("after undo: shot %s, candidates %+v", undone.Shots[0].Beat, list.Items)
	}
}

// Two tabs edit the same revision at once: one is kept, the other is a
// conflict and changes nothing.
func TestTwoVenusEditsOnOneRevision(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 2)
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for k := range 2 {
		wg.Go(func() {
			_, errs[k] = e.store.EditVenusTimeline(t.Context(), alice, id, 1, domain.VenusEdit{Kind: domain.VenusRemove, Slot: k + 1})
		})
	}
	wg.Wait()
	if (errs[0] == nil) == (errs[1] == nil) {
		t.Fatalf("errors %v", errs)
	}
	for _, err := range errs {
		if err != nil && !errors.Is(err, domain.ErrTimelineConflict) {
			t.Fatalf("the other: %v", err)
		}
	}
	if read, _ := e.store.VenusTimeline(t.Context(), alice, id); read.Revision != 2 {
		t.Fatalf("revision %d", read.Revision)
	}
}

// Once made, a film has a length before any export, as its timeline plays,
// in the list and the project alike: the start page's card says it, not
// 0:00 (VideoCutFilm, #842). There is no file to download until exported.
func TestAMadeFilmHasItsLengthBeforeAnyExport(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k1", "a.mov", "b.mov", "c.mov", "d.mov")
	if got := e.project("user:alice", project.ID); got.Film != nil {
		t.Fatalf("a film while generating: %+v", got.Film)
	}
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	timeline := e.timelineOf(project.ID)
	got := e.project("user:alice", project.ID)
	if got.Film == nil || got.Film.Duration != timeline.Duration || timeline.Duration <= 0 || got.Film.ExportedAt != nil || got.Film.Size != nil {
		t.Fatalf("made: %+v, timeline %.3f s", got.Film, timeline.Duration)
	}
	items, err := e.store.VenusProjects(t.Context(), "user:alice")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.ID == project.ID && (item.Film == nil || item.Film.Duration != timeline.Duration || item.Film.ExportedAt != nil) {
			t.Fatalf("listed: %+v", item.Film)
		}
	}
	if _, err := e.store.OpenVenusFilm(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("a film to download before any export: %v", err)
	}
}

// Exporting reads only; an edit of an exported film takes it back to ready
// (M9-1, M9-2). Another member, and the sample, cannot edit.
func TestVenusEditsAndTheProjectState(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 2)
	ctx := t.Context()
	remove := domain.VenusEdit{Kind: domain.VenusRemove, Slot: 1}
	e.store.Exec(t, "UPDATE venus_projects SET state = 'exporting' WHERE id = ?", id)
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 1, remove); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("exporting: %v", err)
	}
	if _, err := e.store.UndoVenusTimeline(ctx, alice, id, 1); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("undo while exporting: %v", err)
	}
	if _, err := e.store.VenusCandidates(ctx, alice, id, 1, false); err != nil {
		t.Fatalf("candidates while exporting: %v", err)
	}
	e.store.Exec(t, "UPDATE venus_projects SET state = 'exported', exported_at = '2026-12-05T02:00:00Z', film_size = 9, film_duration = 4 WHERE id = ?", id)
	if film := e.project(alice, id).Film; film == nil {
		t.Fatal("exported without a film")
	}
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 1, remove); err != nil {
		t.Fatal(err)
	}
	// Its film is no longer the timeline's: none to download (M9-1, 12-05),
	// the film's length alone, as its timeline plays now (#842).
	if got := e.project(alice, id); got.State != domain.VenusReady || got.Film == nil || got.Film.ExportedAt != nil || got.Film.Size != nil ||
		got.Film.Duration == 4 {
		t.Fatalf("after editing an exported film: %s %+v", got.State, got.Film)
	}
	if _, err := e.store.OpenVenusFilm(ctx, alice, id); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("the film after an edit: %v", err)
	}
	if _, err := e.store.EditVenusTimeline(ctx, "user:bob", id, 2, remove); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob: %v", err)
	}
	if _, err := e.store.EditVenusTimeline(ctx, alice, app.VenusSampleID, 1, remove); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("the sample: %v", err)
	}
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 2, domain.VenusEdit{Kind: "trim", Slot: 1}); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("an unknown kind: %v", err)
	}
}

// A search's hit and a video put in are found in what generating read: the
// hit taken around the frame, the video from its middle (M7-4, M8-2).
func TestVenusReplaceAndPlaceFindTheProjectsVideos(t *testing.T) {
	e := newVenusJobEnv(t)
	// Provide spare clips for the full-song timeline, including the intro.
	project := e.generating("k1", "a.mov", "b.mov", "c.mov", "d.mov", "e.mov", "f.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	id, kept := project.ID, e.timelineOf(project.ID)
	ctx := t.Context()
	var catalog struct {
		Cards   map[string]videocutcompute.CatalogCard `json:"cards"`
		Catalog []string                               `json:"catalog"`
	}
	if err := json.Unmarshal([]byte(e.stepResult(id, "catalog")), &catalog); err != nil {
		t.Fatal(err)
	}
	film := map[string]bool{}
	for _, shot := range kept.Shots {
		film[shot.Beat] = true
	}
	var free string
	for _, card := range catalog.Catalog {
		for n := range catalog.Cards[card].Times {
			if beat := domain.BeatID(card, n+1); !film[beat] && free == "" {
				free = beat
			}
		}
	}
	if free == "" {
		t.Fatal("every beat of the catalog is in the film")
	}
	card, _, _ := domain.SplitBeat(free)
	video := catalog.Cards[card].Video
	at := 1.0
	hit, err := e.store.EditVenusTimeline(ctx, alice, id, 1, domain.VenusEdit{Kind: domain.VenusReplace, Slot: 2, Beat: free, At: &at})
	if err != nil {
		t.Fatal(err)
	}
	shot := hit.Shots[1]
	length := shot.End - shot.Start
	if shot.Beat != free || shot.AssetID != video || !shot.Anchor || (shot.Speed == 1 && math.Abs(shot.From-max(at-length/2, 0)) > 0.002) {
		t.Fatalf("the hit %+v", shot)
	}
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 2, domain.VenusEdit{Kind: domain.VenusReplace, Slot: 3, Beat: "nowhere/1"}); err == nil {
		t.Fatal("a beat no card has was put in")
	}
	// Each video of the project, put in a slot, plays from its middle or is
	// refused as already in the film.
	revision, placed := 2, 0
	for _, asset := range videosOf(catalog.Cards) {
		answer, err := e.store.EditVenusTimeline(ctx, alice, id, revision, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: asset})
		var refusal *domain.VenusRefusal
		if errors.As(err, &refusal) && refusal.Reason == domain.VenusBeatInFilm {
			continue
		}
		if err != nil {
			t.Fatalf("place %s: %v", asset, err)
		}
		revision, placed = answer.Revision, placed+1
		s := answer.Shots[0]
		if s.AssetID != asset || !s.Anchor || (s.Speed == 1 && math.Abs((s.From+s.To)/2-s.SourceDuration/2) > 0.002 && s.From > 0 && s.To < s.SourceDuration) {
			t.Fatalf("placed %+v", s)
		}
	}
	if placed == 0 {
		t.Fatal("no video could be put in")
	}
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, revision, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: "asset:none"}); err == nil {
		t.Fatal("a video not the project's was put in")
	}
	assets, err := e.store.VenusProjectAssets(ctx, alice, id)
	if err != nil || len(assets) != 6 {
		t.Fatalf("assets %+v %v", assets, err)
	}
}

func videosOf(cards map[string]videocutcompute.CatalogCard) []string {
	var videos []string
	for _, card := range cards {
		if !slices.Contains(videos, card.Video) {
			videos = append(videos, card.Video)
		}
	}
	slices.Sort(videos)
	return videos
}

// 换序 (M6-3) on the film made, then undone in one step: every shot,
// candidate and part name is back.
func TestVenusReorderIsUndoneInOneStep(t *testing.T) {
	e := newVenusJobEnv(t)
	id, kept := madeFilm(t, e, 1)
	if len(kept.Parts) < 2 {
		t.Skip("the film has one part")
	}
	ctx := t.Context()
	from := 1.0
	moved, err := e.store.EditVenusTimeline(ctx, alice, id, 1, domain.VenusEdit{Kind: domain.VenusReorderParts, From: &from, To: 2})
	if err != nil {
		t.Fatal(err)
	}
	if moved.Parts[0].Label != kept.Parts[1].Label || moved.Duration != kept.Duration || len(moved.Shots) != len(kept.Shots) {
		t.Fatalf("moved %+v", moved.Parts)
	}
	undone, err := e.store.UndoVenusTimeline(ctx, alice, id, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(undone.Shots, kept.Answer(false, false).Shots) || undone.Parts[0].Label != kept.Parts[0].Label {
		t.Fatal("undo did not put the parts back")
	}
	for slot := 1; slot <= len(kept.Shots); slot++ {
		if list, _ := e.store.VenusCandidates(ctx, alice, id, slot, false); len(list.Items) != 1 || list.Items[0].Beat != fmt.Sprintf("x%d/1", slot) {
			t.Fatalf("slot %d's candidates %+v", slot, list.Items)
		}
	}
}

// The photo stand-in gives every asset the same five orthogonal windows, so
// that a shot is most like the same moment of the other videos: of its
// opening, their openings, and once replaced by an ending, their endings.
// Without the library's vectors the planning's own order shows.
func TestVenusReplacementRecommendations(t *testing.T) {
	e := newVenusJobEnv(t)
	id, film := madeFilm(t, e, 0)
	ctx := t.Context()
	assets, err := e.store.VenusProjectAssets(ctx, alice, id)
	if err != nil || len(assets) != 4 {
		t.Fatalf("assets: %+v, %v", assets, err)
	}
	for i := range film.Shots {
		film.Shots[i].AssetID, film.Shots[i].Beat = assets[3].AssetID, "elsewhere"
	}
	film.Good = nil
	shot := &film.Shots[0]
	film.Refinement = nil // The synthetic film no longer uses the generated beats.
	shot.AssetID, shot.Beat = assets[0].AssetID, "opening"
	shot.Start, shot.End, shot.From, shot.To, shot.Speed, shot.SourceDuration = 0, 2, 0, 2, 1, 10
	film.Candidates[0] = []domain.VenusShot{
		{Beat: "new", AssetID: assets[1].AssetID, SourceDuration: 10, From: 8, To: 10, Speed: 1},
		{Beat: "similar", AssetID: assets[2].AssetID, SourceDuration: 10, From: 8, To: 10, Speed: 1},
	}
	encoded, err := json.Marshal(film)
	if err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "UPDATE venus_timelines SET timeline_json = ? WHERE project_id = ?", string(encoded), id)
	wantFirst := func(slot int, distinct bool, beat string) {
		t.Helper()
		got, err := e.store.VenusCandidates(ctx, alice, id, slot, distinct)
		wantCount := 2
		if distinct {
			wantCount = 3
		} // The neighbour is also a valid last resort.
		if err != nil || len(got.Items) != wantCount || !strings.HasSuffix(got.Items[0].Beat, beat) {
			t.Fatalf("first should be %s: %+v, %v", beat, got, err)
		}
	}
	const opening, ending = "-0/1", "-1/2"
	wantFirst(1, true, opening)
	replace := domain.VenusEdit{Kind: domain.VenusReplace, Slot: 1, Beat: "new", From: new(8.0)}
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 1, replace); err != nil {
		t.Fatal(err)
	}
	wantFirst(1, true, ending)
	wantFirst(1, false, "opening")
	if _, err := e.store.UndoVenusTimeline(ctx, alice, id, 2); err != nil {
		t.Fatal(err)
	}
	wantFirst(1, true, opening)
	if _, err := e.store.RedoVenusTimeline(ctx, alice, id, 3); err != nil {
		t.Fatal(err)
	}
	wantFirst(1, true, ending)
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 4, domain.VenusEdit{Kind: domain.VenusSetInPoint, Slot: 1, From: new(0.0)}); err != nil {
		t.Fatal(err)
	}
	wantFirst(1, true, opening)
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 5, domain.VenusEdit{Kind: domain.VenusMoveShot, Slot: 1, To: 2}); err != nil {
		t.Fatal(err)
	}
	wantFirst(2, true, opening)
	e.lib.set(func() { e.lib.analysisFault = errors.New("library offline") })
	wantFirst(2, true, opening) // read before
	e.store.ForgetMeans()
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 6, domain.VenusEdit{Kind: domain.VenusReplace, Slot: 2, Beat: "opening", From: new(0.0)}); err != nil {
		t.Fatal(err)
	}
	wantFirst(2, true, "new")
}

func grantCandidate(t *testing.T, e *uploadEnv, id string, c domain.VenusShot) {
	t.Helper()
	e.lib.add(c.AssetID, alice, "object:"+c.AssetID, 1)
	e.lib.set(func() {
		v := e.lib.videos[c.AssetID]
		v.seconds = c.SourceDuration
		e.lib.videos[c.AssetID] = v
	})
	if _, err := e.addCut(id, "add-"+c.AssetID, c.AssetID); err != nil {
		t.Fatal(err)
	}
}

// Footage analysed again since the film was made has no window to compare by:
// choosing a shot then reads that shot's own video, not every other as well.
func TestAShotAnalysedAgainReadsNoOtherVideo(t *testing.T) {
	e := newVenusJobEnv(t)
	id, film := madeFilm(t, e, 2)
	for _, c := range film.Candidates[0] {
		grantCandidate(t, e, id, c)
	}
	var read []string
	choose := func(identity string) []string {
		t.Helper()
		e.store.ForgetMeans()
		e.lib.set(func() {
			read = nil
			e.lib.described = func(asset string, analysis *photos.GrantAnalysis) {
				read, analysis.Identity = append(read, asset), identity
			}
		})
		if _, err := e.store.VenusCandidates(t.Context(), alice, id, 1, true); err != nil {
			t.Fatal(err)
		}
		e.lib.set(func() { e.lib.described = nil })
		return read
	}
	if got := choose("model|win"); len(got) < 2 {
		t.Fatalf("the same windows: read %q", got)
	}
	if got := choose("model|win/v2"); !slices.Equal(got, []string{film.Shots[0].AssetID}) {
		t.Fatalf("analysed again: read %q, want only %s", got, film.Shots[0].AssetID)
	}
}

func TestVenusRefusesExpiredFootage(t *testing.T) {
	e := newVenusJobEnv(t)
	ctx := t.Context()
	id, film := madeFilm(t, e, 2)
	for _, c := range film.Candidates[0] {
		grantCandidate(t, e, id, c)
	}
	c := film.Candidates[0][0]
	edit := domain.VenusEdit{Kind: domain.VenusReplace, Slot: 1, Beat: c.Beat, From: &c.From}
	check := func(edit domain.VenusEdit) {
		t.Helper()
		_, err := e.store.EditVenusTimeline(ctx, alice, id, film.Revision, edit)
		if !errors.Is(err, domain.ErrEditRefused) {
			t.Fatalf("edit %+v: %v", edit, err)
		}
	}
	e.lib.trash(c.AssetID)
	check(edit)
	edit.From = nil
	check(edit)
	// Neither the planning's candidates, where how alike pictures are is not
	// known, nor those most like the shot are of a video in the trash.
	e.store.ForgetMeans()
	e.lib.set(func() { e.lib.analysisFault = errors.New("library offline") })
	list, err := e.store.VenusCandidates(ctx, alice, id, 1, true)
	if err != nil || !slices.ContainsFunc(list.Items, func(item domain.VenusCandidate) bool { return item.Beat == film.Candidates[0][1].Beat }) ||
		slices.ContainsFunc(list.Items, func(item domain.VenusCandidate) bool {
			return item.AssetID == c.AssetID || item.AssetID == film.Shots[0].AssetID
		}) {
		t.Fatalf("after trash: %+v, %v", list, err)
	}
	e.lib.set(func() { e.lib.analysisFault = nil })
	alike := func() int {
		t.Helper()
		list, err := e.store.VenusCandidates(ctx, alice, id, 1, true)
		if err != nil || slices.ContainsFunc(list.Items, func(item domain.VenusCandidate) bool { return item.AssetID == film.Shots[0].AssetID }) {
			t.Fatalf("alike: %+v, %v", list, err)
		}
		return len(list.Items)
	}
	was := alike()
	e.lib.trash("asset:k1:d.mov")
	if now := alike(); was != 3 || now != 2 {
		t.Fatalf("%d candidates, %d with one in the trash", was, now)
	}
	e.lib.add(c.AssetID, alice, "replaced", 1)
	e.lib.set(func() {
		v := e.lib.videos[c.AssetID]
		v.seconds = c.SourceDuration
		e.lib.videos[c.AssetID] = v
	})
	check(edit)
	e.lib.add(c.AssetID, alice, "object:"+c.AssetID, 1) // 10 s now, originally 20
	check(edit)
	e.lib.trash(film.Shots[0].AssetID)
	check(domain.VenusEdit{Kind: domain.VenusSetInPoint, Slot: 1, From: new(0.0)})
	edit.Beat = film.Candidates[0][1].Beat
	e.lib.set(func() { e.lib.down = true })
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, film.Revision, edit); !errors.Is(err, domain.ErrPhotosUnavailable) {
		t.Fatalf("unable to check grant: %v", err)
	}
	e.lib.set(func() { e.lib.down = false })
	e.lib.forget(id)
	check(edit)
	kept, err := e.store.VenusTimeline(ctx, alice, id)
	if err != nil || kept.Revision != film.Revision || kept.CanUndo || !reflect.DeepEqual(kept.Shots, film.Answer(false, false).Shots) {
		t.Fatalf("failed edit changed film: %+v, %v", kept, err)
	}
}

// A film centred on what the model saw keeps to it through the store: an
// edit takes the shot around its moment, undo and redo keep the centre, and
// neither the centre nor the moments are in what the film page reads.
func TestAFilmCentredOnWhatWasSeenIsEditedAroundIt(t *testing.T) {
	e := newVenusJobEnv(t)
	id, kept := madeFilm(t, e, 2)
	kept.Centre, kept.Good = domain.VenusCentreSeen, []string{"x1/1"}
	length := kept.Shots[0].End - kept.Shots[0].Start
	for i := range kept.Candidates {
		for k := range kept.Candidates[i] {
			// A window that does not last the slot, to be taken again.
			c := &kept.Candidates[i][k]
			c.From, c.To, c.Around = 4, 4.2, new(10.0)
		}
	}
	encoded, err := json.Marshal(kept)
	if err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "UPDATE venus_timelines SET timeline_json = ? WHERE project_id = ?", string(encoded), id)
	stored := func() (film domain.VenusTimeline) {
		t.Helper()
		if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", id)), &film); err != nil {
			t.Fatal(err)
		}
		return film
	}
	ctx := t.Context()
	removed, err := e.store.EditVenusTimeline(ctx, alice, id, 1, domain.VenusEdit{Kind: domain.VenusRemove, Slot: 1})
	if err != nil {
		t.Fatal(err)
	}
	if s := removed.Shots[0]; s.Beat != "x1/1" || math.Abs((s.From+s.To)/2-10) > 0.001 || math.Abs(s.To-s.From-length) > 0.001 {
		t.Fatalf("filled with %+v", s)
	}
	if page, _ := json.Marshal(removed); strings.Contains(string(page), "around") || strings.Contains(string(page), "centre") {
		t.Fatalf("the film page reads %s", page)
	}
	if film := stored(); film.Centre != domain.VenusCentreSeen || film.Shots[0].Around == nil || *film.Shots[0].Around != 10 {
		t.Fatalf("kept as %+v", film)
	}
	if _, err := e.store.UndoVenusTimeline(ctx, alice, id, 2); err != nil {
		t.Fatal(err)
	}
	if film := stored(); film.Centre != domain.VenusCentreSeen || !slices.Equal(film.Good, kept.Good) || film.Shots[0].Beat != kept.Shots[0].Beat {
		t.Fatalf("undone, kept as %+v", film)
	}
	redone, err := e.store.RedoVenusTimeline(ctx, alice, id, 3)
	if err != nil || !reflect.DeepEqual(redone.Shots[0], removed.Shots[0]) {
		t.Fatalf("redone %+v, %v", redone, err)
	}
}
