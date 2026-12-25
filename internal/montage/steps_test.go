package montage

import "testing"

// A film rendered by the release before segments took the frame shown at each
// shot's start (#863) has its render step under render/v1. A job that stopped
// between that render and its save renders again rather than saving it: the
// render step's key now differs from the one that release wrote for the same
// timeline and song.
func TestAFilmRenderedBeforeTheSegmentChangeIsRenderedAgain(t *testing.T) {
	run := &jobRun{excerpt: Excerpt{Key: "excerpt"}}
	render := (&Store{}).filmSteps(1, nil, nil)[1]
	if render.name != "render" {
		t.Fatalf("step %q, want render", render.name)
	}
	key, err := render.key(t.Context(), run)
	if err != nil {
		t.Fatal(err)
	}
	before := digest(digestJSON(run.timeline.Clips), "render/v1", run.excerpt.Key)
	if key == before {
		t.Fatal("the render key is the one render/v1 wrote: a film from before the segment change would be saved as it is")
	}
}
