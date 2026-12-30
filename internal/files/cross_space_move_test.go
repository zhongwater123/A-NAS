package files_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// SMB does not take the service's locks. What it writes to a folder that was
// already copied to the other space is not lost: the source goes to the
// recycle bin as it then is.
func TestCrossSpaceMoveKeepsChangesMadeAfterTheCopy(t *testing.T) {
	f := newFilesFixture(t)
	shared := filepath.Join(f.volume, "spaces", "shared")
	trip, err := f.service.CreateDirectory(f.ctx, f.alice, sharedSpace, "", "Trip")
	f.must(err)
	f.uploadTo(sharedSpace, trip.ID, "notes.txt", "before copy")
	taken := time.Date(2020, 1, 2, 3, 4, 5, 123456789, time.UTC)
	f.must(os.Chtimes(filepath.Join(shared, "Trip", "notes.txt"), taken, taken))
	f.fs.onCreate(func(string) {
		for name, content := range map[string]string{"late.txt": "new file", "notes.txt": "written during move"} {
			f.must(os.WriteFile(filepath.Join(shared, "Trip", name), []byte(content), 0o600))
		}
	})
	moved, err := f.service.Move(f.ctx, f.alice, trip.ID, f.space.ID, "", "Trip 2020")
	f.must(err)
	f.holds(map[string]string{"Trip 2020": "/", "Trip 2020/notes.txt": "before copy"})
	if entry, _, err := f.service.Lookup(f.ctx, f.alice, f.ids(moved.ID)["notes.txt"]); err != nil || !entry.ModifiedAt.Equal(taken) {
		t.Errorf("the moved file = %+v, %v; want it modified at %s", entry, err, taken)
	}
	f.equal("the shared space", f.onDisk(shared), map[string]string{})
	items := f.trash()
	if len(items) != 1 || items[0].EntryID != trip.ID {
		t.Fatalf("the recycle bin = %+v, want the source", items)
	}
	f.restore(items[0], files.ConflictAsk)
	f.equal("the shared space after restoring", f.onDisk(shared),
		map[string]string{"Trip": "/", "Trip/late.txt": "new file", "Trip/notes.txt": "written during move"})
}

// When the source cannot go to the recycle bin the move fails, and nothing
// is lost: the copy stays beside it.
func TestCrossSpaceMoveKeepsBothCopiesWhenRecyclingFails(t *testing.T) {
	f := newFilesFixture(t)
	file := f.upload("", "notes.txt", "keep this")
	f.fs.onRename(".a-nas-trash", func(string, func() error) error { return os.ErrPermission })
	if _, err := f.service.Move(f.ctx, f.alice, file.ID, sharedSpace, "", ""); !errors.Is(err, os.ErrPermission) {
		t.Errorf("Move() error = %v, want the refusal", err)
	}
	want := map[string]string{"notes.txt": "keep this"}
	f.holds(want)
	f.equal("the shared space", f.onDisk(filepath.Join(f.volume, "spaces", "shared")), want)
}
