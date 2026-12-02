package app_test

import (
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// venusEnv is a store with its own clock, for Venus's projects.
type venusEnv struct {
	t     *testing.T
	store *app.Store
	clock *clock
}

func newVenusEnv(t *testing.T) *venusEnv {
	t.Helper()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	return &venusEnv{t: t, store: openStore(t, t.TempDir(), newLibrary(), c.now), clock: c}
}

var venusModified = time.Date(2026, 11, 20, 8, 0, 0, 0, time.UTC)

// localFile is a file as the browser tells it: read, shot on day (11-day
// in Beijing) and landscape, or not read yet when day is 0.
func localFile(name string, day int) domain.VenusLocalFile {
	file := domain.VenusLocalFile{Name: name, Size: 1000, ModifiedAt: venusModified}
	if day == 0 {
		return file
	}
	seconds, width, height := 8.0, 1920, 1080
	file.Read, file.Duration, file.Width, file.Height = true, &seconds, &width, &height
	file.TakenAt = fmt.Sprintf("2026-11-%02dT20:00:00+08:00", day)
	return file
}

func failedFile(name string) domain.VenusLocalFile {
	return domain.VenusLocalFile{Name: name, Size: 1000, ModifiedAt: venusModified, ReadFailed: true}
}

func (e *venusEnv) create(owner, key string, files ...domain.VenusLocalFile) domain.VenusProject {
	e.t.Helper()
	project, created, err := e.store.CreateVenusProject(e.t.Context(), owner, key, files)
	if err != nil || !created {
		e.t.Fatalf("CreateVenusProject = %v, created %v", err, created)
	}
	return project
}

func (e *venusEnv) add(owner, id string, files ...domain.VenusLocalFile) domain.VenusProject {
	e.t.Helper()
	project, err := e.store.AddVenusFiles(e.t.Context(), owner, id, files)
	if err != nil {
		e.t.Fatalf("AddVenusFiles = %v", err)
	}
	return project
}

func (e *venusEnv) project(owner, id string) domain.VenusProject {
	e.t.Helper()
	project, err := e.store.VenusProject(e.t.Context(), owner, id)
	if err != nil {
		e.t.Fatalf("VenusProject(%s) = %v", id, err)
	}
	return project
}

func (e *venusEnv) sweepAfter(d time.Duration) {
	e.t.Helper()
	e.clock.advance(d)
	if err := e.store.SweepVenus(e.t.Context()); err != nil {
		e.t.Fatal(err)
	}
}

func choose(fileID string, selected, starred *bool) app.VenusSelection {
	return app.VenusSelection{FileID: fileID, Selected: selected, Starred: starred}
}

func yes() *bool { on := true; return &on }
func no() *bool  { off := false; return &off }

func fileStates(project domain.VenusProject) [][3]any {
	var out [][3]any
	for _, file := range project.Files {
		out = append(out, [3]any{file.Name, file.Selected, file.Starred})
	}
	return out
}

func TestAVenusProjectIsPendingOnceEveryFileIsReadOrFailed(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 0))
	if project.State != domain.VenusImporting || project.FileCount != 2 || project.FilesRead != 1 {
		t.Fatalf("created: %+v", project.VenusSummary)
	}
	b := project.Files[1].ID
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(b, nil, yes())}); err != nil {
		t.Fatal(err)
	}
	// Its reading fails: it is read, and loses its 勾选 and 星标.
	project = e.add("user:alice", project.ID, failedFile("b.mov"))
	if project.State != domain.VenusPending || project.FilesRead != 2 {
		t.Fatalf("after b failed: %+v", project.VenusSummary)
	}
	if file := project.Files[1]; !file.Read || !file.ReadFailed || file.Selected || file.Starred {
		t.Fatalf("failed file: %+v", file)
	}
	for _, change := range []app.VenusSelection{choose(b, yes(), nil), choose(b, nil, yes())} {
		if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{change}); !errors.Is(err, domain.ErrInvalid) {
			t.Fatalf("choosing a failed file: %v", err)
		}
	}
	// Read again, it stays unselected until the page selects it.
	project = e.add("user:alice", project.ID, localFile("b.mov", 3))
	if file := project.Files[1]; file.ReadFailed || file.Selected || file.Duration == nil {
		t.Fatalf("read again: %+v", file)
	}
	project, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(b, yes(), nil)})
	if err != nil || !project.Files[1].Selected {
		t.Fatalf("selected again: %v %+v", err, project.Files[1])
	}
}

func TestAddingFilesLeavesAPendingProjectPendingAndGeneratingWaitsForThem(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 3))
	a := project.Files[0].ID
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(a, nil, yes()), choose(project.Files[1].ID, no(), nil)}); err != nil {
		t.Fatal(err)
	}
	project = e.add("user:alice", project.ID, localFile("c.mov", 0), localFile("d.mov", 0))
	if project.State != domain.VenusPending {
		t.Fatalf("state after adding = %s", project.State)
	}
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); !errors.Is(err, domain.ErrFilesUnread) {
		t.Fatalf("generating with unread files: %v", err)
	}
	// Two minutes without a 报到: only the unread files go.
	e.sweepAfter(app.VenusReportTimeout)
	project = e.project("user:alice", project.ID)
	want := [][3]any{{"a.mov", true, true}, {"b.mov", false, false}}
	if project.State != domain.VenusPending || !slices.Equal(fileStates(project), want) {
		t.Fatalf("after the sweep: %s %v", project.State, fileStates(project))
	}
	if project, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); err != nil || project.State != domain.VenusUploading {
		t.Fatalf("generating = %v, %s", err, project.State)
	}
}

func TestGeneratingWantsAFileSelected(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", failedFile("a.mov"))
	if project.State != domain.VenusPending || project.Files[0].Selected {
		t.Fatalf("a list that failed: %+v", project)
	}
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); !errors.Is(err, domain.ErrNothingSelected) {
		t.Fatalf("generating with nothing selected: %v", err)
	}
	importing := e.create("user:alice", "k2", localFile("b.mov", 0))
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", importing.ID, "g2"); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("generating while importing: %v", err)
	}
}

func TestAVenusProjectIsNamedByItsSelectedFilesUntilItGenerates(t *testing.T) {
	e := newVenusEnv(t)
	first := e.create("user:alice", "k1", localFile("a.mov", 2), localFile("b.mov", 7), localFile("c.mov", 0))
	if first.Name != "11-02至11-07·2天" {
		t.Fatalf("name = %q", first.Name)
	}
	first, err := e.store.SelectVenusFiles(t.Context(), "user:alice", first.ID, []app.VenusSelection{choose(first.Files[1].ID, no(), nil)})
	if err != nil || first.Name != "11-02·1天" {
		t.Fatalf("after taking b out: %v %q", err, first.Name)
	}
	// Another of the same day takes a number; another member's does not.
	second := e.create("user:alice", "k2", localFile("d.mov", 2))
	bobs := e.create("user:bob", "k2", localFile("d.mov", 2))
	if second.Name != "11-02·1天（2）" || bobs.Name != "11-02·1天" {
		t.Fatalf("names = %q, %q", second.Name, bobs.Name)
	}
	unknown := e.create("user:alice", "k3", localFile("e.mov", 0))
	if unknown.Name != "未知日期" {
		t.Fatalf("name without a day = %q", unknown.Name)
	}
	// Read, c's day counts while the project is pending; generating fixes
	// the name, and the next project of those days takes a number.
	first = e.add("user:alice", first.ID, localFile("c.mov", 4))
	if first.Name != "11-02至11-04·2天" {
		t.Fatalf("name with c = %q", first.Name)
	}
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", first.ID, "g"); err != nil {
		t.Fatal(err)
	}
	third := e.create("user:alice", "k4", localFile("f.mov", 2), localFile("g.mov", 4))
	if third.Name != "11-02至11-04·2天（2）" || e.project("user:alice", first.ID).Name != "11-02至11-04·2天" {
		t.Fatalf("names = %q, %q", third.Name, e.project("user:alice", first.ID).Name)
	}
}

func TestAVenusProjectHasAtMost200FilesOf4GiB(t *testing.T) {
	e := newVenusEnv(t)
	many := make([]domain.VenusLocalFile, 201)
	for i := range many {
		many[i] = localFile(fmt.Sprintf("%03d.mov", i), 2)
	}
	if _, _, err := e.store.CreateVenusProject(t.Context(), "user:alice", "k", many); !errors.Is(err, domain.ErrTooManyFiles) {
		t.Fatalf("201 files: %v", err)
	}
	// The same file twice counts once.
	project := e.create("user:alice", "k", append(many[:200:200], many[0])...)
	if project.FileCount != 200 {
		t.Fatalf("fileCount = %d", project.FileCount)
	}
	if _, err := e.store.AddVenusFiles(t.Context(), "user:alice", project.ID, many[200:]); !errors.Is(err, domain.ErrTooManyFiles) {
		t.Fatalf("the 201st: %v", err)
	}
	huge := localFile("huge.mov", 2)
	huge.Size = domain.MaxVenusFileBytes + 1
	if _, err := e.store.AddVenusFiles(t.Context(), "user:alice", project.ID, []domain.VenusLocalFile{many[0], huge}); !errors.Is(err, domain.ErrFileTooLarge) {
		t.Fatalf("a file past 4 GiB: %v", err)
	}
	// A refused request changes nothing.
	if got := e.project("user:alice", project.ID).FileCount; got != 200 {
		t.Fatalf("fileCount after refusals = %d", got)
	}
}

// Files chosen again after a reload are told by name, size and
// modification time: they are the files already in the list.
func TestFilesChosenAgainAreMatchedByNameSizeAndModificationTime(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 0))
	a, b := project.Files[0].ID, project.Files[1].ID
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(a, nil, yes())}); err != nil {
		t.Fatal(err)
	}
	again := localFile("b.mov", 5)
	again.ModifiedAt = venusModified.In(time.FixedZone("CST", 8*3600))
	other := localFile("b.mov", 5)
	other.Size = 1001
	project = e.add("user:alice", project.ID, localFile("a.mov", 0), again, other)
	if len(project.Files) != 3 || project.Files[0].ID != a || project.Files[1].ID != b || !project.Files[1].Read {
		t.Fatalf("files = %+v", project.Files)
	}
	if !project.Files[0].Starred || !project.Files[0].Read {
		t.Fatalf("a told again unread: %+v", project.Files[0])
	}
}

func TestRequestsThatChangeAProjectCountAsAReport(t *testing.T) {
	e := newVenusEnv(t)
	importing := e.create("user:alice", "k1", localFile("a.mov", 0), localFile("b.mov", 0))
	e.clock.advance(90 * time.Second)
	e.add("user:alice", importing.ID, localFile("a.mov", 2))
	e.sweepAfter(90 * time.Second)
	if got := e.project("user:alice", importing.ID); got.State != domain.VenusImporting {
		t.Fatalf("importing after POST .../files: %s", got.State)
	}
	if err := e.store.ReportVenus(t.Context(), "user:alice", importing.ID); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout - time.Second)
	e.project("user:alice", importing.ID)
	e.sweepAfter(time.Second)
	if _, err := e.store.VenusProject(t.Context(), "user:alice", importing.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("importing two minutes without a report: %v", err)
	}

	// Pending with every file read needs none; generating is the first.
	uploading := e.create("user:alice", "k2", localFile("c.mov", 2))
	e.sweepAfter(10 * time.Minute)
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", uploading.ID, "g"); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout - time.Second)
	if got := e.project("user:alice", uploading.ID).State; got != domain.VenusUploading {
		t.Fatalf("uploading after generate: %s", got)
	}
	e.sweepAfter(time.Second)
	if got := e.project("user:alice", uploading.ID).State; got != domain.VenusUploadInterrupted {
		t.Fatalf("uploading two minutes without a report: %s", got)
	}
}

func TestARepeatedRequestKeyAnswersTheSameProject(t *testing.T) {
	e := newVenusEnv(t)
	files := []domain.VenusLocalFile{localFile("a.mov", 2)}
	project := e.create("user:alice", "k", files...)
	again, created, err := e.store.CreateVenusProject(t.Context(), "user:alice", "k", files)
	if err != nil || created || again.ID != project.ID {
		t.Fatalf("again: %v %v %s", err, created, again.ID)
	}
	if _, _, err := e.store.CreateVenusProject(t.Context(), "user:alice", "k", []domain.VenusLocalFile{localFile("b.mov", 2)}); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("the key with other files: %v", err)
	}
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "k"); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("the create's key to generate: %v", err)
	}
	first, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g")
	if err != nil {
		t.Fatal(err)
	}
	e.clock.advance(time.Minute)
	repeated, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g")
	if err != nil || repeated.State != domain.VenusUploading || !repeated.Updated.Equal(first.Updated) {
		t.Fatalf("generate again: %v %s %v", err, repeated.State, repeated.Updated)
	}
}

func TestTheListIsTheMostRecentlyChangedFirstAndTheSampleLast(t *testing.T) {
	e := newVenusEnv(t)
	older := e.create("user:alice", "k1", localFile("a.mov", 2))
	e.clock.advance(time.Second)
	newer := e.create("user:alice", "k2", localFile("b.mov", 3))
	e.create("user:bob", "k3", localFile("c.mov", 3))
	ids := func() []string {
		items, err := e.store.VenusProjects(t.Context(), "user:alice")
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, item := range items {
			out = append(out, item.ID)
		}
		return out
	}
	if got := ids(); !slices.Equal(got, []string{newer.ID, older.ID, app.VenusSampleID}) {
		t.Fatalf("list = %v", got)
	}
	e.clock.advance(time.Second)
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", older.ID, []app.VenusSelection{choose(older.Files[0].ID, nil, yes())}); err != nil {
		t.Fatal(err)
	}
	if got := ids(); !slices.Equal(got, []string{older.ID, newer.ID, app.VenusSampleID}) {
		t.Fatalf("list after a change = %v", got)
	}
	// Another member's project is not found, as a missing one.
	if _, err := e.store.VenusProject(t.Context(), "user:bob", older.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob reading alice's: %v", err)
	}
}

func TestTheSampleReadsOnly(t *testing.T) {
	e := newVenusEnv(t)
	sample := e.project("user:alice", app.VenusSampleID)
	if !sample.Sample || sample.State != domain.VenusReady || sample.Film == nil || sample.Film.Duration != 30 {
		t.Fatalf("sample = %+v", sample)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", app.VenusSampleID); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("deleting the sample: %v", err)
	}
	if _, err := e.store.AddVenusFiles(t.Context(), "user:alice", app.VenusSampleID, []domain.VenusLocalFile{localFile("a.mov", 2)}); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("adding to the sample: %v", err)
	}
}

func TestDeletingAVenusProjectForgetsIt(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2))
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); err != nil {
		t.Fatal(err)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:bob", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob deleting alice's: %v", err)
	}
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", project.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusProject(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("read after deleting: %v", err)
	}
	// Its request keys went with it.
	if again := e.create("user:alice", "k", localFile("a.mov", 2)); again.ID == project.ID {
		t.Fatal("the deleted project came back")
	}
	if err := e.store.RemoveAccount(t.Context(), "user:alice"); err != nil {
		t.Fatal(err)
	}
	if items, err := e.store.VenusProjects(t.Context(), "user:alice"); err != nil || len(items) != 1 {
		t.Fatalf("after removing the account: %v %+v", err, items)
	}
}

func TestAnAutomaticAspectFollowsTheSelectionUntilGenerating(t *testing.T) {
	e := newVenusEnv(t)
	portrait := func(name string) domain.VenusLocalFile {
		file := localFile(name, 2)
		width, height := 1080, 1920
		file.Width, file.Height = &width, &height
		return file
	}
	project := e.create("user:alice", "k", portrait("a.mov"), portrait("b.mov"), localFile("c.mov", 2))
	if project.Settings.Aspect != domain.VenusPortrait || project.Settings.AspectMode != domain.VenusAspectAuto {
		t.Fatalf("settings = %+v", project.Settings)
	}
	project, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(project.Files[0].ID, no(), nil)})
	if err != nil || project.Settings.Aspect != domain.VenusLandscape {
		t.Fatalf("one each way: %v %+v", err, project.Settings)
	}
}

func TestSkippingTheLastFileDeletesTheProject(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 0), localFile("b.mov", 0))
	left, dropped, err := e.store.RemoveVenusFile(t.Context(), "user:alice", project.ID, project.Files[0].ID)
	if err != nil || dropped || len(left.Files) != 1 {
		t.Fatalf("skipping one of two: %v %v %+v", err, dropped, left.VenusSummary)
	}
	if _, dropped, err := e.store.RemoveVenusFile(t.Context(), "user:alice", project.ID, project.Files[1].ID); err != nil || !dropped {
		t.Fatalf("skipping the last: %v %v", err, dropped)
	}
	if _, err := e.store.VenusProject(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("read after skipping the last: %v", err)
	}

	// A pending project the sweep leaves without files goes too.
	pending := e.create("user:alice", "k2", localFile("c.mov", 2))
	pending = e.add("user:alice", pending.ID, localFile("d.mov", 0))
	if _, _, err := e.store.RemoveVenusFile(t.Context(), "user:alice", pending.ID, pending.Files[0].ID); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout)
	if _, err := e.store.VenusProject(t.Context(), "user:alice", pending.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("pending with only unread files, swept: %v", err)
	}
}

func TestAReportForAProjectGoneIsNotFound(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 0))
	if err := e.store.ReportVenus(t.Context(), "user:bob", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("bob reporting for alice's: %v", err)
	}
	e.sweepAfter(app.VenusReportTimeout)
	if err := e.store.ReportVenus(t.Context(), "user:alice", project.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("reporting for one swept away: %v", err)
	}
	if err := e.store.ReportVenus(t.Context(), "user:alice", app.VenusSampleID); err != nil {
		t.Fatalf("reporting for the sample: %v", err)
	}
}

func TestAMemberKeepsAtMost999Projects(t *testing.T) {
	e := newVenusEnv(t)
	var last domain.VenusProject
	for i := range domain.MaxVenusProjects {
		last = e.create("user:alice", fmt.Sprintf("k%d", i), localFile("a.mov", 2))
	}
	more := []domain.VenusLocalFile{localFile("b.mov", 2)}
	if _, _, err := e.store.CreateVenusProject(t.Context(), "user:alice", "more", more); !errors.Is(err, domain.ErrTooManyProjects) {
		t.Fatalf("the 1000th: %v", err)
	}
	// Another member is not held by it, and deleting one makes room.
	e.create("user:bob", "more", more...)
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", last.ID); err != nil {
		t.Fatal(err)
	}
	e.create("user:alice", "more", more...)
}

func TestAStarredFileIsAlwaysSelected(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 2))
	a, b := project.Files[0].ID, project.Files[1].ID
	selection := func(changes ...app.VenusSelection) domain.VenusProject {
		t.Helper()
		project, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, changes)
		if err != nil {
			t.Fatal(err)
		}
		return project
	}
	selection(choose(a, no(), nil))
	// Starring an unselected file selects it.
	project = selection(choose(a, nil, yes()))
	if got := fileStates(project)[0]; got != [3]any{"a.mov", true, true} {
		t.Fatalf("starred: %v", got)
	}
	// Leaving a starred file out unstars it, alone or with its day.
	project = selection(choose(a, no(), nil), choose(b, no(), nil))
	if got := fileStates(project); !slices.Equal(got, [][3]any{{"a.mov", false, false}, {"b.mov", false, false}}) {
		t.Fatalf("left out: %v", got)
	}
	// Both at once cannot be.
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(a, no(), yes())}); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("starred and left out: %v", err)
	}
}
