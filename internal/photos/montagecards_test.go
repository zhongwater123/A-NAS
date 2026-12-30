package photos_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

const (
	cardsJob   = "montage-cards/v1"
	qualityJob = "montage-quality/v1"
)

// jobRow is a job as the Catalog holds it.
type jobRow struct {
	state, class string
	attempts     int
}

// job reads the only job of derivation, or reports that there is none.
func (f montageFixture) job(t *testing.T, derivation string) (jobRow, bool) {
	t.Helper()
	var job jobRow
	err := catalog(t, f.root).QueryRow("SELECT state, error_class, attempts FROM jobs WHERE derivation = ?", derivation).
		Scan(&job.state, &job.class, &job.attempts)
	if errors.Is(err, sql.ErrNoRows) {
		return job, false
	}
	if err != nil {
		t.Fatal(err)
	}
	return job, true
}

// wantJob fails unless the job of derivation is as wanted.
func (f montageFixture) wantJob(t *testing.T, derivation string, want jobRow) {
	t.Helper()
	if got, ok := f.job(t, derivation); !ok || got != want {
		t.Fatalf("the %s job = %+v (there: %v), want %+v", derivation, got, ok, want)
	}
}

// rounds runs n rounds of the AI runner, each of which must do work.
func (f montageFixture) rounds(t *testing.T, n int) {
	t.Helper()
	for i := range n {
		if worked, err := f.service.ProcessAIJob(context.Background(), f.embedder, f.gate); !worked || err != nil {
			t.Fatalf("round %d = %v, %v", i+1, worked, err)
		}
	}
}

// idles runs a round that must find nothing it may do.
func (f montageFixture) idles(t *testing.T, ctx context.Context, gate photos.Gate) {
	t.Helper()
	if worked, err := f.service.ProcessAIJob(ctx, f.embedder, gate); worked || err != nil {
		t.Fatalf("a round with nothing to do = %v, %v", worked, err)
	}
}

// count runs a query that counts rows.
func (f montageFixture) count(t *testing.T, query string, args ...any) int {
	t.Helper()
	var count int
	if err := catalog(t, f.root).QueryRow(query, args...).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

// cardsFixture is a video of Alice's that a project asked for, its windows
// made and its cards waiting to be cut.
type cardsFixture struct {
	montageFixture
	video  photos.Asset
	grant  photos.Grant
	object string
}

// newCardsFixture makes the fixture beside photos already in the library,
// whose vectors wait.
func newCardsFixture(t *testing.T, waiting ...[]byte) *cardsFixture {
	t.Helper()
	f := &cardsFixture{montageFixture: newMontageFixture(t)}
	f.enableCompute(t)
	private, _ := libraries(t, f.service, namedAlice)
	f.video = importPhoto(t, f.service, namedAlice, private.ID, "", "trip.mp4", mp4Bytes(1))
	for _, content := range waiting {
		importPhoto(t, f.service, namedAlice, private.ID, "", "a.png", content)
	}
	processAll(t, f.service)
	f.grant, f.object = f.montageFixture.grant(t, namedAlice, "project:cards", f.video)
	f.rounds(t, 2)
	f.wantJob(t, cardsJob, jobRow{state: "pending"})
	return f
}

// wantStages fails unless the video's cards and their quality stand so.
func (f *cardsFixture) wantStages(t *testing.T, cards, quality photos.AnalysisState) {
	t.Helper()
	looked, err := f.service.LookupGrant(context.Background(), granting(namedAlice), f.grant.ID, []string{f.video.ID})
	if err != nil || len(looked) != 1 || looked[0].Cards != cards || looked[0].Quality != quality {
		t.Fatalf("LookupGrant() = %+v, %v; want cards %q and quality %q", looked, err, cards, quality)
	}
}

// finishes works off everything an hour later, when what failed may be tried
// again, and wants the cards cut and measured.
func (f *cardsFixture) finishes(t *testing.T) {
	t.Helper()
	f.clock.Advance(time.Hour)
	processAI(t, f.service, f.embedder, f.gate)
	f.wantStages(t, photos.AnalysisDone, photos.AnalysisDone)
}

// Cutting cards the service stopped, or that ran out of time, is not a
// result the Worker refused: the video's cards are cut again, at once after
// a stop and after a wait, with an attempt spent, after a timeout.
func TestCuttingCardsThatStoppedOrTimedOutIsTriedAgain(t *testing.T) {
	f := newCardsFixture(t)
	// An install restarts the photo service while the Worker cuts the cards.
	ctx, cancel := context.WithCancel(context.Background())
	f.compute.hook = func(called context.Context, _ string) error {
		cancel()
		<-called.Done()
		return called.Err()
	}
	f.idles(t, ctx, f.gate)
	f.wantJob(t, cardsJob, jobRow{state: "pending"})
	f.compute.hook = nil
	// The call's five minutes run out with the service still running, and
	// then the Worker took the request and could not finish it.
	for i, err := range []error{context.DeadlineExceeded, photos.ErrComputeFailed} {
		f.compute.cardsErr = err
		f.rounds(t, 1)
		f.wantJob(t, cardsJob, jobRow{state: "pending", class: "io", attempts: i + 1})
		f.wantStages(t, photos.AnalysisQueued, photos.AnalysisNone)
		f.clock.Advance(time.Hour)
	}
	f.compute.cardsErr = nil
	f.finishes(t)
}

// Cards are cut from the windows of one analysis only: not while the
// windows are queued again, and not from windows of two identities or that
// the Catalog cannot read, which are tried again.
func TestCardsAreNotCutFromWindowsBeingRedoneOrOfTwoIdentities(t *testing.T) {
	f := newCardsFixture(t)
	db := catalog(t, f.root)
	// A new model queued the windows again; they wait, as for a Worker
	// that is away.
	change(t, db, `INSERT INTO jobs(object_id, derivation, state, not_before, created_at)
		VALUES(?, 'montage-windows/v1', 'pending', '9999-01-01T00:00:00.000000000Z', '2026-10-08T09:00:00.000000000Z')`, f.object)
	f.idles(t, context.Background(), f.gate)
	f.wantJob(t, cardsJob, jobRow{state: "pending"})
	change(t, db, "DELETE FROM jobs WHERE derivation = 'montage-windows/v1'")
	for i, windows := range []struct{ breaks, mends string }{
		// Windows a chunk of another model overwrote in part.
		{"UPDATE video_windows SET identity = 'another' WHERE idx < 5",
			"UPDATE video_windows SET identity = (SELECT identity FROM video_windows WHERE idx = 34)"},
		// A fault of the Catalog.
		{"ALTER TABLE video_windows RENAME TO windows_away", "ALTER TABLE windows_away RENAME TO video_windows"},
	} {
		change(t, db, windows.breaks)
		f.rounds(t, 1)
		f.wantJob(t, cardsJob, jobRow{state: "pending", class: "io", attempts: i + 1})
		change(t, db, windows.mends)
		f.clock.Advance(time.Hour)
	}
	if f.compute.cut != 0 {
		t.Fatalf("asked the Worker for cards %d times without the windows of one analysis", f.compute.cut)
	}
	f.finishes(t)
}

// Cards cut, or a quality measured, for a video that went meanwhile are not
// stored: nothing would remove them.
func TestCardsAndQualityOfAVideoThatWentAreNotStored(t *testing.T) {
	ctx := context.Background()
	purge := func(f *cardsFixture) error {
		_, err := f.service.Trash(ctx, namedAlice, f.video.ID)
		return errors.Join(err, f.service.Purge(ctx, namedAlice, f.video.ID))
	}
	// The project is deleted, and a week passes.
	prune := func(f *cardsFixture) error {
		err := f.service.RevokeGrant(ctx, f.grant.ID)
		_, marked := f.service.PruneMontageAnalysis(ctx)
		f.clock.Advance(7*24*time.Hour + time.Minute)
		removed, pruned := f.service.PruneMontageAnalysis(ctx)
		if removed != 1 {
			pruned = errors.Join(pruned, errors.New("the analysis was not pruned"))
		}
		return errors.Join(err, marked, pruned)
	}
	for name, test := range map[string]struct {
		op, table string
		before    int
		goes      func(*cardsFixture) error
	}{
		"purged while its cards were cut":  {"cards", "video_cards", 0, purge},
		"pruned while a card was measured": {"quality", "video_card_quality", 1, prune},
	} {
		t.Run(name, func(t *testing.T) {
			f := newCardsFixture(t)
			f.rounds(t, test.before)
			f.compute.hook = func(_ context.Context, op string) error {
				if op == test.op {
					if err := test.goes(f); err != nil {
						t.Error(err)
					}
				}
				return nil
			}
			if _, err := f.service.ProcessAIJob(ctx, f.embedder, f.gate); err != nil {
				t.Fatalf("the round its video went in: %v", err)
			}
			f.compute.hook = nil
			processAI(t, f.service, f.embedder, f.gate)
			if rows, jobs := f.count(t, "SELECT COUNT(*) FROM "+test.table), f.montageJobs(t); rows != 0 || jobs != 0 {
				t.Fatalf("after the video went: %d rows of %s, %d montage jobs", rows, test.table, jobs)
			}
		})
	}
}

// An FFmpeg that hands over one frame more than the range has does not
// shift the moves: the chunks still share exactly one frame.
func TestAnExtraShakeFrameIsLeftOut(t *testing.T) {
	f := newCardsFixture(t)
	f.montageFixture.video.extra = true
	f.finishes(t)
	// Cards of 34 and 36 seconds, ten frames a second.
	if want := []int{34*10 - 1, 36*10 - 1}; !slices.Equal(f.compute.moves, want) {
		t.Fatalf("moves = %v, want %v, one between each pair of a card's frames", f.compute.moves, want)
	}
}

// The queued cards of a video no grant refers to any more go at once rather
// than with the weekly prune (#556), and a grant that asks again has them cut.
func TestQueuedCardWorkGoesWithTheLastGrant(t *testing.T) {
	f := newCardsFixture(t)
	if err := f.service.RevokeGrant(context.Background(), f.grant.ID); err != nil {
		t.Fatal(err)
	}
	f.idles(t, context.Background(), f.gate)
	if jobs := f.montageJobs(t); jobs != 0 || f.compute.cut != 0 {
		t.Fatalf("with no grant: %d montage jobs left, cards cut %d times", jobs, f.compute.cut)
	}
	f.grant, _ = f.montageFixture.grant(t, namedAlice, "project:second", f.video)
	f.finishes(t)
}

// Cards hung up for someone who uses the library end the round, as a
// hung-up chunk of windows does: the photos' own work waits too, and the
// cards keep their place and attempt. A compute or FFmpeg Worker that is
// away keeps the cards waiting as well, but not the photos.
func TestPhotosWaitForHungUpCardsButNotForAWorkerThatIsAway(t *testing.T) {
	f := newCardsFixture(t, encodePNG(1))
	embedded := f.embedder.embedded
	photosDone := func(want int, when string) {
		t.Helper()
		if got := f.embedder.embedded - embedded; got != want {
			t.Fatalf("%s: %d photos got their vector, want %d", when, got, want)
		}
	}
	// Someone began to use the library, and stopped again before the round
	// next asked whether it may go on.
	gate := &stoppingGate{reasons: make(chan string, 1)}
	f.compute.hook = func(called context.Context, _ string) error {
		gate.reasons <- "foreground"
		<-called.Done()
		return called.Err()
	}
	f.idles(t, context.Background(), gate)
	photosDone(0, "in the round the cards were hung up in")
	if status := aiStatus(t, f.service, namedAlice); status.State != photos.AIPaused || status.Reason != "foreground" {
		t.Fatalf("status after hanging up = %+v", status)
	}
	f.wantJob(t, cardsJob, jobRow{state: "pending"})
	f.compute.hook = nil

	f.compute.cardsErr = photos.ErrComputeUnavailable
	processAI(t, f.service, f.embedder, f.gate)
	photosDone(1, "with the compute Worker away")
	// The cards wait a minute before the Worker is asked again.
	f.wantJob(t, cardsJob, jobRow{state: "pending"})
	if f.compute.cut != 2 {
		t.Fatalf("asked a Worker that is away %d times within the minute", f.compute.cut-1)
	}
	f.compute.cardsErr = nil
	f.clock.Advance(time.Minute)
	f.rounds(t, 1)
	// The FFmpeg Worker is away for the first card's frames.
	f.montageFixture.video.failing = ffmpegworker.ErrUnavailable
	processAI(t, f.service, f.embedder, f.gate)
	f.wantJob(t, qualityJob, jobRow{state: "pending"})
	if f.compute.qualities != 0 {
		t.Fatalf("measured %d cards without their frames", f.compute.qualities)
	}
	f.montageFixture.video.failing = nil
	f.finishes(t)
}

// stoppingGate lets new work start throughout, and tells running work to
// stop once for each reason it gets.
type stoppingGate struct{ reasons chan string }

func (g *stoppingGate) Open(context.Context, uint64) (bool, string) { return true, "" }

func (g *stoppingGate) Continue(context.Context, uint64) (bool, string) {
	select {
	case reason := <-g.reasons:
		return false, reason
	default:
		return true, ""
	}
}

// An original that cannot be opened for a fault of storage is tried again;
// only one that is gone fails the quality for good, until a retry.
func TestAnOriginalThatCannotBeOpenedIsToldFromOneThatIsGone(t *testing.T) {
	f := newCardsFixture(t)
	f.rounds(t, 1)
	original := filepath.Join(f.root, "objects", f.object[0:2], f.object[2:4], f.object)
	content, err := os.ReadFile(original)
	if err != nil {
		t.Fatal(err)
	}
	// A link to itself opens with an error that is not "does not exist".
	if err := errors.Join(os.Remove(original), os.Symlink(filepath.Base(original), original)); err != nil {
		t.Fatal(err)
	}
	f.rounds(t, 1)
	f.wantJob(t, qualityJob, jobRow{state: "pending", class: "io", attempts: 1})
	if err := os.Remove(original); err != nil {
		t.Fatal(err)
	}
	f.clock.Advance(time.Hour)
	f.rounds(t, 1)
	f.wantJob(t, qualityJob, jobRow{state: "failed", class: "missing_original", attempts: 2})
	writeFile(t, original, content)
	if err := f.service.AnalyzeGrant(context.Background(), granting(namedAlice), f.grant.ID, []string{f.video.ID}, true); err != nil {
		t.Fatal(err)
	}
	f.finishes(t)
}

// A new model, which comes with a release and so a restart, makes the
// windows again, and with them the cards and their quality: until then
// neither counts as done, and their identities name the windows they came
// from. A restart alone does nothing again.
func TestANewModelCutsAndMeasuresTheCardsAgain(t *testing.T) {
	f := newCardsFixture(t)
	f.finishes(t)
	for i, model := range []string{"fake-1", "fake-2"} {
		f.restart(t)
		f.embedder.model = model
		if i == 1 {
			f.rounds(t, 1)
			f.wantStages(t, photos.AnalysisQueued, photos.AnalysisQueued)
		}
		f.finishes(t)
		analysis, _ := f.analysis(t, namedAlice, f.grant.ID, f.video.ID)
		if !strings.Contains(analysis.CardsIdentity, model+fakeWindows) || !strings.HasSuffix(analysis.QualityIdentity, analysis.CardsIdentity) ||
			len(analysis.CardList) != 2 || analysis.CardList[0].Quality == nil || analysis.CardList[1].Quality == nil {
			t.Fatalf("with the model %s = %+v", model, analysis)
		}
		if f.compute.cut != i+1 || f.compute.qualities != 2*(i+1) {
			t.Fatalf("with the model %s: cut %d times, %d cards measured; want both once for each model", model, f.compute.cut, f.compute.qualities)
		}
	}
}
