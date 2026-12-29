package files_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/sqlitetest"
)

// Snapshots that were not finished, are gone or cannot be deleted: the data
// volume and the catalog agree again, and nothing the catalog does not know
// to be unfinished is deleted.

var errSnapshotCut = errors.New("cut short")

// memorySnapshots is a snapshot backend that remembers which snapshots exist
// and lists the same objects for each. The hooks, when set, run before the
// step they name, and fail it with their error; onCreated runs once the
// snapshot exists.
type memorySnapshots struct {
	objects   []files.SnapshotObject
	onCreated func() error
	listing   func() error
	deleting  func(snapshotID string) error
	opening   func(files.SnapshotObject) (io.Reader, files.SnapshotObject)

	mu    sync.Mutex
	taken map[string]bool
}

// newMemorySnapshotFixture is a service over a backend whose snapshots hold
// one file of 5 bytes.
func newMemorySnapshotFixture(t *testing.T) (*snapshotFixture, *memorySnapshots) {
	t.Helper()
	backend := &memorySnapshots{taken: map[string]bool{}, objects: []files.SnapshotObject{
		{Key: "a.txt", Name: "a.txt", Kind: files.EntryKindFile, SizeBytes: 5},
	}}
	f := newSnapshotFixture(t)
	f.backend = backend
	f.open()
	return f, backend
}

func (m *memorySnapshots) Create(_ context.Context, _, snapshotID string) error {
	m.set(snapshotID, true)
	if m.onCreated != nil {
		return m.onCreated()
	}
	return nil
}

func (m *memorySnapshots) Objects(_ context.Context, snapshotID string, visit func(files.SnapshotObject) error) error {
	if !m.exists(snapshotID) {
		return files.ErrNotFound
	}
	if m.listing != nil {
		if err := m.listing(); err != nil {
			return err
		}
	}
	for _, object := range m.objects {
		if err := visit(object); err != nil {
			return err
		}
	}
	return nil
}

func (m *memorySnapshots) Open(_ context.Context, snapshotID, key string) (io.ReadCloser, files.SnapshotObject, error) {
	index := slices.IndexFunc(m.objects, func(object files.SnapshotObject) bool { return object.Key == key })
	if index < 0 || !m.exists(snapshotID) {
		return nil, files.SnapshotObject{}, files.ErrNotFound
	}
	reader, object := m.opening(m.objects[index])
	return io.NopCloser(reader), object, nil
}

// Delete reports a missing snapshot as the Host Agent does for a space it no
// longer knows, and refuses an ended context as a real request would.
func (m *memorySnapshots) Delete(ctx context.Context, _, snapshotID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if m.deleting != nil {
		if err := m.deleting(snapshotID); err != nil {
			return err
		}
	}
	if !m.exists(snapshotID) {
		return files.ErrNotFound
	}
	m.set(snapshotID, false)
	return nil
}

func (m *memorySnapshots) Survey(_ context.Context, known []string) (files.SnapshotSurvey, error) {
	survey := files.SnapshotSurvey{Present: []string{}}
	for _, id := range m.ids() {
		if slices.Contains(known, id) {
			survey.Present = append(survey.Present, id)
		} else {
			survey.Unknown++
		}
	}
	return survey, nil
}

func (m *memorySnapshots) set(snapshotID string, exists bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if exists {
		m.taken[snapshotID] = true
	} else {
		delete(m.taken, snapshotID)
	}
}

func (m *memorySnapshots) exists(snapshotID string) bool { return slices.Contains(m.ids(), snapshotID) }

func (m *memorySnapshots) ids() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := []string{}
	for id := range m.taken {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return ids
}

// leaveUnfinished takes a snapshot while the Host Agent restarts: the answer
// that it exists is lost, and it cannot be deleted. The snapshot stays on the
// volume, and so does the note made before it was asked for, by which sweeps
// know it. It returns its ID.
func (f *snapshotFixture) leaveUnfinished(backend *memorySnapshots) string {
	f.t.Helper()
	before := backend.ids()
	backend.onCreated = func() error { return errSnapshotCut }
	backend.deleting = func(string) error { return errors.New("host agent restarting") }
	if _, err := f.files.CreateSnapshot(f.t.Context(), f.admin, f.private.ID, "重启时"); !errors.Is(err, errSnapshotCut) {
		f.t.Fatalf("CreateSnapshot() error = %v, want the backend's", err)
	}
	backend.onCreated, backend.deleting = nil, nil
	left := slices.DeleteFunc(backend.ids(), func(id string) bool { return slices.Contains(before, id) })
	if len(left) != 1 {
		f.t.Fatalf("snapshots left by the failed discard = %v, want one", left)
	}
	return left[0]
}

// notePending writes the pending note of a snapshot, as a crash while it was
// taken leaves it.
func (f *snapshotFixture) notePending(snapshotID string, space accounts.Space) {
	f.t.Helper()
	if _, err := f.snapshotCatalog().Exec("INSERT INTO pending_snapshots(id, space_id, created_at) VALUES(?,?,?)",
		snapshotID, space.ID, "2026-10-12T02:00:00Z"); err != nil {
		f.t.Fatal(err)
	}
}

// expectSweep fails unless a sweep finds just this.
func (f *snapshotFixture) expectSweep(want files.SnapshotSweep) {
	f.t.Helper()
	if sweep, err := f.files.SweepSnapshots(f.t.Context()); err != nil || !reflect.DeepEqual(sweep, want) {
		f.t.Fatalf("SweepSnapshots() = %+v, %v; want %+v", sweep, err, want)
	}
}

// A snapshot that fails must not stay behind as a subvolume nobody records
// (#162), nor be listed.
func TestASnapshotThatFailsIsDeletedAgain(t *testing.T) {
	fails := func() error { return errSnapshotCut }
	for _, tc := range []struct {
		name   string
		breaks func(backend *memorySnapshots, endRequest func())
	}{
		{"the answer that it exists is lost", func(backend *memorySnapshots, _ func()) { backend.onCreated = fails }},
		{"its listing is cut short", func(backend *memorySnapshots, _ func()) { backend.listing = fails }},
		{"the tab closes meanwhile", func(backend *memorySnapshots, endRequest func()) {
			backend.listing = func() error { endRequest(); return context.Canceled }
		}},
		{"a file is listed before its folder", func(backend *memorySnapshots, _ func()) { backend.objects[0].ParentKey = "照片" }},
		{"an object is of no known kind", func(backend *memorySnapshots, _ func()) { backend.objects[0].Kind = "socket" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			tc.breaks(backend, cancel)
			if _, err := f.files.CreateSnapshot(ctx, f.admin, f.private.ID, "失败"); err == nil {
				t.Fatal("CreateSnapshot() succeeded")
			}
			if left := backend.ids(); len(left) != 0 {
				t.Fatalf("snapshots left on the volume = %v", left)
			}
			f.expectSnapshots(f.private)
			f.expectSweep(files.SnapshotSweep{})
		})
	}
}

// A snapshot is off the list only once it is off the data volume. One that
// is gone from there already counts as deleted.
func TestASnapshotThatCannotBeDeletedStaysListed(t *testing.T) {
	f, backend := newMemorySnapshotFixture(t)
	settings := snapshotPlan(files.FrequencyHourly, "00:15", 0, 10)
	f.setSchedule(f.admin, f.private, settings)
	f.runAt(at(0, 11, 15), at(0, 12, 15), at(0, 13, 15))
	stuck := f.snapshots(f.private)[1]
	backend.deleting = func(snapshotID string) error {
		if snapshotID == stuck.ID {
			return errors.New("host agent restarting")
		}
		return nil
	}
	settings.Keep = 1
	f.setSchedule(f.admin, f.private, settings)
	f.runAt(at(0, 14, 15))
	f.expectSnapshots(f.private, scheduledAt(at(0, 14, 15)), stuck.Name)
	if err := f.files.DeleteSnapshot(t.Context(), f.admin, stuck.ID); err == nil {
		t.Fatal("DeleteSnapshot() of a snapshot that stays succeeded")
	}
	f.expectSnapshots(f.private, scheduledAt(at(0, 14, 15)), stuck.Name)

	backend.deleting = nil
	newest := f.snapshots(f.private)[0]
	backend.set(newest.ID, false)
	for _, snapshot := range []files.Snapshot{stuck, newest} {
		if err := f.files.DeleteSnapshot(t.Context(), f.admin, snapshot.ID); err != nil {
			t.Fatalf("DeleteSnapshot(%s) error = %v", snapshot.Name, err)
		}
		if err := f.files.DeleteSnapshot(t.Context(), f.admin, snapshot.ID); !errors.Is(err, files.ErrNotFound) {
			t.Fatalf("DeleteSnapshot(%s) again error = %v, want ErrNotFound", snapshot.Name, err)
		}
	}
	f.expectSnapshots(f.private)
	if left := backend.ids(); len(left) != 0 {
		t.Fatalf("snapshots left on the volume = %v", left)
	}
	events := f.events(f.private)
	if want := []string{"owner deleted " + stuck.Name, "owner deleted " + newest.Name}; !slices.Equal(events[len(events)-2:], want) {
		t.Fatalf("activity = %q, want %q at its end", events, want)
	}
}

// A sweep deletes the snapshots whose taking never finished and the records
// whose snapshot is gone. A snapshot the catalog does not know, as that of a
// catalog restored from an older copy, it leaves alone (#269), and so the
// records when none of them has its snapshot: then their folder is more
// likely gone than every one of them. Administrators learn of both in the
// activity log, once for each count but zero.
func TestASweepMakesTheVolumeAndTheCatalogAgree(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		recorded, lost, foreign int
		want                    files.SnapshotSweep
		listed                  []string
		spaceEvents, events     []string
	}{
		{"one record without its snapshot, one unknown snapshot", 2, 1, 1, files.SnapshotSweep{Unrecorded: 1},
			[]string{"乙"}, []string{"system missing 甲"}, []string{"system unrecorded 1"}},
		{"no record has its snapshot", 2, 2, 0, files.SnapshotSweep{Unfound: 2},
			[]string{"乙", "甲"}, nil, []string{"system unfound 2"}},
		{"the catalog knows none", 0, 0, 2, files.SnapshotSweep{Unrecorded: 2},
			nil, nil, []string{"system unrecorded 2", "system unrecorded 1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			var recorded []files.Snapshot
			for index, name := range []string{"甲", "乙"}[:tc.recorded] {
				f.clock.Set(at(0, 11, index))
				recorded = append(recorded, f.takeSnapshot(f.shared, name))
			}
			for _, snapshot := range recorded[:tc.lost] {
				backend.set(snapshot.ID, false)
			}
			for index := range tc.foreign {
				backend.set(fmt.Sprintf("snapshot:foreign-%d", index), true)
			}
			keeps := backend.ids()
			f.leaveUnfinished(backend)
			f.notePending("snapshot:never-taken", f.private)

			backend.deleting = func(string) error { return errSnapshotCut }
			if _, err := f.files.SweepSnapshots(t.Context()); !errors.Is(err, errSnapshotCut) {
				t.Fatalf("SweepSnapshots() that cannot delete error = %v", err)
			}
			backend.deleting = nil
			first := tc.want
			first.Snapshots = 2
			if tc.spaceEvents != nil {
				first.Records = recorded[:1]
			}
			f.expectSweep(first)
			f.expectSweep(tc.want)
			if left := backend.ids(); !slices.Equal(left, keeps) {
				t.Fatalf("snapshots on the volume = %v, want %v", left, keeps)
			}
			f.expectSnapshots(f.shared, tc.listed...)
			if events := f.events(f.shared)[tc.recorded:]; !slices.Equal(events, tc.spaceEvents) {
				t.Fatalf("activity of the space = %q, want %q", events, tc.spaceEvents)
			}

			// One that the catalog does not know goes, if there is any.
			backend.set("snapshot:foreign-0", false)
			tc.want.Unrecorded = max(0, tc.foreign-1)
			f.expectSweep(tc.want)
			if events := f.events(accounts.Space{}); !slices.Equal(events, tc.events) {
				t.Fatalf("activity = %q, want %q", events, tc.events)
			}
		})
	}
}

// A sweep while a snapshot is being taken keeps it, although the catalog
// does not record it yet, and does not count it as unknown.
func TestASweepKeepsASnapshotBeingTaken(t *testing.T) {
	f, backend := newMemorySnapshotFixture(t)
	backend.listing = func() error { f.expectSweep(files.SnapshotSweep{}); return nil }
	taken := f.takeSnapshot(f.private, "进行中")
	if left := backend.ids(); !slices.Equal(left, []string{taken.ID}) {
		t.Fatalf("snapshots on the volume = %v, want %s", left, taken.ID)
	}
	f.expectSnapshots(f.private, "进行中")
}

// A read of the catalog that fails part way, as on a failing disk, ends the
// sweep before it deletes anything (#269).
func TestASweepStopsWhenReadingTheCatalogFails(t *testing.T) {
	for query, after := range map[string]int{"FROM snapshots ORDER BY created_at": 2, "FROM pending_snapshots": 0} {
		t.Run(query, func(t *testing.T) {
			f, backend := newMemorySnapshotFixture(t)
			lost := f.takeSnapshot(f.private, "一")
			f.takeSnapshot(f.private, "二")
			f.takeSnapshot(f.private, "三")
			backend.set(lost.ID, false)
			f.leaveUnfinished(backend)
			before := backend.ids()
			f.driver = sqlitetest.Register(query, after)
			f.open()
			if _, err := f.files.SweepSnapshots(t.Context()); !errors.Is(err, sqlitetest.ErrCut) {
				t.Fatalf("SweepSnapshots() error = %v, want ErrCut", err)
			}
			if left := backend.ids(); !slices.Equal(left, before) || len(f.snapshots(f.private)) != 3 {
				t.Fatalf("after the failed sweep: snapshots %v of %v, records %+v", left, before, f.snapshots(f.private))
			}
		})
	}
}

// The development backend copies spaces into directories. Its sweep removes
// the copies whose taking never finished, a copy cut short included, and
// leaves one nobody knows.
func TestDevelopmentSnapshotsAreSweptToo(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	f.upload(f.admin, f.private, "", "notes.txt", "hello")
	snapshot := f.takeSnapshot(f.private, "开发")
	f.notePending("snapshot:crashed", f.private)
	f.notePending("snapshot:stopped", f.private)
	snapshots := filepath.Join(f.volumeRoot, ".a-nas-snapshots")
	for _, leftover := range []string{"snapshotcrashed", "snapshotstopped.incoming", "snapshotforeign"} {
		if err := os.MkdirAll(filepath.Join(snapshots, leftover, "docs"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	f.expectSweep(files.SnapshotSweep{Snapshots: 2, Unrecorded: 1})
	items, err := os.ReadDir(snapshots)
	if err != nil {
		t.Fatal(err)
	}
	var left []string
	for _, item := range items {
		left = append(left, item.Name())
	}
	want := []string{"snapshotforeign", strings.ToLower(strings.ReplaceAll(snapshot.ID, ":", ""))}
	slices.Sort(want)
	if !slices.Equal(left, want) {
		t.Fatalf("development snapshots after the sweep = %v, want %v", left, want)
	}
	entries, err := f.files.ListSnapshotEntries(t.Context(), f.admin, snapshot.ID, "")
	if err != nil || len(entries) != 1 || entries[0].Name != "notes.txt" || entries[0].Change != "" {
		t.Fatalf("snapshot entries = %+v, %v; want notes.txt unchanged", entries, err)
	}
}
