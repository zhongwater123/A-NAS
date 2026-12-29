package app_test

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// tagLibrary stands in for the photo library's search of windows as the tags
// use it: each phrase finds the windows found gives it, the k most alike
// first, among the videos asked about. Its search of a whole grant is the
// page's, which finds nothing.
type tagLibrary struct {
	mu    sync.Mutex
	found map[string][]photos.WindowMatch
	err   error
	gate  chan struct{} // while set, answers wait for it to be closed
	asks  int
	texts int // the page's own searches
}

func (l *tagLibrary) SearchWindows(_ context.Context, _ string, texts []string, _ int) ([][]photos.WindowMatch, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.texts++
	return make([][]photos.WindowMatch, len(texts)), nil
}

func (l *tagLibrary) SearchWindowsIn(ctx context.Context, _ string, texts []string, k int, assets []string) ([][]photos.WindowMatch, error) {
	l.mu.Lock()
	l.asks++
	gate := l.gate
	l.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.err != nil {
		return nil, l.err
	}
	out := make([][]photos.WindowMatch, len(texts))
	for i, text := range texts {
		for _, match := range l.found[text] {
			if slices.Contains(assets, match.AssetID) {
				out[i] = append(out[i], match)
			}
		}
		slices.SortStableFunc(out[i], func(a, b photos.WindowMatch) int { return cmp.Compare(b.Score, a.Score) })
		out[i] = out[i][:min(len(out[i]), k)]
	}
	return out, nil
}

func (l *tagLibrary) set(change func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	change()
}

func (l *tagLibrary) searched() (tags, texts int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.asks, l.texts
}

func asset(name string) string { return "asset:k:" + name + ".mov" }

// at is window n of each of the videos named, at score.
func at(n int, score float64, names ...string) []photos.WindowMatch {
	var out []photos.WindowMatch
	for _, name := range names {
		out = append(out, photos.WindowMatch{AssetID: asset(name), Window: n, Score: score})
	}
	return out
}

// tagsOf are the tags of project, read as a page does until they are made.
func (e *uploadEnv) tagsOf(project string) string {
	e.t.Helper()
	for range 5000 {
		tags, err := e.store.VenusTags(e.t.Context(), alice, project)
		if err != nil {
			e.t.Fatal(err)
		}
		if !tags.Pending {
			return shown(tags)
		}
		time.Sleep(2 * time.Millisecond)
	}
	e.t.Fatal("the tags are never made")
	return ""
}

func shown(tags domain.VenusFootageTags) string {
	var out []string
	for _, tag := range tags.Items {
		out = append(out, fmt.Sprintf("%s%d", tag.Name, tag.Count))
	}
	return strings.Join(out, " ")
}

// tagged are the videos tag offers slot, by name.
func (e *uploadEnv) tagged(project string, slot int, tag string) string {
	e.t.Helper()
	answer, err := e.store.VenusTagCandidates(e.t.Context(), alice, project, slot, tag)
	if err != nil {
		e.t.Fatal(err)
	}
	return videosNamed(answer.Items)
}

func videosNamed(items []domain.VenusCandidate) string {
	var out []string
	for _, item := range items {
		name := strings.TrimSuffix(strings.TrimPrefix(item.AssetID, "asset:k:"), ".mov")
		out = append(out, name)
	}
	return strings.Join(out, " ")
}

// play changes project's film to play the videos named alone, one a shot in
// turn.
func (e *uploadEnv) play(project string, names ...string) {
	e.t.Helper()
	film := e.timelineOf(project)
	for i := range film.Shots {
		film.Shots[i].AssetID = asset(names[i%len(names)])
		film.Shots[i].Beat = fmt.Sprintf("elsewhere/%d", i+1)
	}
	encoded, err := json.Marshal(film)
	if err != nil {
		e.t.Fatal(err)
	}
	e.store.Exec(e.t, "UPDATE venus_timelines SET timeline_json = ? WHERE project_id = ?", string(encoded), project)
}

// tagEnv is a film made of the videos named, whose library finds found.
func tagEnv(t *testing.T, found map[string][]photos.WindowMatch, names ...string) (*uploadEnv, *tagLibrary, string) {
	t.Helper()
	library := &tagLibrary{found: found}
	e := newVenusJobEnvSearching(t, &planner{}, &compute{}, library)
	files := make([]string, len(names))
	for i, name := range names {
		files[i] = name + ".mov"
	}
	project := e.generating("k", files...)
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	return e, library, project.ID
}

// The tags are made while the pictures are still to be scored, and are there
// when the film is: a page has them at once. 精选 goes by the scores, a
// repeat is in no tag, and what is counted and offered follows the film.
func TestTheTagsAreMadeWhileTheFilmIs(t *testing.T) {
	library := &tagLibrary{found: map[string][]photos.WindowMatch{
		"虾":  slices.Concat(at(2, .8, "a", "b", "c", "d"), at(3, .75, "e")), // second 5, the third beat
		"火锅": at(0, .72, "e"),
		"羊":  at(2, .70, "a", "b", "c", "d", "e"), // too little like it to pass
	}}
	e := newPictureEnvSearching(t, library)
	e.project = e.generating("k", "a.mov", "b.mov", "c.mov", "d.mov", "e.mov")
	e.sweepAfter(time.Second)
	e.round()
	for range 5000 {
		if e.store.Count(t, "SELECT COUNT(*) FROM venus_tags") == 1 {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if e.store.Count(t, "SELECT COUNT(*) FROM venus_tags") != 1 {
		t.Fatal("the tags wait for the scores")
	}
	if _, err := e.store.VenusTags(t.Context(), alice, e.project.ID); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("the tags of a film being made = %v", err)
	}
	request, _ := e.next(pictureModel)
	scores := map[string]float64{}
	for i, picture := range request.Pictures {
		scores[picture.ID] = []float64{8, 6, 6.5, 7}[i%4] + float64(i/4)/10 // the third beat of e the best of its kind
	}
	if status, reasons := e.answer(request.Key, pictureModel, map[string]any{"scores": scores}); status != "accepted" {
		t.Fatalf("the scores: %s %q", status, reasons)
	}
	request, _ = e.next(pictureModel)
	// The third beat of b shows what a's shows.
	groups := map[string]any{"groups": [][]string{{request.Pictures[2].ID, request.Pictures[6].ID}}}
	if status, reasons := e.answer(request.Key, pictureModel, groups); status != "accepted" {
		t.Fatalf("the groups: %s %q", status, reasons)
	}
	film, _ := e.film(pictureModel).pictured()
	if status, reasons := e.submit(film); status != "accepted" {
		t.Fatalf("the film: %s %q", status, reasons)
	}
	if made := e.finish(); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	e.play(e.project.ID, "a")
	asks, _ := library.searched()
	tags, err := e.store.VenusTags(t.Context(), alice, e.project.ID)
	if err != nil || tags.Pending || shown(tags) != "精选5 美食4" {
		t.Fatalf("tags = %+v, %v", tags, err)
	}
	if got := e.tagged(e.project.ID, 1, "美食"); got != "e d c" {
		t.Fatalf("美食 = %s", got)
	}
	if got := e.tagged(e.project.ID, 1, "精选"); got != "e d c b" {
		t.Fatalf("精选 = %s", got)
	}
	// Reading asks the library to search nothing again.
	if again, _ := library.searched(); again != asks {
		t.Fatalf("%d searches as the page read, %d before", again, asks)
	}
	// A video in the trash is counted no more; with two videos left that the
	// film does not use, 美食 does not show.
	e.lib.trash(asset("d"))
	if got := e.tagsOf(e.project.ID); got != "精选4" {
		t.Fatalf("d in the trash: %s", got)
	}
	if _, err := e.store.VenusTagCandidates(t.Context(), alice, e.project.ID, 1, "食物"); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("a synonym is no tag's name: %v", err)
	}
	if _, err := e.store.VenusTagCandidates(t.Context(), "user:bob", e.project.ID, 1, "美食"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob's: %v", err)
	}
	if err := e.store.DeleteVenusProject(t.Context(), alice, e.project.ID); err != nil {
		t.Fatal(err)
	}
	if left := e.store.Count(t, "SELECT COUNT(*) FROM venus_tags"); left != 0 {
		t.Fatalf("%d tags of the project deleted", left)
	}
}

// The film is made though the tags' search hangs, or fails. The page is told
// to ask again only while they are being made; a failure is tried again by a
// later opening, not by the page asking on.
func TestSlowOrFailedTagsHoldUpNoFilm(t *testing.T) {
	library := &tagLibrary{found: map[string][]photos.WindowMatch{"虾": at(2, .8, "a", "b", "c", "d")}, gate: make(chan struct{})}
	e := newVenusJobEnvSearching(t, &planner{}, &compute{}, library)
	project := e.generating("k", "a.mov", "b.mov", "c.mov", "d.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s", made.State)
	}
	e.play(project.ID, "a")
	tags, err := e.store.VenusTags(t.Context(), alice, project.ID)
	if err != nil || !tags.Pending || len(tags.Items) != 0 {
		t.Fatalf("while they are made: %+v, %v", tags, err)
	}
	library.set(func() {
		library.err = domain.ErrSearchUnavailable
		close(library.gate)
		library.gate = nil
	})
	if got := e.tagsOf(project.ID); got != "" {
		t.Fatalf("failed: %q", got)
	}
	asks, _ := library.searched()
	library.set(func() { library.err = nil })
	if got := e.tagsOf(project.ID); got != "" {
		t.Fatalf("a page asking on had them made: %q", got)
	}
	if again, _ := library.searched(); again != asks {
		t.Fatal("tried again at once")
	}
	e.clock.advance(time.Minute)
	if got := e.tagsOf(project.ID); got != "美食4" {
		t.Fatalf("a later opening: %q", got)
	}
	// Words of before, or footage read anew, make them again.
	e.store.Exec(t, "UPDATE venus_tags SET key = 'before'")
	library.set(func() { library.found["羊"] = at(0, .9, "a", "b", "c", "d") })
	if tags, err := e.store.VenusTags(t.Context(), alice, project.ID); err != nil || !tags.Pending {
		t.Fatalf("under other words: %+v, %v", tags, err)
	}
	if got := e.tagsOf(project.ID); got != "美食4 动物4" {
		t.Fatalf("made again: %q", got)
	}
}

// A long video that is all sea takes the 200 places a phrase has; the other
// videos have the tag all the same. The photo library is asked again about
// fewer videos at a time, and only about the phrase that was short.
func TestALongVideoLeavesNoOtherOutOfATag(t *testing.T) {
	found := map[string][]photos.WindowMatch{"海": at(0, .71, "a", "b", "c", "d"), "虾": at(2, .8, "a", "b", "c")}
	for range 250 {
		found["海"] = append(found["海"], at(1, .9, "long")...)
	}
	e, library, project := tagEnv(t, found, "a", "b", "long", "c", "d")
	e.play(project, "a")
	if got := e.tagsOf(project); got != "海5" {
		t.Fatalf("tags %q", got)
	}
	if got := e.tagged(project, 1, "海"); got != "long b c d" {
		t.Fatalf("海 = %s", got)
	}
	// All of them; then halves, down to the long video by itself.
	if asks, _ := library.searched(); asks < 3 || asks > 9 {
		t.Fatalf("asked %d times", asks)
	}
}

// Every place taken is every place taken, though one of the windows answered is
// none the film's analysis has: there may be more, and they are asked for.
func TestAWindowNotKnownTakesAPlaceToo(t *testing.T) {
	for _, c := range []struct {
		window int // the one that takes the places
		want   string
	}{{1, "海5"}, {98, "海4"}} {
		found := map[string][]photos.WindowMatch{"海": slices.Concat(at(0, .71, "a", "b", "c", "d"), at(99, .95, "long"))}
		for range 250 {
			found["海"] = append(found["海"], at(c.window, .9, "long")...)
		}
		e, _, project := tagEnv(t, found, "a", "b", "long", "c", "d")
		e.play(project, "a")
		if got := e.tagsOf(project); got != c.want {
			t.Errorf("window %d taking the places: %q, want %q", c.window, got, c.want)
		}
	}
}

// A video whose windows are being made is left out until a page opens the
// work once it has them.
func TestAVideoWithoutWindowsJoinsTheTagsLater(t *testing.T) {
	e, _, project := tagEnv(t, map[string][]photos.WindowMatch{"虾": at(2, .8, "a", "b", "c", "d", "e")}, "a", "b", "c", "d", "e")
	e.play(project, "a")
	e.lib.set(func() { e.lib.states[asset("e")] = photos.AnalysisQueued })
	e.store.Exec(t, "DELETE FROM venus_tags")
	if got := e.tagsOf(project); got != "美食4" {
		t.Fatalf("without e's windows: %q", got)
	}
	if again, err := e.store.VenusTags(t.Context(), alice, project); err != nil || again.Pending {
		t.Fatalf("made over and over: %+v, %v", again, err)
	}
	e.lib.set(func() { delete(e.lib.states, asset("e")) })
	if got := e.tagsOf(project); got != "美食5" {
		t.Fatalf("with e's windows: %q", got)
	}
}

// A video that was in the trash while the tags were made has them once it is
// back, though its windows were there all along.
func TestAVideoBackFromTheTrashJoinsTheTags(t *testing.T) {
	e, _, project := tagEnv(t, map[string][]photos.WindowMatch{"虾": at(2, .8, "a", "b", "c", "d", "e")}, "a", "b", "c", "d", "e")
	e.play(project, "a")
	e.lib.trash(asset("e"))
	e.store.Exec(t, "DELETE FROM venus_tags")
	if got := e.tagsOf(project); got != "美食4" {
		t.Fatalf("with e in the trash: %q", got)
	}
	e.lib.set(func() {
		v := e.lib.videos[asset("e")]
		v.trashed = false
		e.lib.videos[asset("e")] = v
	})
	if got := e.tagsOf(project); got != "美食5" {
		t.Fatalf("with e back: %q", got)
	}
}

// Making the tags again for a video that was left out may fail: those made
// before still show, for they are still true of the others.
func TestTagsMadeBeforeShowWhereMakingThemAgainFails(t *testing.T) {
	e, library, project := tagEnv(t, map[string][]photos.WindowMatch{"虾": at(2, .8, "a", "b", "c", "d", "e")}, "a", "b", "c", "d", "e")
	e.play(project, "a")
	e.lib.set(func() { e.lib.states[asset("e")] = photos.AnalysisQueued })
	e.store.Exec(t, "DELETE FROM venus_tags")
	if got := e.tagsOf(project); got != "美食4" {
		t.Fatalf("without e's windows: %q", got)
	}
	e.lib.set(func() { delete(e.lib.states, asset("e")) })
	library.set(func() { library.err = domain.ErrSearchUnavailable })
	if got := e.tagsOf(project); got != "美食4" {
		t.Fatalf("with the library's search down: %q", got)
	}
}

// Pages opened together have the tags made once; footage read anew meanwhile
// has them made again before they are said to be there.
func TestTagsAreMadeOnceForManyPagesAndAgainForNewFootage(t *testing.T) {
	e, library, project := tagEnv(t, map[string][]photos.WindowMatch{"虾": at(2, .8, "a", "b", "c", "d")}, "a", "b", "c", "d")
	e.play(project, "a")
	e.tagsOf(project)
	e.store.Exec(t, "DELETE FROM venus_tags")
	before, _ := library.searched()
	gate := make(chan struct{})
	library.set(func() { library.gate = gate })
	var pages sync.WaitGroup
	for range 8 {
		pages.Go(func() {
			if tags, err := e.store.VenusTags(t.Context(), alice, project); err != nil || !tags.Pending {
				t.Errorf("a page: %+v, %v", tags, err)
			}
		})
	}
	pages.Wait()
	eventually(t, "the photo library is never asked", func() bool { asks, _ := library.searched(); return asks > before })
	e.store.Exec(t, "UPDATE steps SET input_key = 'anew' WHERE name = 'catalog'")
	close(gate)
	if got := e.tagsOf(project); got != "美食4" {
		t.Fatalf("tags %q", got)
	}
	if asks, _ := library.searched(); asks != before+2 {
		t.Fatalf("asked %d times, want once for each footage", asks-before)
	}
	if tags, err := e.store.VenusTags(t.Context(), alice, project); err != nil || tags.Pending {
		t.Fatalf("made over and over: %+v, %v", tags, err)
	}
}

// Searching for a word that names a tag gives what a click on it does, all of
// it, shown or not; any other text is searched for as before.
func TestSearchingForAWordThatNamesATag(t *testing.T) {
	names := []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"}
	e, library, project := tagEnv(t, map[string][]photos.WindowMatch{"虾": at(2, .8, names...), "热气球": at(0, .8, "c")}, names...)
	e.play(project, "a")
	e.tagsOf(project)
	search := func(text string) domain.AssistantReply {
		t.Helper()
		reply, err := e.store.SearchVenusCandidates(t.Context(), alice, project, text, new(1))
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	for _, text := range []string{"美食", " 食物 "} {
		reply := search(text)
		if reply.Kind != domain.AssistantResults || videosNamed(reply.Group.Items) != "b c d e f g h i" || reply.Group.Items[0].At == nil ||
			reply.Group.Tag != "美食" {
			t.Fatalf("%q: %+v", text, reply)
		}
	}
	// One picture is too few for its tag to show, and enough to be found.
	if reply := search("热气球"); reply.Kind != domain.AssistantResults || videosNamed(reply.Group.Items) != "c" {
		t.Fatalf("热气球: %+v", reply)
	}
	if _, texts := library.searched(); texts != 0 {
		t.Fatalf("the words were searched for %d times", texts)
	}
	for i, text := range []string{"吃虾", "船"} { // no tag's name; a tag the work has nothing of
		if reply := search(text); reply.Kind != domain.AssistantNoneFound {
			t.Fatalf("%q: %+v", text, reply)
		}
		if _, texts := library.searched(); texts != i+1 {
			t.Fatalf("%q was not searched for as a text", text)
		}
	}
}

// Before the tags are there a word that names one waits for them, and is
// searched for as any text once that takes too long or fails.
func TestAWordWaitsForTheTags(t *testing.T) {
	app.SetVenusTagsTimes(t, 50*time.Millisecond, 30*time.Second)
	gate := make(chan struct{})
	e, library, project := tagEnv(t, map[string][]photos.WindowMatch{"虾": at(2, .8, "a", "b", "c", "d")}, "a", "b", "c", "d")
	e.play(project, "a")
	e.tagsOf(project)
	e.store.Exec(t, "DELETE FROM venus_tags")
	library.set(func() { library.gate = gate })
	search := func() domain.AssistantReply {
		t.Helper()
		reply, err := e.store.SearchVenusCandidates(t.Context(), alice, project, "美食", new(1))
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	if reply := search(); reply.Kind != domain.AssistantNoneFound {
		t.Fatalf("too slow: %+v", reply)
	}
	if _, texts := library.searched(); texts != 1 {
		t.Fatalf("searched for as a text %d times", texts)
	}
	app.SetVenusTagsTimes(t, time.Minute, 30*time.Second)
	go func() {
		time.Sleep(20 * time.Millisecond)
		library.set(func() { library.gate = nil })
		close(gate)
	}()
	if reply := search(); reply.Kind != domain.AssistantResults || videosNamed(reply.Group.Items) != "b c d" {
		t.Fatalf("waited for: %+v", reply)
	}
	e.store.Exec(t, "DELETE FROM venus_tags")
	library.set(func() { library.err = errors.New("the library is gone") })
	if reply := search(); reply.Kind != domain.AssistantNoneFound {
		t.Fatalf("failed: %+v", reply)
	}
}
