package app_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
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

func undatedFile(name string) domain.VenusLocalFile {
	file := localFile(name, 1)
	file.TakenAt = ""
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
	// Its reading fails: it is read, loses selection, and retains its star.
	project = e.add("user:alice", project.ID, failedFile("b.mov"))
	if project.State != domain.VenusPending || project.FilesRead != 2 {
		t.Fatalf("after b failed: %+v", project.VenusSummary)
	}
	if file := project.Files[1]; !file.Read || !file.ReadFailed || file.Selected || !file.Starred {
		t.Fatalf("failed file: %+v", file)
	}
	for _, change := range []app.VenusSelection{choose(b, yes(), nil), choose(b, nil, yes())} {
		if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{change}); !errors.Is(err, domain.ErrInvalid) {
			t.Fatalf("choosing a failed file: %v", err)
		}
	}
	// Read again, it stays unselected until the page selects it.
	project = e.add("user:alice", project.ID, localFile("b.mov", 3))
	if file := project.Files[1]; file.ReadFailed || file.Selected || !file.Starred || file.Duration == nil {
		t.Fatalf("read again: %+v", file)
	}
	project, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(b, yes(), nil)})
	if err != nil || !project.Files[1].Selected {
		t.Fatalf("selected again: %v %+v", err, project.Files[1])
	}
}

func TestStarredFilesRequireConfirmationBeforeGenerating(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 2), localFile("b.mov", 3))
	b := project.Files[1].ID
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(b, no(), yes())}); err != nil {
		t.Fatal(err)
	}
	if got, want := fileStates(e.project("user:alice", project.ID)), [][3]any{{"a.mov", true, false}, {"b.mov", false, true}}; !slices.Equal(got, want) {
		t.Fatalf("separate starred state: %v", got)
	}
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g"); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("generated without confirming the star: %v", err)
	}
	if _, err := e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(b, yes(), nil)}); err != nil {
		t.Fatal(err)
	}
	got, err := e.store.GenerateVenus(t.Context(), "user:alice", project.ID, "g")
	if err != nil || !got.Files[1].Selected || !got.Files[1].Starred {
		t.Fatalf("confirmed: %v %+v", err, got)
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

func TestVenusProjectNameIsAssignedOnceAndRenamableWhileUploading(t *testing.T) {
	e := newVenusEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	first := e.create(owner, "k1", localFile("a.mov", 2), localFile("b.mov", 7), localFile("c.mov", 0))
	selected, err := e.store.SelectVenusFiles(ctx, owner, first.ID, []app.VenusSelection{choose(first.Files[1].ID, no(), nil)})
	if err != nil || selected.Name != "新的旅行 1" {
		t.Fatalf("selection: %v %q", err, selected.Name)
	}
	first = e.add(owner, first.ID, localFile("c.mov", 4))
	if first.Name != "11月2日至7日·3天" {
		t.Fatalf("read: %q", first.Name)
	}
	second := e.create(owner, "k2", localFile("d.mov", 2))
	bobs := e.create("user:bob", "k2", localFile("d.mov", 2))
	if second.Name != "11月2日" || bobs.Name != "11月2日" {
		t.Fatalf("names = %q, %q", second.Name, bobs.Name)
	}
	current, err := e.store.GenerateVenus(ctx, owner, first.ID, "g")
	if err != nil {
		t.Fatal(err)
	}
	e.clock.advance(time.Second)
	rename := func(name string) domain.VenusProject {
		t.Helper()
		work, err := e.store.SetVenusSettings(ctx, owner, first.ID, app.VenusSettingsChange{Name: &name})
		if err != nil || work.State != current.State || work.UploadAttempt != current.UploadAttempt {
			t.Fatalf("rename: %v %+v", err, work)
		}
		return work
	}
	if got := rename("  11月2日至7日·3天   "); !got.Updated.Equal(current.Updated) {
		t.Fatal("an unchanged name changed the edit time")
	}
	if got := rename(second.Name); got.Name != second.Name || !got.Updated.After(current.Updated) {
		t.Fatalf("duplicate name or edit time: %+v", got)
	}
	rename("新的旅行 7")
	if name := e.create(owner, "k3", undatedFile("f.mov")).Name; name != "新的旅行 8" {
		t.Fatal(name)
	}
	for _, name := range []string{"  ", strings.Repeat("雪", 61), "a\nb"} {
		if _, err := e.store.SetVenusSettings(ctx, owner, first.ID, app.VenusSettingsChange{Name: &name}); !errors.Is(err, domain.ErrInvalid) {
			t.Fatalf("%q: %v", name, err)
		}
	}
}

// Local files are read after their project is made: it takes its days once,
// when all are read, and never in place of a name the member gave.
func TestAVenusProjectIsNamedByItsDaysOnceItsFilesAreRead(t *testing.T) {
	e := newVenusEnv(t)
	const owner = "user:alice"
	named := func(what string, project domain.VenusProject, want string) {
		t.Helper()
		if project.Name != want {
			t.Fatalf("%s: %q, want %q", what, project.Name, want)
		}
	}
	rename := func(id, name string) {
		t.Helper()
		if _, err := e.store.SetVenusSettings(t.Context(), owner, id, app.VenusSettingsChange{Name: &name}); err != nil {
			t.Fatal(err)
		}
	}

	first := e.create(owner, "one", localFile("a.mov", 0), localFile("b.mov", 0))
	named("made", first, "新的旅行 1")
	named("one of two read", e.add(owner, first.ID, localFile("a.mov", 2)), "新的旅行 1")
	named("all read", e.add(owner, first.ID, localFile("b.mov", 3)), "11月2日至3日·2天")
	named("more added", e.add(owner, first.ID, localFile("c.mov", 9)), "11月2日至3日·2天")
	changed, err := e.store.SelectVenusFiles(t.Context(), owner, first.ID, []app.VenusSelection{choose(first.Files[0].ID, no(), nil)})
	if err != nil {
		t.Fatal(err)
	}
	named("one deselected", changed, "11月2日至3日·2天")

	// The same days take a number; the create told again makes no other.
	files := []domain.VenusLocalFile{localFile("a.mov", 2), localFile("b.mov", 3)}
	second := e.create(owner, "two", files...)
	named("the same days", second, "11月2日至3日·2天 2")
	again, created, err := e.store.CreateVenusProject(t.Context(), owner, "two", files)
	if err != nil || created || again.ID != second.ID {
		t.Fatalf("again: %v %v %s", err, created, again.ID)
	}
	named("again", again, "11月2日至3日·2天 2")

	// Renamed while importing, even to the name it had, it keeps that.
	for i, name := range []string{"云南", "新的旅行 1"} {
		project := e.create(owner, fmt.Sprint("renamed", i), localFile("a.mov", 0))
		named("importing", project, "新的旅行 1")
		rename(project.ID, name)
		named("read after "+name, e.add(owner, project.ID, localFile("a.mov", 2)), name)
	}

	// Without a day it stays as it is, and a later video's does not name it.
	undated := e.create(owner, "undated", undatedFile("a.mov"), failedFile("b.mov"))
	named("undated", undated, "新的旅行 2")
	named("a dated one added", e.add(owner, undated.ID, localFile("c.mov", 2)), "新的旅行 2")

	// The page went away: the sweep settles it on what was read.
	lapsed := e.create(owner, "lapsed", localFile("a.mov", 12), localFile("b.mov", 0))
	named("importing", lapsed, "新的旅行 3")
	e.sweepAfter(app.VenusReportTimeout + time.Second)
	named("swept", e.project(owner, lapsed.ID), "11月12日")
}

func TestAFolderNamesItsVenusProjectForGood(t *testing.T) {
	e := newVenusEnv(t)
	project, _, err := e.store.CreateVenusProjectWithImport(t.Context(), "user:alice", "k", "", "云南", []domain.VenusLocalFile{localFile("a.mov", 0)})
	if err != nil || project.Name != "云南" {
		t.Fatalf("%v %q", err, project.Name)
	}
	if project = e.add("user:alice", project.ID, localFile("a.mov", 2)); project.Name != "云南" {
		t.Fatalf("read: %q", project.Name)
	}
}

// A NAS video's time comes in UTC: its day is the member's.
func TestAVenusProjectIsNamedInTheMembersTimeZone(t *testing.T) {
	e := newVenusEnv(t)
	file := localFile("a.mov", 2)
	file.TakenAt = "2026-11-06T22:30:00Z"
	for zone, want := range map[string]string{"Asia/Shanghai": "11月7日", "America/New_York": "11月6日"} {
		project, _, err := e.store.CreateVenusWithSources(t.Context(), "user:"+zone, "", "k", "", "", zone, []domain.VenusLocalFile{file})
		if err != nil || project.Name != want {
			t.Errorf("%s: %v %q, want %q", zone, err, project.Name, want)
		}
	}
	if _, _, err := e.store.CreateVenusWithSources(t.Context(), "user:nowhere", "", "k", "", "", "../Nowhere", []domain.VenusLocalFile{file}); err != nil {
		t.Errorf("an unknown zone refused the project: %v", err)
	}
}

func TestVenusCanDeselectAllThenGenerateOne(t *testing.T) {
	e := newVenusEnv(t)
	ctx := t.Context()
	const owner = "user:alice"
	p := e.create(owner, "new", localFile("a.mov", 2))
	selectFile := func(value bool) {
		t.Helper()
		changed, err := e.store.SelectVenusFiles(ctx, owner, p.ID, []app.VenusSelection{choose(p.Files[0].ID, &value, nil)})
		if err != nil || changed.Files[0].Selected != value {
			t.Fatalf("select %v: %v %+v", value, err, changed)
		}
	}
	selectFile(false)
	if _, err := e.store.GenerateVenus(ctx, owner, p.ID, "empty"); !errors.Is(err, domain.ErrNothingSelected) {
		t.Fatal(err)
	}
	selectFile(true)
	if _, err := e.store.GenerateVenus(ctx, owner, p.ID, "one"); err != nil {
		t.Fatal(err)
	}
}

func TestVenusFolderIsPartOfTheCreateRequest(t *testing.T) {
	e := newVenusEnv(t)
	create := func(key, folder string) (domain.VenusProject, bool, error) {
		return e.store.CreateVenusProjectWithImport(t.Context(), "user:alice", key, "", folder, []domain.VenusLocalFile{localFile("a.mov", 0)})
	}
	first, made, err := create("one", "周末")
	if err != nil || !made || first.Name != "周末" {
		t.Fatalf("%v %v %q", err, made, first.Name)
	}
	again, made, err := create("one", "周末")
	if err != nil || made || again.ID != first.ID {
		t.Fatalf("%v %v %q", err, made, again.ID)
	}
	if _, _, err := create("one", "其他"); !errors.Is(err, domain.ErrConflict) {
		t.Fatal(err)
	}
	second, made, err := create("two", "周末")
	if err != nil || !made || second.Name != "周末 2" {
		t.Fatalf("%v %v %q", err, made, second.Name)
	}
	if _, _, err := create("three", "path/folder"); !errors.Is(err, domain.ErrInvalid) {
		t.Fatal(err)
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
	before := e.project("user:alice", importing.ID)
	e.clock.advance(time.Second)
	if got := e.project("user:alice", importing.ID); len(got.Files) != 2 {
		t.Fatalf("before the sweep: %+v", got)
	}
	list, err := e.store.VenusProjects(t.Context(), "user:alice")
	if err != nil || len(list) != 2 || list[0].ID != importing.ID {
		t.Fatalf("draft absent before sweep: %+v %v", list, err)
	}
	e.sweepAfter(0)
	if got := e.project("user:alice", importing.ID); got.State != domain.VenusPending || len(got.Files) != 1 || got.Files[0].ID != before.Files[0].ID || !got.Updated.Equal(before.Updated) {
		t.Fatalf("partial import lost after sweep: %+v", got)
	}

	// Pending with every file read needs none; generating is the first.
	uploading := e.create("user:alice", "k2", localFile("c.mov", 2))
	e.sweepAfter(10 * time.Minute)
	if _, err := e.store.GenerateVenus(t.Context(), "user:alice", uploading.ID, "g"); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusUploadTimeout - time.Second)
	if got := e.project("user:alice", uploading.ID).State; got != domain.VenusUploading {
		t.Fatalf("uploading after generate: %s", got)
	}
	e.sweepAfter(time.Second)
	if got := e.project("user:alice", uploading.ID).State; got != domain.VenusUploadInterrupted {
		t.Fatalf("uploading past its deadline: %s", got)
	}
}

// Without a ready clip, an import is dropped after two minutes without a 报到,
// also before the sweep comes for it: it is not listed or found, and a late
// 报到 or file does not bring it back (#719 review).
func TestALapsedImportingProjectIsGoneBeforeItIsSwept(t *testing.T) {
	e := newVenusEnv(t)
	importing := e.create("user:alice", "k", localFile("a.mov", 0))
	e.clock.advance(app.VenusReportTimeout)
	if _, err := e.store.VenusProject(t.Context(), "user:alice", importing.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("GET = %v, want not found", err)
	}
	list, err := e.store.VenusProjects(t.Context(), "user:alice")
	if err != nil || len(list) != 1 || list[0].ID != app.VenusSampleID {
		t.Fatalf("list = %+v, %v; want the sample alone", list, err)
	}
	if _, err := e.store.AddVenusFiles(t.Context(), "user:alice", importing.ID, []domain.VenusLocalFile{localFile("a.mov", 2)}); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("POST .../files = %v, want not found", err)
	}
	if err := e.store.ReportVenus(t.Context(), "user:alice", importing.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("a late 报到 = %v, want not found", err)
	}
	// Its create again is no different (#719 review, 12-04).
	if _, _, err := e.store.CreateVenusProject(t.Context(), "user:alice", "k", []domain.VenusLocalFile{localFile("a.mov", 0)}); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("its create again = %v, want not found", err)
	}
	// The sweep removes it as it would have.
	e.sweepAfter(0)
	if err := e.store.DeleteVenusProject(t.Context(), "user:alice", importing.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("after the sweep: %v", err)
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
	if _, err := e.store.AddVenusFiles(t.Context(), "user:alice", app.VenusSampleID, []domain.VenusLocalFile{localFile("a.mov", 2)}); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("adding to the sample: %v", err)
	}
}

// Every member shares the one sample: deleting it takes it out of that
// member's list alone (PRD v0.5), and leaves it as it is.
func TestDeletingTheSampleHidesItFromThatMemberAlone(t *testing.T) {
	e := newVenusEnv(t)
	listed := func(owner string) []string {
		t.Helper()
		items, err := e.store.VenusProjects(t.Context(), owner)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, item := range items {
			out = append(out, item.ID)
		}
		return out
	}
	own := e.create("user:alice", "k", localFile("a.mov", 2))
	for range 2 { // deleting it again is no different
		if err := e.store.DeleteVenusProject(t.Context(), "user:alice", app.VenusSampleID); err != nil {
			t.Fatalf("deleting the sample: %v", err)
		}
	}
	if got := listed("user:alice"); !slices.Equal(got, []string{own.ID}) {
		t.Fatalf("alice's list = %v", got)
	}
	if got := listed("user:bob"); !slices.Equal(got, []string{app.VenusSampleID}) {
		t.Fatalf("bob's list = %v", got)
	}
	// Its link still opens it, and it is still read only.
	if sample := e.project("user:alice", app.VenusSampleID); !sample.Sample || sample.Film == nil {
		t.Fatalf("sample = %+v", sample)
	}
	if _, err := e.store.AddVenusFiles(t.Context(), "user:alice", app.VenusSampleID, []domain.VenusLocalFile{localFile("b.mov", 2)}); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("adding to the sample: %v", err)
	}
	// The account goes, and with it that they deleted it.
	if err := e.store.RemoveAccount(t.Context(), "user:alice"); err != nil {
		t.Fatal(err)
	}
	if got := listed("user:alice"); !slices.Equal(got, []string{app.VenusSampleID}) {
		t.Fatalf("after removing the account: %v", got)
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
	if project.Settings.Aspect != domain.VenusLandscape || project.Settings.AspectMode != "manual" {
		t.Fatalf("default settings = %+v", project.Settings)
	}
	auto := domain.VenusAspectAuto
	project, err := e.store.SetVenusSettings(t.Context(), "user:alice", project.ID, app.VenusSettingsChange{AspectMode: &auto})
	if err != nil || project.Settings.Aspect != domain.VenusPortrait || project.Settings.AspectMode != domain.VenusAspectAuto {
		t.Fatalf("settings = %+v", project.Settings)
	}
	project, err = e.store.SelectVenusFiles(t.Context(), "user:alice", project.ID, []app.VenusSelection{choose(project.Files[0].ID, no(), nil)})
	if err != nil || project.Settings.Aspect != domain.VenusLandscape {
		t.Fatalf("one each way: %v %+v", err, project.Settings)
	}
}

func TestBackToAnAutomaticAspectWithNoSidesIsLandscape(t *testing.T) {
	e := newVenusEnv(t)
	project := e.create("user:alice", "k", localFile("a.mov", 0))
	portrait := domain.VenusPortrait
	project, err := e.store.SetVenusSettings(t.Context(), "user:alice", project.ID, app.VenusSettingsChange{Aspect: &portrait})
	if err != nil || project.Settings.Aspect != domain.VenusPortrait {
		t.Fatalf("chosen by hand: %v %+v", err, project.Settings)
	}
	auto := domain.VenusAspectAuto
	project, err = e.store.SetVenusSettings(t.Context(), "user:alice", project.ID, app.VenusSettingsChange{AspectMode: &auto})
	if err != nil || project.Settings.Aspect != domain.VenusLandscape || project.Settings.AspectMode != domain.VenusAspectAuto {
		t.Fatalf("back to automatic, nothing read: %v %+v", err, project.Settings)
	}
}

func TestCancelVenusImportProtectsOtherWindowsAndRepeatedRequests(t *testing.T) {
	e := newVenusEnv(t)
	const owner = "user:alice"
	p := e.create(owner, "cancel", localFile("a.mov", 0), localFile("b.mov", 0), failedFile("c.mov"))
	ids := []string{p.Files[0].ID, p.Files[1].ID, p.Files[2].ID}
	for _, invalid := range [][]string{nil, {""}, {ids[0], ids[0]}, make([]string, domain.MaxVenusFiles+1)} {
		if _, _, err := e.store.CancelVenusImport(t.Context(), owner, p.ID, invalid); !errors.Is(err, domain.ErrInvalid) {
			t.Fatalf("invalid request: %v", err)
		}
	}
	// A second window finishes one of the requested files, adds a new
	// unread file and changes the settings while the dialog is open.
	latest := e.add(owner, p.ID, localFile("a.mov", 1), localFile("new.mov", 0))
	portrait := domain.VenusPortrait
	if _, err := e.store.SetVenusSettings(t.Context(), owner, p.ID, app.VenusSettingsChange{Aspect: &portrait}); err != nil {
		t.Fatal(err)
	}
	cancel := func() domain.VenusProject {
		t.Helper()
		left, dropped, err := e.store.CancelVenusImport(t.Context(), owner, p.ID, ids)
		if err != nil || dropped || left.Settings.Aspect != portrait || len(left.Files) != 2 ||
			left.Files[0].ID != ids[0] || !left.Files[0].Read || left.Files[1].ID != latest.Files[3].ID {
			t.Fatalf("cancellation: %v dropped %v %+v", err, dropped, left)
		}
		return left
	}
	left := cancel()
	e.clock.advance(time.Second)
	if again := cancel(); !again.Updated.Equal(left.Updated) {
		t.Fatalf("repeated cancellation changed updatedAt: %v -> %v", left.Updated, again.Updated)
	}
	readded := e.add(owner, p.ID, localFile("b.mov", 0))
	if again, _, err := e.store.CancelVenusImport(t.Context(), owner, p.ID, ids); err != nil ||
		len(again.Files) != 3 || again.Files[2].ID != readded.Files[2].ID {
		t.Fatalf("repeated cancellation affected a re-added file: %v %+v", err, again)
	}
}

func TestCancelVenusImportRemovesOnlyAnEmptyProject(t *testing.T) {
	e := newVenusEnv(t)
	const owner = "user:alice"
	files := make([]domain.VenusLocalFile, domain.MaxVenusFiles)
	for i := range files {
		files[i] = localFile(fmt.Sprintf("pending-%d.mov", i), 0)
	}
	p := e.create(owner, "cancel-full", files...)
	ids := make([]string, len(p.Files))
	for i, f := range p.Files {
		ids[i] = f.ID
	}
	if _, dropped, err := e.store.CancelVenusImport(t.Context(), owner, p.ID, ids); err != nil || !dropped {
		t.Fatalf("cancelling a full project: %v dropped %v", err, dropped)
	}
	if _, _, err := e.store.CancelVenusImport(t.Context(), owner, p.ID, ids); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("already deleted: %v", err)
	}
}

func TestIgnoringReadFailuresFreesTheWholeListAndProtectsRetriedFiles(t *testing.T) {
	e := newVenusEnv(t)
	const owner = "user:alice"
	failed := make([]domain.VenusLocalFile, domain.MaxVenusFiles)
	for i := range failed {
		failed[i] = failedFile(fmt.Sprintf("broken-%d.mov", i))
	}
	p := e.create(owner, "full", failed...)
	first := p.Files[0].ID
	if _, err := e.store.IgnoreVenusReadFailures(t.Context(), "user:bob", p.ID, first); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another member: %v", err)
	}
	empty, err := e.store.IgnoreVenusReadFailures(t.Context(), owner, p.ID, first)
	if err != nil || empty.State != domain.VenusPending || empty.Files == nil || len(empty.Files) != 0 || empty.FileCount != 0 {
		t.Fatalf("ignoring a full list of failures: %v %+v", err, empty.VenusSummary)
	}
	again := e.add(owner, p.ID, failed[0], failed[1], localFile("waiting.mov", 0))
	retried := e.add(owner, p.ID, localFile(failed[0].Name, 1))
	if _, err := e.store.IgnoreVenusReadFailures(t.Context(), owner, p.ID, again.Files[0].ID); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("the named file recovered: %v", err)
	}
	kept, err := e.store.IgnoreVenusReadFailures(t.Context(), owner, p.ID, again.Files[1].ID)
	if err != nil || len(kept.Files) != 2 || kept.Files[0].ID != retried.Files[0].ID ||
		kept.Files[0].ReadFailed || kept.Files[1].ID != again.Files[2].ID || kept.Files[1].Read {
		t.Fatalf("retaining only recovered and unread files: %v %+v", err, kept)
	}
}

func TestIgnoringTheLastReadFailureKeepsAnEditableDraft(t *testing.T) {
	e := newVenusEnv(t)
	const owner = "user:alice"
	project := e.create(owner, "failed", failedFile("bad.mov"))
	portrait := domain.VenusPortrait
	project, err := e.store.SetVenusSettings(t.Context(), owner, project.ID, app.VenusSettingsChange{Aspect: &portrait})
	if err != nil {
		t.Fatal(err)
	}
	left, dropped, err := e.store.RemoveVenusFile(t.Context(), owner, project.ID, project.Files[0].ID)
	if err != nil || dropped || left.ID != project.ID || left.State != domain.VenusPending ||
		left.Files == nil || len(left.Files) != 0 || left.FileCount != 0 || left.FilesRead != 0 {
		t.Fatalf("ignoring last failure: %v dropped %v %+v", err, dropped, left)
	}
	e.sweepAfter(app.VenusReportTimeout)
	empty, err := e.store.VenusProject(t.Context(), owner, project.ID)
	if err != nil || empty.Files == nil || len(empty.Files) != 0 || empty.Settings.Aspect != portrait {
		t.Fatalf("empty draft after sweep: %v %+v", err, empty)
	}
	added := e.add(owner, project.ID, localFile("good.mov", 2))
	if added.FileCount != 1 || !added.Files[0].Selected || added.Settings.Aspect != portrait {
		t.Fatalf("after adding a new video: %+v", added)
	}
	if _, dropped, err := e.store.RemoveVenusFile(t.Context(), owner, project.ID, added.Files[0].ID); err != nil || !dropped {
		t.Fatalf("skipping last good file: %v dropped %v", err, dropped)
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

// The sweep is not the member's doing: what it drops or interrupts keeps
// its updatedAt, so the list does not reorder by it (2026-12-02 user
// decision, docs/specs/venus-start-prepare.md 排序).
func TestTheSweepKeepsUpdatedAt(t *testing.T) {
	e := newVenusEnv(t)
	pending := e.create("user:alice", "k1", localFile("a.mov", 2))
	pending = e.add("user:alice", pending.ID, localFile("b.mov", 0))
	uploading := e.create("user:alice", "k2", localFile("c.mov", 2))
	uploading, err := e.store.GenerateVenus(t.Context(), "user:alice", uploading.ID, "g")
	if err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(app.VenusReportTimeout)
	if after := e.project("user:alice", pending.ID); len(after.Files) != 1 || !after.Updated.Equal(pending.Updated) {
		t.Fatalf("pending swept: %d files, updatedAt %v, was %v", len(after.Files), after.Updated, pending.Updated)
	}
	if after := e.project("user:alice", uploading.ID); after.State != domain.VenusUploadInterrupted || !after.Updated.Equal(uploading.Updated) {
		t.Fatalf("uploading swept: %s, updatedAt %v, was %v", after.State, after.Updated, uploading.Updated)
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

// A lapsed project counts against neither the limit nor the list: with
// 998 projects and a lapsed one newer than them, a 999th is made and all
// 999 are listed (#719 review, 12-04).
func TestALapsedProjectTakesNoPlaceInTheList(t *testing.T) {
	e := newVenusEnv(t)
	for i := range domain.MaxVenusProjects - 1 {
		e.create("user:alice", fmt.Sprintf("k%d", i), localFile("a.mov", 2))
	}
	e.clock.advance(time.Second)
	e.create("user:alice", "importing", localFile("b.mov", 0))
	e.clock.advance(app.VenusReportTimeout)
	e.create("user:alice", "last", localFile("c.mov", 2))
	items, err := e.store.VenusProjects(t.Context(), "user:alice")
	if err != nil {
		t.Fatal(err)
	}
	// The sample comes after them.
	if got := len(items) - 1; got != domain.MaxVenusProjects {
		t.Fatalf("%d projects listed, want %d", got, domain.MaxVenusProjects)
	}
}

func TestStarsAndSelectionAreIndependent(t *testing.T) {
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
	// A star alone does not change the checkbox.
	project = selection(choose(a, nil, yes()))
	if got := fileStates(project)[0]; got != [3]any{"a.mov", false, true} {
		t.Fatalf("starred: %v", got)
	}
	// A bulk toggle retains stars.
	project = selection(choose(a, no(), nil), choose(b, no(), nil))
	if got := fileStates(project); !slices.Equal(got, [][3]any{{"a.mov", false, true}, {"b.mov", false, false}}) {
		t.Fatalf("left out: %v", got)
	}
	// A direct click on a selected starred file explicitly clears both.
	selection(choose(a, yes(), nil))
	if got := fileStates(selection(choose(a, no(), no())))[0]; got != [3]any{"a.mov", false, false} {
		t.Fatalf("both cleared: %v", got)
	}
}

func TestStarredReadFailureSurvivesBulkRemoval(t *testing.T) {
	e := newVenusEnv(t)
	const owner = "user:alice"
	p := e.create(owner, "k", localFile("a.mov", 2), localFile("b.mov", 2), failedFile("c.mov"))
	a := p.Files[0].ID
	_, err := e.store.SelectVenusFiles(t.Context(), owner, p.ID, []app.VenusSelection{choose(a, nil, yes())})
	if err != nil {
		t.Fatal(err)
	}
	p = e.add(owner, p.ID, failedFile("a.mov"))
	p, err = e.store.IgnoreVenusReadFailures(t.Context(), owner, p.ID, a)
	if err != nil || len(p.Files) != 2 || !p.Files[0].Starred || !p.Files[0].ReadFailed {
		t.Fatalf("bulk: %v %+v", err, p.Files)
	}
	p, deleted, err := e.store.CancelVenusImport(t.Context(), owner, p.ID, []string{a})
	if err != nil || deleted || len(p.Files) != 2 || !p.Files[0].Starred {
		t.Fatalf("cancel: %v %+v", err, p.Files)
	}
	p, err = e.store.SelectVenusFiles(t.Context(), owner, p.ID, []app.VenusSelection{choose(a, nil, no())})
	if err != nil || p.Files[0].Starred {
		t.Fatalf("unstar: %v %+v", err, p.Files)
	}
}
