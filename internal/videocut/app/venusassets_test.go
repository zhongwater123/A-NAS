package app_test

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// uploadEnv is a Venus store with its photo library, for the uploads
// (#780): alice's session is "alice".
type uploadEnv struct {
	*venusEnv
	lib  *library
	root string
	// keys are the keys projects were made with: their videos are named by
	// them.
	keys map[string]string
}

func newUploadEnv(t *testing.T) *uploadEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	lib, root := newLibrary(), t.TempDir()
	return &uploadEnv{venusEnv: &venusEnv{t: t, store: openStore(t, root, lib, c.now), clock: c}, lib: lib, root: root, keys: map[string]string{}}
}

// uploading is alice's project of names, every file read and selected,
// asked to generate; the library holds a video of hers for each.
func (e *uploadEnv) uploading(key string, names ...string) domain.VenusProject {
	e.t.Helper()
	var files []domain.VenusLocalFile
	for _, name := range names {
		files = append(files, localFile(name, 2))
		e.lib.add("asset:"+key+":"+name, "user:alice", "object:"+name, 2)
	}
	project := e.create("user:alice", key, files...)
	project, err := e.store.GenerateVenus(e.t.Context(), "user:alice", project.ID, "generate:"+key)
	if err != nil || project.State != domain.VenusUploading {
		e.t.Fatalf("GenerateVenus = %v, %s", err, project.State)
	}
	return project
}

func (e *uploadEnv) give(project domain.VenusProject, file int) (domain.VenusAsset, error) {
	key := project.ID + ":" + project.Files[file].Name
	assetID := "asset:" + e.keys[project.ID] + ":" + project.Files[file].Name
	return e.store.AddVenusAsset(e.t.Context(), "user:alice", "alice", project.ID, key, assetID, project.Files[file].ID)
}

func (e *uploadEnv) uploadingAs(key string, names ...string) domain.VenusProject {
	project := e.uploading(key, names...)
	e.keys[project.ID] = key
	return project
}

func TestAProjectGeneratesOnceEverySelectedVideoArrivedAndQueuesBehindAnother(t *testing.T) {
	e := newUploadEnv(t)
	first := e.uploadingAs("k1", "a.mov", "b.mov")
	asset, err := e.give(first, 0)
	if err != nil || asset.AssetID != "asset:k1:a.mov" || asset.FileID != first.Files[0].ID || asset.Analysis != "running" || asset.AddedAt.IsZero() {
		t.Fatalf("asset = %+v, %v", asset, err)
	}
	project := e.project("user:alice", first.ID)
	if project.State != domain.VenusUploading || project.Progress.Uploaded != 1 || project.Files[0].Upload != "done" {
		t.Fatalf("after one: %s %+v", project.State, project.Progress)
	}
	// The same request again answers the same video.
	if again, err := e.give(first, 0); err != nil || again.AssetID != asset.AssetID {
		t.Fatalf("again: %+v %v", again, err)
	}
	if _, err := e.give(first, 1); err != nil {
		t.Fatal(err)
	}
	if state := e.project("user:alice", first.ID).State; state != domain.VenusGenerating {
		t.Fatalf("every video arrived: %s", state)
	}
	// One grant for the project, naming both videos; analysing asked for each.
	if e.lib.registers != 2 || len(e.lib.grants) != 1 || !slices.Contains(e.lib.asked, "asset:k1:b.mov") {
		t.Fatalf("registers %d, grants %d, asked %v", e.lib.registers, len(e.lib.grants), e.lib.asked)
	}
	second := e.uploadingAs("k2", "c.mov")
	if _, err := e.give(second, 0); err != nil {
		t.Fatal(err)
	}
	if state := e.project("user:alice", second.ID).State; state != domain.VenusQueued {
		t.Fatalf("behind the first: %s", state)
	}
	// Another member's waits too: the NAS makes one film at a time.
	e.clock.advance(time.Second)
	e.lib.add("asset:k3:d.mov", "user:bob", "object:d.mov", 2)
	bob := e.create("user:bob", "k3", localFile("d.mov", 2))
	bob, err = e.store.GenerateVenus(t.Context(), "user:bob", bob.ID, "generate:k3")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.AddVenusAsset(t.Context(), "user:bob", "bob", bob.ID, bob.ID+":d.mov", "asset:k3:d.mov", bob.Files[0].ID); err != nil {
		t.Fatal(err)
	}
	if state := e.project("user:bob", bob.ID).State; state != domain.VenusQueued {
		t.Fatalf("another member's, behind the first: %s", state)
	}

	// 让位: deleting the one generating starts the one queued longest,
	// whoever's it is; the others wait on.
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", first.ID); err != nil {
		t.Fatal(err)
	}
	if state := e.project("user:alice", second.ID).State; state != domain.VenusGenerating {
		t.Fatalf("queued longest, after the first was deleted: %s", state)
	}
	if state := e.project("user:bob", bob.ID).State; state != domain.VenusQueued {
		t.Fatalf("queued after it: %s", state)
	}
	// An account removed leaves its place too.
	if err := e.store.RemoveAccount(t.Context(), "user:alice"); err != nil {
		t.Fatal(err)
	}
	if state := e.project("user:bob", bob.ID).State; state != domain.VenusGenerating {
		t.Fatalf("after alice's account went: %s", state)
	}
}

func TestVenusUploadSlotBelongsToTheNAS(t *testing.T) {
	e := newUploadEnv(t)
	alice := e.create("user:alice", "a", localFile("a.mov", 2))
	bob := e.create("user:bob", "b", localFile("b.mov", 2))

	type attempt struct {
		owner, id, key string
		err            error
		state          domain.VenusState
	}
	ready := make(chan struct{})
	started := make(chan attempt, 2)
	for _, a := range []attempt{
		{owner: "user:alice", id: alice.ID, key: "generate:a"},
		{owner: "user:bob", id: bob.ID, key: "generate:b"},
	} {
		go func() {
			<-ready
			project, err := e.store.GenerateVenus(t.Context(), a.owner, a.id, a.key)
			a.err, a.state = err, project.State
			started <- a
		}()
	}
	close(ready)
	winner, waiting := <-started, <-started
	if winner.err != nil {
		winner, waiting = waiting, winner
	}
	if winner.err != nil || winner.state != domain.VenusUploading || !errors.Is(waiting.err, domain.ErrVenusUploadBusy) {
		t.Fatalf("concurrent starts: winner=%+v waiting=%+v", winner, waiting)
	}
	if got := e.project(waiting.owner, waiting.id); got.State != domain.VenusPending || !got.UploadBlocked {
		t.Fatalf("waiting project: state=%v blocked=%v", got.State, got.UploadBlocked)
	}
	got := e.project(winner.owner, winner.id)
	e.lib.add("asset:winner", winner.owner, "object:winner", 2)
	session := strings.TrimPrefix(winner.owner, "user:")
	if _, err := e.store.AddVenusAsset(t.Context(), winner.owner, session, winner.id, "winner:file", "asset:winner", got.Files[0].ID); err != nil {
		t.Fatal(err)
	}
	if got := e.project(winner.owner, winner.id); got.State != domain.VenusGenerating {
		t.Fatalf("first project after upload: %v", got.State)
	}
	if got := e.project(waiting.owner, waiting.id); got.UploadBlocked {
		t.Fatal("the generating project still holds the upload slot")
	}
	// The rejected request key is still usable.
	if got, err := e.store.GenerateVenus(t.Context(), waiting.owner, waiting.id, waiting.key); err != nil || got.State != domain.VenusUploading {
		t.Fatalf("second start after release: %s %v", got.State, err)
	}
}

func TestVenusUploadSlotProtectsResumeAndFreesOnDelete(t *testing.T) {
	e := newUploadEnv(t)
	alice := e.uploadingAs("a", "a.mov", "b.mov")
	if _, err := e.give(alice, 0); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	bob := e.create("user:bob", "b", localFile("c.mov", 2))
	if got, err := e.store.GenerateVenus(t.Context(), "user:bob", bob.ID, "generate:b"); err != nil || got.State != domain.VenusUploading {
		t.Fatalf("start after interruption: %s %v", got.State, err)
	}

	if _, err := e.store.ResumeVenus(t.Context(), "user:alice", alice.ID); !errors.Is(err, domain.ErrVenusUploadBusy) {
		t.Fatalf("resume with slot held: %v", err)
	}
	if got := e.project("user:alice", alice.ID); got.State != domain.VenusUploadInterrupted || !got.UploadBlocked || got.Progress.Uploaded != 1 {
		t.Fatalf("interrupted project after rejection: state=%v blocked=%v uploaded=%v", got.State, got.UploadBlocked, got.Progress.Uploaded)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:bob", bob.ID); err != nil {
		t.Fatal(err)
	}
	if got, err := e.store.ResumeVenus(t.Context(), "user:alice", alice.ID); err != nil || got.State != domain.VenusUploading || got.Progress.Uploaded != 1 {
		t.Fatalf("resume after delete: %s, %d uploaded, %v", got.State, got.Progress.Uploaded, err)
	}
}

func TestVenusUploadLeaveReleasesSlotAndFencesOldAttempt(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	alice := e.uploadingAs("a", "a.mov", "b.mov")
	if alice.UploadAttempt == 0 {
		t.Fatal("upload did not issue an attempt")
	}
	if _, err := e.give(alice, 0); err != nil {
		t.Fatal(err)
	}
	if err := e.store.ReportVenusUpload(ctx, "user:bob", alice.ID, alice.UploadAttempt, true); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another user's stop: %v", err)
	}
	if err := e.store.ReportVenusUpload(ctx, "user:alice", alice.ID, alice.UploadAttempt, true); err != nil {
		t.Fatal(err)
	}
	if got := e.project("user:alice", alice.ID); got.State != domain.VenusUploadInterrupted || got.Progress.Uploaded != 1 {
		t.Fatalf("leave: %s, %d uploaded", got.State, got.Progress.Uploaded)
	}
	bob := e.create("user:bob", "b", localFile("c.mov", 2))
	if got, err := e.store.GenerateVenus(ctx, "user:bob", bob.ID, "g:b"); err != nil || got.State != domain.VenusUploading {
		t.Fatalf("begin after immediate release: %v %v", got.State, err)
	}
	if err := e.store.DeleteVenusProject(ctx, "user:bob", bob.ID); err != nil {
		t.Fatal(err)
	}
	resumed, err := e.store.ResumeVenus(ctx, "user:alice", alice.ID)
	if err != nil || resumed.State != domain.VenusUploading || resumed.UploadAttempt <= alice.UploadAttempt {
		t.Fatalf("resume issued %d after %d: %s %v", resumed.UploadAttempt, alice.UploadAttempt, resumed.State, err)
	}
	if err := e.store.ReportVenusUpload(ctx, "user:alice", alice.ID, alice.UploadAttempt, true); err != nil {
		t.Fatal(err)
	}
	if got := e.project("user:alice", alice.ID); got.State != domain.VenusUploading || got.UploadAttempt != resumed.UploadAttempt {
		t.Fatalf("stale leave changed the new attempt: %s %d", got.State, got.UploadAttempt)
	}
}

func TestVenusUploadDeadlineDoesNotWaitForSweep(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	alice := e.uploadingAs("a", "a.mov")
	bob := e.create("user:bob", "b", localFile("b.mov", 2))
	e.clock.advance(app.VenusUploadTimeout - time.Second)
	if err := e.store.ReportVenusUpload(ctx, "user:alice", alice.ID, alice.UploadAttempt, false); err != nil {
		t.Fatal(err)
	}
	e.clock.advance(time.Second)
	if got := e.project("user:bob", bob.ID); !got.UploadBlocked {
		t.Fatal("current heartbeat did not renew the slot")
	}
	e.clock.advance(app.VenusUploadTimeout - time.Second)
	if got := e.project("user:alice", alice.ID); got.State != domain.VenusUploadInterrupted {
		t.Fatalf("expired project without sweep: %v", got.State)
	}
	if err := e.store.ReportVenusUpload(ctx, "user:alice", alice.ID, alice.UploadAttempt, false); !errors.Is(err, domain.ErrVenusUploadInactive) {
		t.Fatalf("late heartbeat claimed admission: %v", err)
	}
	if got := e.project("user:bob", bob.ID); got.UploadBlocked {
		t.Fatal("late heartbeat retook the slot")
	}
	if got, err := e.store.GenerateVenus(ctx, "user:bob", bob.ID, "g:b"); err != nil || got.State != domain.VenusUploading {
		t.Fatalf("take expired slot without sweep: %s %v", got.State, err)
	}
}

func TestVenusUploadResumeKeyRecoversOnlyItsAttempt(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	original := e.uploadingAs("a", "a.mov")
	e.clock.advance(app.VenusUploadTimeout)
	resumed, err := e.store.ResumeVenusWithKey(ctx, owner, original.ID, "tab-a")
	if err != nil || resumed.UploadAttempt != original.UploadAttempt+1 {
		t.Fatalf("first resume: %d %v", resumed.UploadAttempt, err)
	}
	e.clock.advance(app.VenusUploadTimeout - time.Second)
	replay, err := e.store.ResumeVenusWithKey(ctx, owner, original.ID, "tab-a")
	if err != nil || replay.UploadAttempt != resumed.UploadAttempt {
		t.Fatalf("retry of successful resume: %d %v", replay.UploadAttempt, err)
	}
	e.clock.advance(time.Second)
	expired, err := e.store.ResumeVenusWithKey(ctx, owner, original.ID, "tab-a")
	if err != nil || expired.State != domain.VenusUploadInterrupted {
		t.Fatalf("a replay renewed an expired attempt: %s %v", expired.State, err)
	}
	other, err := e.store.ResumeVenusWithKey(ctx, owner, original.ID, "tab-b")
	if err != nil || other.UploadAttempt != resumed.UploadAttempt+1 {
		t.Fatalf("new resume: %d %v", other.UploadAttempt, err)
	}
	if _, err := e.store.ResumeVenusWithKey(ctx, owner, original.ID, "tab-a"); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("an old key adopted another tab's attempt: %v", err)
	}
}

func TestVenusResumeKeyFirstUseIsBoundToTheInterruptedAttempt(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	original := e.uploadingAs("a", "a.mov")
	if err := e.store.ReportVenusUpload(ctx, owner, original.ID, original.UploadAttempt, true); err != nil {
		t.Fatal(err)
	}
	other, err := e.store.ResumeVenusWithKey(ctx, owner, original.ID, "other")
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.ReportVenusUpload(ctx, owner, original.ID, other.UploadAttempt, true); err != nil {
		t.Fatal(err)
	}
	oldRequest := app.VenusResumeRequest{Key: "first-use", ExpectedAttempt: &original.UploadAttempt}
	if _, err := e.store.ResumeVenusRequest(ctx, owner, original.ID, oldRequest); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("unseen key took a later interruption: %v", err)
	}
	got := e.project(owner, original.ID)
	if got.State != domain.VenusUploadInterrupted || got.UploadAttempt != other.UploadAttempt {
		t.Fatalf("later interruption was changed: %+v", got)
	}
}

func TestVenusResumeKeyReplaysTheSameSelectionOnly(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	project := e.uploadingAs("a", "a.mov", "b.mov")
	if err := e.store.ReportVenusUpload(ctx, owner, project.ID, project.UploadAttempt, true); err != nil {
		t.Fatal(err)
	}
	files := domain.VenusResumeFiles{
		UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{project.Files[0].ID},
		MissingFileIDs: []string{project.Files[1].ID}, AdditionalFiles: []domain.VenusLocalFile{localFile("extra.mov", 2)},
	}
	request := app.VenusResumeRequest{Key: "selected", Selection: &files}
	admitted, err := e.store.ResumeVenusRequest(ctx, owner, project.ID, request)
	if err != nil || admitted.FileCount != 3 || !admitted.Files[1].MissingOnResume {
		t.Fatalf("admitting selected files: %+v %v", admitted, err)
	}
	replayed, err := e.store.ResumeVenusRequest(ctx, owner, project.ID, request)
	if err != nil || replayed.UploadAttempt != admitted.UploadAttempt || replayed.FileCount != 3 ||
		replayed.Files[2].ID != admitted.Files[2].ID {
		t.Fatalf("replaying the same admission: %+v %v", replayed, err)
	}
	files.AdditionalFiles = []domain.VenusLocalFile{localFile("different.mov", 2)}
	if _, err := e.store.ResumeVenusRequest(ctx, owner, project.ID, request); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("same key was reused with different files: %v", err)
	}
}

func TestAVideoArrivingWhileInterruptedWaitsForResume(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	if state := e.project("user:alice", project.ID).State; state != domain.VenusUploadInterrupted {
		t.Fatalf("no 报到: %s", state)
	}
	// Another work may upload in the meantime. A project with its selected
	// footage already on the NAS can still go straight to generation.
	other := e.create("user:bob", "takes-slot", localFile("c.mov", 2))
	if _, err := e.store.GenerateVenus(t.Context(), "user:bob", other.ID, "generate:other"); err != nil {
		t.Fatal(err)
	}
	// The queue went on before the page resumed: the video is kept.
	if _, err := e.give(project, 1); err != nil {
		t.Fatal(err)
	}
	if got := e.project("user:alice", project.ID); got.State != domain.VenusUploadInterrupted || got.Progress.Uploaded != 2 {
		t.Fatalf("given while interrupted: %s %+v", got.State, got.Progress)
	}
	resumed, err := e.store.ResumeVenus(t.Context(), "user:alice", project.ID)
	if err != nil || resumed.State != domain.VenusGenerating {
		t.Fatalf("resume with every video there: %s %v", resumed.State, err)
	}
	if _, err := e.store.ResumeVenus(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("resume again: %v", err)
	}
}

func TestResumeGoesBackToUploadingWhileVideosAreMissing(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	resumed, err := e.store.ResumeVenus(t.Context(), "user:alice", project.ID)
	if err != nil || resumed.State != domain.VenusUploading {
		t.Fatalf("resume = %s %v", resumed.State, err)
	}
}

func TestResumeVenusReconcilesReselectedFilesWithTheSlot(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	project := e.create(owner, "source", localFile("a.mov", 2), localFile("b.mov", 2), localFile("c.mov", 2))
	for _, name := range []string{"a.mov", "b.mov", "c.mov"} {
		e.lib.add("asset:source:"+name, owner, "object:"+name, 2)
	}
	e.keys[project.ID] = "source"
	a, b, c := project.Files[0].ID, project.Files[1].ID, project.Files[2].ID
	if _, err := e.store.SelectVenusFiles(ctx, owner, project.ID, []app.VenusSelection{choose(b, nil, yes())}); err != nil {
		t.Fatal(err)
	}
	project, err := e.store.GenerateVenus(ctx, owner, project.ID, "generate:source")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusUploadTimeout + time.Second)
	bob := e.create("user:bob", "bob", localFile("slot.mov", 2))
	if _, err := e.store.GenerateVenus(ctx, "user:bob", bob.ID, "generate:bob"); err != nil {
		t.Fatal(err)
	}
	selection := &domain.VenusResumeFiles{
		UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{b}, MissingFileIDs: []string{c},
		AdditionalFiles: []domain.VenusLocalFile{localFile("extra.mov", 3)},
	}
	if _, err := e.store.ResumeVenusWithFiles(ctx, owner, project.ID, selection); !errors.Is(err, domain.ErrVenusUploadBusy) {
		t.Fatalf("occupied slot: %v", err)
	}
	untouched := e.project(owner, project.ID)
	if untouched.FileCount != 3 || !untouched.Files[1].Starred || untouched.Files[2].MissingOnResume {
		t.Fatalf("busy request changed the file list: %+v", untouched.Files)
	}
	if err := e.store.DeleteVenusProject(ctx, "user:bob", bob.ID); err != nil {
		t.Fatal(err)
	}
	got, err := e.store.ResumeVenusWithFiles(ctx, owner, project.ID, selection)
	if err != nil || got.State != domain.VenusUploading || got.Progress.Files != 3 || got.Progress.Uploaded != 1 || got.FileCount != 4 {
		t.Fatalf("resume: %+v %v", got, err)
	}
	got = e.project(owner, project.ID)
	if file := got.Files[0]; file.ID != a || file.Upload != "done" || !file.Selected || file.MissingOnResume {
		t.Fatalf("uploaded original changed: %+v", file)
	}
	if file := got.Files[1]; file.ID != b || !file.Selected || !file.Starred || file.MissingOnResume {
		t.Fatalf("reselected original changed: %+v", file)
	}
	if file := got.Files[2]; file.ID != c || file.Selected || file.Starred || !file.MissingOnResume || !file.Read || file.ReadFailed {
		t.Fatalf("missing original: %+v", file)
	}
	if file := got.Files[3]; file.Name != "extra.mov" || !file.Selected || file.Upload != "none" || file.MissingOnResume {
		t.Fatalf("additional footage: %+v", file)
	}
}

func TestResumeVenusWithOnlyUnrelatedFilesKeepsTheOriginals(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("source", "a.mov", "b.mov")
	e.sweepAfter(app.VenusUploadTimeout + time.Second)
	selection := &domain.VenusResumeFiles{
		UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{},
		MissingFileIDs:  []string{project.Files[0].ID, project.Files[1].ID},
		AdditionalFiles: []domain.VenusLocalFile{localFile("extra.mov", 3)},
	}
	if _, err := e.store.ResumeVenusWithFiles(t.Context(), "user:alice", project.ID, selection); !errors.Is(err, domain.ErrNothingSelected) {
		t.Fatalf("wrong original files: %v", err)
	}
	got := e.project("user:alice", project.ID)
	if got.State != domain.VenusUploadInterrupted || !slices.Equal(fileStates(project), fileStates(got)) {
		t.Fatalf("original selection was changed: %+v", got)
	}
}

func TestResumeVenusKeepsLateUploadAndSkipsOnlyFilesStillMissing(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("source", "a.mov", "b.mov", "c.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusUploadTimeout + time.Second)
	selection := &domain.VenusResumeFiles{
		UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{},
		MissingFileIDs: []string{project.Files[1].ID, project.Files[2].ID},
	}
	if _, err := e.give(project, 1); err != nil {
		t.Fatal(err)
	}
	got, err := e.store.ResumeVenusWithFiles(t.Context(), "user:alice", project.ID, selection)
	if err != nil || got.State != domain.VenusGenerating || got.Progress.Uploaded != 2 {
		t.Fatalf("resume with a late upload: %+v %v", got, err)
	}
	if got.Files[1].MissingOnResume || !got.Files[1].Selected || got.Files[1].Upload != "done" || !got.Files[2].MissingOnResume {
		t.Fatalf("late result rolled back or unrelated file kept: %+v", got.Files)
	}
}

func TestOnlyOneTabCanApplyItsVenusResumeSelection(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	project := e.uploadingAs("source", "a.mov", "b.mov")
	e.sweepAfter(app.VenusUploadTimeout + time.Second)
	type result struct {
		selection domain.VenusResumeFiles
		err       error
	}
	ready := make(chan struct{})
	results := make(chan result, 2)
	for i, file := range project.Files {
		selection := domain.VenusResumeFiles{
			UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{file.ID},
			MissingFileIDs: []string{project.Files[1-i].ID},
		}
		go func() {
			<-ready
			_, err := e.store.ResumeVenusWithFiles(ctx, owner, project.ID, &selection)
			results <- result{selection: selection, err: err}
		}()
	}
	close(ready)
	winner, loser := <-results, <-results
	if winner.err != nil {
		winner, loser = loser, winner
	}
	if winner.err != nil || !errors.Is(loser.err, domain.ErrProjectState) {
		t.Fatalf("concurrent resume: winner=%+v loser=%+v", winner, loser)
	}
	got := e.project(owner, project.ID)
	for _, file := range got.Files {
		kept := file.ID == winner.selection.AvailableFileIDs[0]
		if file.Selected != kept || file.MissingOnResume == kept {
			t.Fatalf("file differs from winning selection: %+v", file)
		}
	}
	if err := e.store.ReportVenusUpload(ctx, owner, project.ID, got.UploadAttempt, true); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.ResumeVenusWithFiles(ctx, owner, project.ID, &winner.selection); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("stale selection after another interruption: %v", err)
	}
}

func TestAVideoIsGivenOnlyToAnUploadingProjectsSelectedFile(t *testing.T) {
	e := newUploadEnv(t)
	pending := e.create("user:alice", "p", localFile("p.mov", 2))
	e.lib.add("asset:p", "user:alice", "object:p", 2)
	if _, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", pending.ID, "r1", "asset:p", pending.Files[0].ID); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("pending: %v", err)
	}
	project := e.uploadingAs("k", "a.mov")
	e.lib.add("asset:bob", "user:bob", "object:bob", 2)
	for name, call := range map[string]func() error{
		"another member's video": func() error {
			_, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", project.ID, "r2", "asset:bob", project.Files[0].ID)
			if !errors.Is(err, domain.ErrAssetsRefused) {
				return err
			}
			return nil
		},
		"a file not in the list": func() error {
			_, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", project.ID, "r3", "asset:k:a.mov", "file:x")
			if !errors.Is(err, domain.ErrInvalid) {
				return err
			}
			return nil
		},
		"the sample": func() error {
			_, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", app.VenusSampleID, "r4", "asset:k:a.mov", "file:x")
			if !errors.Is(err, domain.ErrSampleReadOnly) {
				return err
			}
			return nil
		},
	} {
		if err := call(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	e.lib.setDown(true)
	if _, err := e.give(project, 0); !errors.Is(err, domain.ErrPhotosUnavailable) {
		t.Fatalf("library down: %v", err)
	}
	e.lib.setDown(false)
	if _, err := e.give(project, 0); err != nil {
		t.Fatalf("once it is back: %v", err)
	}
	// A key used for another request is a conflict.
	if _, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", project.ID, project.ID+":a.mov", "asset:other", project.Files[0].ID); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("the key again for another video: %v", err)
	}
}

func TestReconcilingKeepsAVenusGrantAndDeletingRevokesIt(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.store.Upkeep(t.Context())
	if len(e.lib.revoked) != 0 {
		t.Fatalf("reconciling revoked %v", e.lib.revoked)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		e.lib.mu.Lock()
		revoked := len(e.lib.revoked)
		e.lib.mu.Unlock()
		if revoked > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the grant was not revoked")
		}
		e.store.Upkeep(t.Context())
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := e.lib.videos["asset:k:a.mov"]; !ok {
		t.Fatal("the video left the library")
	}
}

// A Venus project is kept, with the record that VideoCut made it, before a
// grant is registered for it. Stopped after the registration and before the
// project kept its grant, it takes the grant when it starts again, however
// often, and deleting it revokes the grant; one never given a video has no
// grant and loses nothing.
func TestAVenusGrantRegisteredButNotKeptStaysWithItsProject(t *testing.T) {
	ctx := t.Context()
	e := newUploadEnv(t)
	lib := e.lib
	given := e.uploadingAs("k", "a.mov")
	e.create("user:alice", "m", localFile("b.mov", 2))
	if _, err := lib.Register(ctx, "alice", given.ID, []string{"asset:k:a.mov"}); err != nil {
		t.Fatal(err)
	}
	grant, _ := lib.grantOf(given.ID)
	for range 3 {
		_ = e.store.Close()
		e.store = openStore(t, e.root, lib, e.clock.now)
		e.store.Upkeep(ctx)
	}
	if revoked := lib.revokedGrants(); len(revoked) != 0 {
		t.Fatalf("reconciling revoked %v", revoked)
	}
	if err := e.store.DeleteVenusProject(ctx, "user:alice", given.ID); err != nil {
		t.Fatal(err)
	}
	eventually(t, "deleting the project revokes the grant it took", func() bool {
		return slices.Equal(lib.revokedGrants(), []string{grant.ID})
	})
}

func TestAFileKeepsTheVideoItWasGiven(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	file := project.Files[0].ID
	// Another tab gives the same video under its own key: the one given.
	again, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", project.ID, "tab2", "asset:k:a.mov", file)
	if err != nil || again.AssetID != "asset:k:a.mov" {
		t.Fatalf("the same video again: %+v %v", again, err)
	}
	// It is still a 报到: given just before the sweep would interrupt the
	// project, the project keeps uploading.
	e.clock.advance(app.VenusUploadTimeout - time.Second)
	if _, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", project.ID, "tab2", "asset:k:a.mov", file); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(2 * time.Second)
	if state := e.project("user:alice", project.ID).State; state != domain.VenusUploading {
		t.Fatalf("given again, then swept: %s", state)
	}
	// Another video for it is a conflict, and the grant does not take it.
	e.lib.add("asset:k:other", "user:alice", "object:other", 2)
	if _, err := e.store.AddVenusAsset(t.Context(), "user:alice", "alice", project.ID, "tab3", "asset:k:other", file); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("another video: %v", err)
	}
	if g, _ := e.lib.grantOf(project.ID); g.assets["asset:k:other"] {
		t.Fatalf("the grant took %v", g.assets)
	}
	if got := e.project("user:alice", project.ID).Files[0].AssetID; got != "asset:k:a.mov" {
		t.Fatalf("the file has %q", got)
	}
}

func TestAVideoRefusedOnceRegisteredLeavesTheGrantThatDeletingRevokes(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov")
	// It goes to the trash between the registration and the lookup.
	e.lib.registered = func() { e.lib.trash("asset:k:a.mov") }
	if _, err := e.give(project, 0); !errors.Is(err, domain.ErrAssetsRefused) {
		t.Fatalf("refused: %v", err)
	}
	e.lib.registered = nil
	g, ok := e.lib.grantOf(project.ID)
	if !ok || len(g.assets) != 0 {
		t.Fatalf("grant %+v, %v", g, ok)
	}
	// No video was given, yet the project holds the grant: deleting it revokes it.
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if g, _ := e.lib.grantOf(project.ID); g.revoked {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the grant was not revoked")
		}
		e.store.Upkeep(t.Context())
		time.Sleep(10 * time.Millisecond)
	}
}

func TestGivingAVideoLeavesUpdatedAt(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("k", "a.mov", "b.mov")
	before := e.project("user:alice", project.ID).Updated
	e.clock.advance(time.Minute)
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.clock.advance(time.Minute)
	if _, err := e.give(project, 1); err != nil {
		t.Fatal(err)
	}
	// The upload and the generating it leads to are the server's progress.
	if got := e.project("user:alice", project.ID); got.State != domain.VenusGenerating || !got.Updated.Equal(before) {
		t.Fatalf("after the upload: %s, updated %v, was %v", got.State, got.Updated, before)
	}
}

func TestInterruptedStarCannotBeSkippedAndPrepareKeepsUploadedFiles(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	project := e.create(alice, "source", localFile("a.mov", 2), localFile("b.mov", 2))
	e.lib.add("asset:source:a.mov", alice, "object:a.mov", 2)
	e.keys[project.ID] = "source"
	b := project.Files[1].ID
	if _, err := e.store.SelectVenusFiles(ctx, alice, project.ID, []app.VenusSelection{choose(b, nil, yes())}); err != nil {
		t.Fatal(err)
	}
	project, err := e.store.GenerateVenus(ctx, alice, project.ID, "g")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.give(project, 0); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusUploadTimeout + time.Second)
	selection := &domain.VenusResumeFiles{UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{}, MissingFileIDs: []string{b}}
	if _, err := e.store.ResumeVenusWithFiles(ctx, alice, project.ID, selection); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("missing star: %v", err)
	}
	got, err := e.store.PrepareVenus(ctx, alice, project.ID)
	if err != nil || got.State != domain.VenusPending || !got.Files[1].Starred || !got.Files[1].Selected || got.Files[0].AssetID == "" {
		t.Fatalf("back to preparation: %v %+v", err, got)
	}
	if _, err := e.store.SelectVenusFiles(ctx, alice, project.ID, []app.VenusSelection{choose(b, no(), no())}); err != nil {
		t.Fatal(err)
	}
	got, err = e.store.GenerateVenus(ctx, alice, project.ID, "g2")
	if err != nil || got.State != domain.VenusGenerating || got.Progress.Files != 1 {
		t.Fatalf("regenerate without the file: %v %+v", err, got)
	}
}
