package files_test

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// What a snapshot records, how it compares with the space as it is now, and
// who may read and manage it.

// sharedPath is a path of the shared space on the volume, which people also
// change over SMB.
func (f *snapshotFixture) sharedPath(elements ...string) string {
	return filepath.Join(append([]string{f.volumeRoot, "spaces", "shared"}, elements...)...)
}

func (f *snapshotFixture) createFolder(space accounts.Space, parentID, name string) files.Entry {
	f.t.Helper()
	folder, err := f.files.CreateDirectory(f.t.Context(), f.owner(space), space.ID, parentID, name)
	if err != nil {
		f.t.Fatalf("CreateDirectory(%s) error = %v", name, err)
	}
	return folder
}

// snapshotEntries lists a folder of a snapshot, its top without a parentID.
func (f *snapshotFixture) snapshotEntries(space accounts.Space, snapshot files.Snapshot, parentID string) map[string]files.SnapshotEntry {
	f.t.Helper()
	listed, err := f.files.ListSnapshotEntries(f.t.Context(), f.owner(space), snapshot.ID, parentID)
	if err != nil {
		f.t.Fatalf("ListSnapshotEntries(%s) error = %v", snapshot.Name, err)
	}
	entries := map[string]files.SnapshotEntry{}
	for _, entry := range listed {
		entries[entry.Name] = entry
	}
	return entries
}

func TestASnapshotIsTakenUnderANameOfItsOwn(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	f.upload(f.admin, f.shared, "", "a.txt", "hello")
	f.upload(f.admin, f.shared, f.createFolder(f.shared, "", "报告").ID, "b.txt", "report")
	taken := f.takeSnapshot(f.shared, "整理前")
	want := files.Snapshot{
		ID: taken.ID, SpaceID: f.shared.ID, Name: "整理前", Origin: files.SnapshotOriginManual, CreatedBy: f.admin.ID,
		CreatedAt: at(0, 10, 30).UTC(), FileCount: 2, SizeBytes: int64(len("hello") + len("report")),
	}
	if listed := f.snapshots(f.shared); taken != want || !slices.Equal(listed, []files.Snapshot{want}) {
		t.Fatalf("CreateSnapshot() = %+v, listed %+v; want %+v", taken, listed, want)
	}
	for name, want := range map[string]error{"整理前": files.ErrConflict, " ": files.ErrInvalidName, "a/b": files.ErrInvalidName} {
		if _, err := f.files.CreateSnapshot(t.Context(), f.admin, f.shared.ID, name); !errors.Is(err, want) {
			t.Errorf("CreateSnapshot(%q) error = %v, want %v", name, err, want)
		}
	}
	f.expectSnapshots(f.shared, "整理前")
	f.upload(f.admin, f.private, "", "a.txt", "hello")
	f.takeSnapshot(f.private, "整理前") // a name is taken in its own space only
}

// Devices still hold snapshots from before their totals, origin and
// modification times were recorded.
func TestCatalogsFromEarlierVersionsGainSnapshotTotals(t *testing.T) {
	f := newSnapshotFixture(t)
	catalog := f.snapshotCatalog()
	for _, statement := range []string{
		`CREATE TABLE snapshots (id TEXT PRIMARY KEY, space_id TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL,
		    created_at TEXT NOT NULL, UNIQUE(space_id, name))`,
		`CREATE TABLE snapshot_entries (id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
		    parent_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
		    size_bytes INTEGER NOT NULL, backend_key TEXT NOT NULL, UNIQUE(snapshot_id, backend_key))`,
		`INSERT INTO snapshots VALUES ('snapshot:old', '` + f.private.ID + `', '旧快照', '` + f.admin.ID + `', '2026-10-01T00:00:00Z')`,
		`INSERT INTO snapshot_entries VALUES ('entry:dir', 'snapshot:old', '', 'docs', 'directory', 4096, 'docs')`,
		`INSERT INTO snapshot_entries VALUES ('entry:file', 'snapshot:old', 'entry:dir', 'a.txt', 'file', 5, 'docs/a.txt')`,
	} {
		if _, err := catalog.Exec(statement); err != nil {
			t.Fatalf("prepare earlier catalog: %v", err)
		}
	}
	f.open()
	old := files.Snapshot{
		ID: "snapshot:old", SpaceID: f.private.ID, Name: "旧快照", Origin: files.SnapshotOriginManual, CreatedBy: f.admin.ID,
		CreatedAt: time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC), FileCount: 1, SizeBytes: 5,
	}
	if snapshots := f.snapshots(f.private); !slices.Equal(snapshots, []files.Snapshot{old}) {
		t.Fatalf("migrated snapshots = %+v, want %+v", snapshots, old)
	}
	want := map[string]files.SnapshotEntry{"a.txt": {
		ID: "entry:file", SnapshotID: "snapshot:old", ParentID: "entry:dir", Name: "a.txt", Kind: files.EntryKindFile, SizeBytes: 5,
		Change: files.ChangeRemoved,
	}}
	if entries := f.snapshotEntries(f.private, old, "entry:dir"); !reflect.DeepEqual(entries, want) {
		t.Fatalf("migrated entries = %+v, want %+v", entries, want)
	}
}

// A file edited and another deleted over SMB: the older snapshot tells what
// changed, and the versions of the file are found by its ID and by its name.
func TestSnapshotsTellWhatChangedAndHoldTheVersionsOfAFile(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	folder := f.createFolder(f.shared, "", "项目")
	plan := f.upload(f.admin, f.shared, folder.ID, "计划.txt", "first draft")
	f.upload(f.admin, f.shared, folder.ID, "笔记.txt", "notes")
	f.upload(f.admin, f.shared, folder.ID, "预算.txt", "budget")
	a := f.takeSnapshot(f.shared, "A")
	if err := os.WriteFile(f.sharedPath("项目", "计划.txt"), []byte("second draft"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.clock.Set(at(0, 11, 0))
	b := f.takeSnapshot(f.shared, "B")
	f.clock.Set(at(0, 12, 0))
	c := f.takeSnapshot(f.shared, "C")
	if err := os.Remove(f.sharedPath("项目", "笔记.txt")); err != nil {
		t.Fatal(err)
	}

	top := f.snapshotEntries(f.shared, a, "")
	then := f.snapshotEntries(f.shared, a, top["项目"].ID)
	changes := map[string]files.SnapshotChange{"项目": top["项目"].Change}
	for name, entry := range then {
		changes[name] = entry.Change
	}
	if want := map[string]files.SnapshotChange{
		"项目": files.ChangeInside, "计划.txt": files.ChangeModified, "笔记.txt": files.ChangeRemoved, "预算.txt": "",
	}; !reflect.DeepEqual(changes, want) {
		t.Fatalf("changes since A = %q, want %q", changes, want)
	}

	now := f.snapshotEntries(f.shared, c, f.snapshotEntries(f.shared, c, "")["项目"].ID)["计划.txt"]
	want := files.SnapshotMatch{Path: "项目/计划.txt", Name: "计划.txt", Kind: files.EntryKindFile, InSpace: true, Versions: []files.SnapshotVersion{
		{SnapshotID: c.ID, SnapshotName: "C", Origin: files.SnapshotOriginManual, CreatedAt: c.CreatedAt, EntryID: now.ID,
			SizeBytes: int64(len("second draft")), ModifiedAt: now.ModifiedAt, Snapshots: 2, OldestAt: b.CreatedAt, Current: true},
		{SnapshotID: a.ID, SnapshotName: "A", Origin: files.SnapshotOriginManual, CreatedAt: a.CreatedAt, EntryID: then["计划.txt"].ID,
			SizeBytes: int64(len("first draft")), ModifiedAt: plan.ModifiedAt, Snapshots: 1, OldestAt: a.CreatedAt},
	}}
	if versions, err := f.files.EntryVersions(t.Context(), f.admin, plan.ID); err != nil || !reflect.DeepEqual(versions, want) {
		t.Fatalf("EntryVersions() = %+v, %v; want %+v", versions, err, want)
	}
	matches, truncated, err := f.files.SearchSnapshots(t.Context(), f.admin, f.shared.ID, " 计划 ")
	if err != nil || truncated || !reflect.DeepEqual(matches, []files.SnapshotMatch{want}) {
		t.Fatalf("SearchSnapshots() = %+v, %v, %v; want %+v", matches, truncated, err, want)
	}

	content, err := f.files.OpenSnapshotContent(t.Context(), f.admin, a.ID, then["计划.txt"].ID)
	if err != nil {
		t.Fatalf("OpenSnapshotContent() error = %v", err)
	}
	data, err := io.ReadAll(content.Reader)
	_ = content.Reader.Close()
	content.Reader = nil
	if err != nil || string(data) != "first draft" ||
		content != (files.SnapshotContent{Name: "计划.txt", SizeBytes: int64(len(data)), ModifiedAt: plan.ModifiedAt}) {
		t.Fatalf("snapshot content = %q (%+v), %v", data, content, err)
	}
	if _, err := f.files.OpenSnapshotContent(t.Context(), f.admin, a.ID, top["项目"].ID); !errors.Is(err, files.ErrUnsupportedType) {
		t.Fatalf("OpenSnapshotContent() of a folder error = %v, want ErrUnsupportedType", err)
	}
}

func TestRemovedEntriesListTheTopmostRemovedItems(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	contracts := f.createFolder(f.shared, "", "合同")
	f.upload(f.admin, f.shared, contracts.ID, "租房.pdf", "lease")
	f.upload(f.admin, f.shared, contracts.ID, "保险.pdf", "insurance")
	f.upload(f.admin, f.shared, "", "合同.txt", "an index, beside the folder")
	kept := f.createFolder(f.shared, "", "留着")
	photo := f.upload(f.admin, f.shared, kept.ID, "照片.jpg", "jpeg")
	list := f.upload(f.admin, f.shared, kept.ID, "清单.txt", "list")
	remove := func(entry files.Entry) files.TrashItem {
		t.Helper()
		item, err := f.files.DeleteByID(t.Context(), f.admin, entry.ID)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	a := f.takeSnapshot(f.shared, "A")
	// The photo is gone for good, the list stays in the recycle bin.
	if err := f.files.Purge(t.Context(), f.admin, remove(photo).ID); err != nil {
		t.Fatal(err)
	}
	f.clock.Set(at(0, 11, 0))
	b := f.takeSnapshot(f.shared, "B")
	remove(list)

	item := func(snapshot files.Snapshot, entry files.SnapshotEntry, path string, fileCount, size int64) files.RemovedEntry {
		return files.RemovedEntry{
			Path: path, Name: entry.Name, Kind: entry.Kind, SizeBytes: size, FileCount: fileCount, ModifiedAt: entry.ModifiedAt,
			SnapshotID: snapshot.ID, SnapshotName: snapshot.Name, Origin: snapshot.Origin, EntryID: entry.ID, LastSeenAt: snapshot.CreatedAt,
		}
	}
	topA, topB := f.snapshotEntries(f.shared, a, ""), f.snapshotEntries(f.shared, b, "")
	want := []files.RemovedEntry{
		item(b, topB["合同"], "合同", 2, int64(len("lease")+len("insurance"))),
		item(b, f.snapshotEntries(f.shared, b, topB["留着"].ID)["清单.txt"], "留着/清单.txt", 1, int64(len("list"))),
		item(a, f.snapshotEntries(f.shared, a, topA["留着"].ID)["照片.jpg"], "留着/照片.jpg", 1, int64(len("jpeg"))),
	}
	want[1].InTrash = true
	want[2].GoneBy = b.CreatedAt

	// Over SMB the folder goes, and something of another kind takes the
	// photo's place, which does not stand for it.
	if err := errors.Join(os.RemoveAll(f.sharedPath("合同")), os.Mkdir(f.sharedPath("留着", "照片.jpg"), 0o750)); err != nil {
		t.Fatal(err)
	}
	items, truncated, err := f.files.RemovedEntries(t.Context(), f.admin, f.shared.ID)
	if err != nil || truncated || !reflect.DeepEqual(items, want) {
		t.Fatalf("RemovedEntries() = %+v, %v, %v; want %+v", items, truncated, err, want)
	}
}

func snapshotErr[Result any](_ Result, err error) error { return err }

// Everyone reads the snapshots of the spaces they see. Those of a private
// space are its owner's to manage, also while an administrator views it, and
// those of the shared space the administrators'.
func TestOnlyOwnersAndAdministratorsManageSnapshots(t *testing.T) {
	f := newSnapshotFixture(t)
	f.open()
	ctx := t.Context()
	if _, err := f.accounts.StartViewing(ctx, f.admin, f.member.ID, "correct horse battery staple", "帮她找文件"); err != nil {
		t.Fatal(err)
	}
	type target struct {
		space    accounts.Space
		snapshot files.Snapshot
		file     files.SnapshotEntry
		live     files.Entry
	}
	prepare := func(space accounts.Space) target {
		live := f.upload(f.owner(space), space, "", "a.txt", "hello")
		snapshot := f.takeSnapshot(space, "全部")
		return target{space, snapshot, f.snapshotEntries(space, snapshot, "")["a.txt"], live}
	}
	shared, private, members := prepare(f.shared), prepare(f.private), prepare(f.memberPrivate)
	state := func(on target) string {
		return fmt.Sprintf("%+v %+v", f.snapshots(on.space), f.schedule(f.owner(on.space), on.space))
	}
	listing := func(on target) string {
		entries, err := f.files.List(ctx, f.owner(on.space), on.space.ID, "")
		return fmt.Sprint(entries, err)
	}
	before := []string{state(shared), state(private), listing(private), state(members), listing(members)}

	forbidden, unavailable := files.ErrForbidden, files.ErrVolumeUnavailable
	calls := []struct {
		name string
		do   func(actor accounts.User, on target) error
		// What a member is told in the shared space, an administrator who
		// views a member's, and an owner while the data volume is offline.
		member, viewer, offline error
	}{
		{"list the snapshots", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.ListSnapshots(ctx, actor, on.space.ID))
		}, nil, nil, unavailable},
		{"browse one", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.ListSnapshotEntries(ctx, actor, on.snapshot.ID, ""))
		}, nil, nil, unavailable},
		{"download from one", func(actor accounts.User, on target) error {
			content, err := f.files.OpenSnapshotContent(ctx, actor, on.snapshot.ID, on.file.ID)
			if err == nil {
				_ = content.Reader.Close()
			}
			return err
		}, nil, nil, unavailable},
		{"search", func(actor accounts.User, on target) error {
			_, _, err := f.files.SearchSnapshots(ctx, actor, on.space.ID, "a")
			return err
		}, nil, nil, unavailable},
		{"list the versions of a file", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.EntryVersions(ctx, actor, on.live.ID))
		}, nil, nil, unavailable},
		{"list what is gone", func(actor accounts.User, on target) error {
			_, _, err := f.files.RemovedEntries(ctx, actor, on.space.ID)
			return err
		}, nil, nil, unavailable},
		{"read the plan", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.SnapshotSchedule(ctx, actor, on.space.ID))
		}, nil, nil, nil},
		{"restore a file", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.RestoreSnapshotEntry(ctx, actor, on.snapshot.ID, on.file.ID, "", "b.txt", false))
		}, nil, forbidden, unavailable},
		{"replace a file", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.RestoreSnapshotEntry(ctx, actor, on.snapshot.ID, on.file.ID, "", "a.txt", true))
		}, nil, forbidden, unavailable},
		{"restore everything", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.RestoreSnapshot(ctx, actor, on.snapshot.ID, "", "全部"))
		}, nil, forbidden, unavailable},
		{"take one", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.CreateSnapshot(ctx, actor, on.space.ID, "又一份"))
		}, forbidden, forbidden, unavailable},
		{"keep one", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.KeepSnapshot(ctx, actor, on.snapshot.ID))
		}, forbidden, forbidden, unavailable},
		{"delete one", func(actor accounts.User, on target) error {
			return f.files.DeleteSnapshot(ctx, actor, on.snapshot.ID)
		}, forbidden, forbidden, unavailable},
		{"save the plan", func(actor accounts.User, on target) error {
			return snapshotErr(f.files.UpdateSnapshotSchedule(ctx, actor, on.space.ID, snapshotPlan(files.FrequencyDaily, "05:00", 0, 7)))
		}, forbidden, forbidden, nil},
	}
	for _, call := range calls {
		if err := call.do(f.member, shared); !errors.Is(err, call.member) {
			t.Errorf("%s: a member in the shared space is told %v, want %v", call.name, err, call.member)
		}
		if err := call.do(f.admin, members); !errors.Is(err, call.viewer) {
			t.Errorf("%s: an administrator who views is told %v, want %v", call.name, err, call.viewer)
		}
		if err := call.do(f.member, private); !errors.Is(err, forbidden) {
			t.Errorf("%s: a member in another's space is told %v, want ErrForbidden", call.name, err)
		}
	}
	// The ID of another space's file does not open it through a snapshot
	// that the user may read.
	mixed := shared
	mixed.file = private.file
	for _, call := range calls {
		if call.name == "download from one" || call.name == "restore a file" {
			if err := call.do(f.member, mixed); !errors.Is(err, files.ErrNotFound) {
				t.Errorf("%s: with an entry of another snapshot = %v, want ErrNotFound", call.name, err)
			}
		}
	}
	after := []string{state(shared), state(private), listing(private), state(members), listing(members)}
	if !slices.Equal(after, before) {
		t.Errorf("refused calls changed\n%q\nto\n%q", before, after)
	}
	for _, tc := range []struct {
		actor     accounts.User
		space     accounts.Space
		canManage bool
	}{{f.member, f.shared, false}, {f.admin, f.shared, true}, {f.admin, f.memberPrivate, false}, {f.member, f.memberPrivate, true}} {
		if got := f.schedule(tc.actor, tc.space).CanManage; got != tc.canManage {
			t.Errorf("%s may manage the snapshots of %s: %v", tc.actor.Username, tc.space.Name, got)
		}
	}

	f.volume.offline.Store(true)
	for _, call := range calls {
		if err := call.do(f.admin, private); !errors.Is(err, call.offline) {
			t.Errorf("%s: without the data volume = %v, want %v", call.name, err, call.offline)
		}
	}
}
