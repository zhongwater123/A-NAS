package files_test

import (
	"database/sql"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// Every change to a file is one event that says who did what to which item
// and in which space. A member sees their own events, an administrator all.
func TestFileEventsCarryTheirSpaceAndMembersSeeOnlyTheirOwn(t *testing.T) {
	f := newFilesFixture(t)
	// Events of one moment would be ordered by their random IDs.
	f.clock = clocktest.Ticking(f.clock.Now(), time.Second)
	private := f.space.ID
	folder := f.mkdir("", "归档")
	report := f.upload("", "报告.txt", "old")
	inner := f.send(files.UploadRequest{Directories: []string{"归档", "新"}, Name: "a.txt"}, "a").Entry
	current := f.send(files.UploadRequest{Name: "报告.txt", Conflict: files.ConflictReplace}, "new").Entry
	f.must(f.tryMove(current.ID, "", folder.ID, ""))
	copied, err := f.service.Copy(f.ctx, f.alice, current.ID, "", "", "报告.txt")
	f.must(err)
	f.restore(f.trash()[0], files.ConflictReplace)
	item := f.remove(current.ID)
	f.must(f.service.Purge(f.ctx, f.alice, item.ID))
	moved, err := f.service.Move(f.ctx, f.alice, inner.ID, sharedSpace, "", "")
	f.must(err)
	bySMB := f.upload("", "共享删除.txt", "smb")
	f.smbRename("共享删除.txt", ".a-nas-trash/alice/共享删除.txt")
	f.trash()
	notes, err := f.service.CreateDirectory(f.ctx, f.owner, sharedSpace, "", "admin notes")
	f.must(err)
	f.clock.Set(f.clock.Now().Add(31 * 24 * time.Hour))
	f.trash()

	type event struct{ actor, action, space, resource, detail string }
	log := func(user accounts.User) []event {
		t.Helper()
		events, err := f.service.Activity(f.ctx, user, activity.Query{Limit: 50})
		f.must(err)
		var log []event
		for _, e := range events {
			if e.Action != "file.purged.retention" {
				log = append(log, event{e.ActorUserID, e.Action, e.SpaceID, e.ResourceID, e.Detail})
			}
		}
		slices.Reverse(log)
		return log
	}
	alice := f.alice.ID
	newFolder := f.ids(folder.ID)["新"]
	want := []event{
		{alice, "file.directory_created", private, folder.ID, "归档"},
		{alice, "file.uploaded", private, report.ID, "报告.txt"},
		{alice, "file.directory_created", private, newFolder, "新"},
		{alice, "file.uploaded", private, inner.ID, "a.txt"},
		{alice, "file.trashed", private, report.ID, "报告.txt"},
		{alice, "file.uploaded", private, current.ID, "报告.txt (replaced)"},
		{alice, "file.moved", private, current.ID, "报告.txt"},
		{alice, "file.copied", private, copied.ID, "报告.txt"},
		{alice, "file.trashed", private, copied.ID, "报告.txt"},
		{alice, "file.restored", private, report.ID, "报告.txt (replaced)"},
		{alice, "file.trashed", private, current.ID, "报告.txt"},
		{alice, "file.purged", private, current.ID, "报告.txt"},
		{alice, "file.moved", sharedSpace, moved.ID, "a.txt"},
		{alice, "file.uploaded", private, bySMB.ID, "共享删除.txt"},
		{alice, "file.trashed.smb", private, bySMB.ID, "共享删除.txt"},
	}
	f.equal("Alice's log", log(f.alice), want)
	f.equal("the administrator's log", log(f.owner),
		append(want, event{f.owner.ID, "file.directory_created", sharedSpace, notes.ID, "admin notes"}))
	// What the recycle bin deletes when its time is up is nobody's action.
	f.equal("expired items", f.rows("SELECT DISTINCT actor_user_id FROM audit_events WHERE action = 'file.purged.retention'"), []string{"system"})

	disabled := f.alice
	disabled.Status = accounts.UserStatusDisabled
	if _, err := f.service.Activity(f.ctx, disabled, activity.Query{Limit: 50}); !errors.Is(err, files.ErrForbidden) {
		t.Errorf("the log of a disabled account: error = %v, want ErrForbidden", err)
	}
}

// The catalog as it was before events recorded their space and the recycle
// bin the folder an item came from: both are filled in from what is there.
func TestOlderFileEventsAreGivenTheSpaceTheyHappenedIn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "files.db")
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`
CREATE TABLE entries (id TEXT PRIMARY KEY, space_id TEXT NOT NULL, parent_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
    kind TEXT NOT NULL, relative_path TEXT NOT NULL, inode INTEGER NOT NULL, size_bytes INTEGER NOT NULL, modified_at TEXT NOT NULL,
    trashed INTEGER NOT NULL DEFAULT 0, trash_id TEXT, UNIQUE(space_id, relative_path), UNIQUE(space_id, inode));
CREATE TABLE trash (id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, space_id TEXT NOT NULL, original_parent_id TEXT NOT NULL DEFAULT '',
    original_name TEXT NOT NULL, trash_relative_path TEXT NOT NULL, deleted_by TEXT NOT NULL, deleted_at TEXT NOT NULL);
CREATE TABLE snapshots (id TEXT PRIMARY KEY, space_id TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(space_id, name));
CREATE TABLE audit_events (id TEXT PRIMARY KEY, actor_user_id TEXT NOT NULL, action TEXT NOT NULL, resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL, occurred_at TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
INSERT INTO entries VALUES('entry:1', 'space:shared', '', 'a.txt', 'file', 'a.txt', 1, 1, '2026-10-01T00:00:00Z', 0, NULL);
INSERT INTO entries VALUES('entry:docs', 'space:alice', '', '文档', 'directory', '文档', 2, 0, '2026-10-01T00:00:00Z', 0, NULL);
INSERT INTO trash VALUES('trash:1', 'entry:2', 'space:alice', 'entry:docs', 'b.txt', '.trash/b.txt', 'alice', '2026-10-01T00:00:00Z');
INSERT INTO trash VALUES('trash:2', 'entry:3', 'space:alice', 'entry:gone', 'c.txt', '.trash/c.txt', 'alice', '2026-10-01T00:00:00Z');
INSERT INTO snapshots VALUES('snapshot:1', 'space:alice', 'nightly', 'alice', '2026-10-01T00:00:00Z');
INSERT INTO audit_events VALUES('audit:1', 'alice', 'file.uploaded', 'file', 'entry:1', '2026-10-01T00:00:01Z', 'a.txt');
INSERT INTO audit_events VALUES('audit:2', 'alice', 'file.trashed', 'file', 'entry:2', '2026-10-01T00:00:02Z', 'b.txt');
INSERT INTO audit_events VALUES('audit:3', 'alice', 'snapshot.created', 'file', 'snapshot:1', '2026-10-01T00:00:03Z', 'nightly');
INSERT INTO audit_events VALUES('audit:4', 'alice', 'file.purged', 'file', 'entry:gone', '2026-10-01T00:00:04Z', 'd.txt');`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	catalog, err := files.OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	got := catalogRows(t, catalogDB(t, path), `SELECT id, name, relative_path FROM entries
UNION ALL SELECT id, detail, space_id FROM audit_events UNION ALL SELECT id, original_name, original_path FROM trash ORDER BY id`)
	want := `audit:1|a.txt|space:shared
audit:2|b.txt|space:alice
audit:3|nightly|space:alice
audit:4|d.txt|
entry:1|a.txt|a.txt
entry:docs|文档|文档
trash:1|b.txt|文档
trash:2|c.txt|`
	if strings.Join(got, "\n") != want {
		t.Errorf("catalog =\n%s\nwant\n%s", strings.Join(got, "\n"), want)
	}
}
