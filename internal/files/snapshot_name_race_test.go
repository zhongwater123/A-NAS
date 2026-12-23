package files_test

import (
	"context"
	"errors"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

// Two requests take a snapshot with the same name at once, as a double click
// does: both pass the name check before either is recorded. The second hears
// that the name is taken, as it would a moment later, and its snapshot is
// deleted again.
func TestTwoSnapshotsWithOneNameAtOnce(t *testing.T) {
	f := newSnapshotFixture(t)
	listed, release := make(chan struct{}, 2), make(chan struct{})
	backend := newMemorySnapshots(func(ctx context.Context, visit func(files.SnapshotObject) error) error {
		listed <- struct{}{}
		<-release
		return folderOfFiles(1)(ctx, visit)
	})
	f.backend = backend
	f.open()

	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, err := f.files.CreateSnapshot(context.Background(), f.admin, f.private.ID, "整理前")
			results <- err
		}()
	}
	<-listed
	<-listed
	close(release)
	made, taken := 0, 0
	for range 2 {
		switch err := <-results; {
		case err == nil:
			made++
		case errors.Is(err, files.ErrConflict):
			taken++
		default:
			t.Fatalf("CreateSnapshot() = %v, want success or ErrConflict", err)
		}
	}
	if made != 1 || taken != 1 {
		t.Fatalf("made %d snapshots and refused %d, want one of each", made, taken)
	}
	if ids := backend.ids(); len(ids) != 1 {
		t.Fatalf("snapshots on the volume = %v, want only the recorded one", ids)
	}
}
