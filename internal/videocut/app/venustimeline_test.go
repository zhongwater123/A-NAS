package app_test

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page reads the timeline generating wrote (#883): its parts and
// shots as kept, revision 1, nothing to undo or redo, and the candidates
// left out. It reads the same while exporting and once exported; another
// member does not find it.
func TestTheFilmPageReadsTheTimelineGeneratingWrote(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k1", "a.mov", "b.mov")
	e.sweepAfter(time.Second)
	if made := e.runVenus(project.ID); made.State != domain.VenusReady {
		t.Fatalf("made: %s %+v", made.State, made.Failure)
	}
	var kept domain.VenusTimeline
	if err := json.Unmarshal([]byte(e.store.Text(t, "SELECT timeline_json FROM venus_timelines WHERE project_id = ?", project.ID)), &kept); err != nil {
		t.Fatal(err)
	}
	read, err := e.store.VenusTimeline(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := domain.VenusTimelineAnswer{Revision: 1, Duration: kept.Duration, Parts: kept.Parts, Shots: kept.Answer(false, false).Shots}
	if len(read.Shots) == 0 || len(read.Parts) == 0 || !reflect.DeepEqual(read, want) {
		t.Fatalf("read %+v\nkept %+v", read, kept)
	}
	// The page is told none of what editing keeps with it.
	encoded, err := json.Marshal(read)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"candidates", "changedSlots", "unfilledSlots"} {
		if _, ok := fields[name]; ok {
			t.Fatalf("%s is in %s", name, encoded)
		}
	}
	for _, state := range []domain.VenusState{domain.VenusExporting, domain.VenusExported} {
		e.store.Exec(t, "UPDATE venus_projects SET state = ? WHERE id = ?", string(state), project.ID)
		if again, err := e.store.VenusTimeline(t.Context(), "user:alice", project.ID); err != nil || !reflect.DeepEqual(again, want) {
			t.Fatalf("%s: %v", state, err)
		}
	}
	if _, err := e.store.VenusTimeline(t.Context(), "user:bob", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob: %v", err)
	}
}

// A project whose film is not made yet has no timeline to read: project_state
// from the new project to generating, and for a failed one; a project not
// there, and the sample, are not found here.
func TestThereIsNoTimelineBeforeTheFilmIsMade(t *testing.T) {
	e := newVenusJobEnv(t)
	empty := e.create("user:alice", "k0", localFile("a.mov", 2))
	generating := e.generating("k1", "b.mov", "c.mov")
	if generating.State != domain.VenusGenerating {
		t.Fatalf("generating: %s", generating.State)
	}
	for _, id := range []string{empty.ID, generating.ID} {
		if _, err := e.store.VenusTimeline(t.Context(), "user:alice", id); !errors.Is(err, domain.ErrProjectState) {
			t.Fatalf("%s: %v", e.project("user:alice", id).State, err)
		}
	}
	for _, id := range []string{"project:none", app.VenusSampleID} {
		if _, err := e.store.VenusTimeline(t.Context(), "user:alice", id); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("%s: %v", id, err)
		}
	}
	// One video is too few for a film of the whole verse and chorus:
	// generating fails, and writes no timeline.
	f := newVenusJobEnv(t)
	failed := f.generating("k", "a.mov")
	f.wantsLongFilm(failed.ID)
	f.sweepAfter(time.Second)
	if made := f.runVenus(failed.ID); made.State != domain.VenusFailed {
		t.Fatalf("one video: %s", made.State)
	}
	if _, err := f.store.VenusTimeline(t.Context(), "user:alice", failed.ID); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("failed: %v", err)
	}
}

// A project made ready has its timeline in the same transaction (#852), so
// one without it is not taken for a film not made yet or not there.
func TestAReadyProjectWithoutItsTimelineIsAnError(t *testing.T) {
	e := newVenusJobEnv(t)
	project := e.generating("k1", "a.mov", "b.mov")
	e.store.Exec(t, "UPDATE venus_projects SET state = 'ready' WHERE id = ?", project.ID)
	_, err := e.store.VenusTimeline(t.Context(), "user:alice", project.ID)
	if err == nil || errors.Is(err, domain.ErrNotFound) || errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("ready without a timeline: %v", err)
	}
}
