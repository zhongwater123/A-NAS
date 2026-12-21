package shares

import (
	"context"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func manyFiles(n int) []Entry {
	manifest := []Entry{{Path: "album", IsDir: true}}
	for i := range n {
		manifest = append(manifest, Entry{Path: fmt.Sprintf("album/photo-%04d.jpg", i)})
	}
	return manifest
}

func entryIDs(share Share) []string {
	ids := make([]string, 0, len(share.Entries))
	for _, e := range share.Entries {
		ids = append(ids, e.ID)
	}
	return ids
}

func TestASaveDoesNotRewriteItsShareForEveryFile(t *testing.T) {
	const files = 200
	s, _ := setup(t, receiptTestBackend(manyFiles(files), ""))
	share := publish(t, s)
	if _, err := s.db.Exec(`
CREATE TABLE document_writes(n INTEGER NOT NULL);
INSERT INTO document_writes VALUES(0);
CREATE TRIGGER count_document_writes AFTER UPDATE ON share_documents BEGIN UPDATE document_writes SET n = n + 1; END;`); err != nil {
		t.Fatal(err)
	}
	job, err := s.Save(context.Background(), bob, share.ID, SaveRequest{RequestID: "all", EntryIDs: entryIDs(share), Target: Target{RootID: "home"}})
	if err != nil {
		t.Fatal(err)
	}
	done := awaitJob(t, s, job.ID, "completed")
	if len(done.CompletedIDs) != files+1 {
		t.Fatalf("published %d entries, want %d", len(done.CompletedIDs), files+1)
	}
	assertSenderSaveReceipt(t, s, share.ID, true, files)
	var writes int
	if err := s.db.QueryRow(`SELECT n FROM document_writes`).Scan(&writes); err != nil {
		t.Fatal(err)
	}
	if writes >= 10 {
		t.Fatalf("saving %d files wrote the share's document %d times; each write holds all of it", files, writes)
	}
}

// The service can stop at any moment of a save. What it published before
// is still counted after a restart, and the save says its count may be
// incomplete.
func TestSaveProgressSurvivesAStop(t *testing.T) {
	const published = 4 // the folder and three files
	committed := make(chan string, published)
	backend := receiptTestBackend(manyFiles(6), "")
	backend.save = func(ctx context.Context, entries []Entry, _ func(string) (io.ReadCloser, error), commit func(string, func() error) error) error {
		for i, entry := range entries {
			if i == published {
				<-ctx.Done()
				return ctx.Err()
			}
			if err := commit(entry.ID, func() error { return nil }); err != nil {
				return err
			}
			committed <- entry.ID
		}
		return nil
	}
	dir := t.TempDir()
	content := filepath.Join(dir, "content")
	options := Options{Backend: backend, Active: func(context.Context, string) (bool, error) { return true, nil }}
	s, err := Open(filepath.Join(dir, "shares.db"), content, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	share := publish(t, s)
	job, err := s.Save(context.Background(), bob, share.ID, SaveRequest{RequestID: "all", EntryIDs: entryIDs(share), Target: Target{RootID: "home"}})
	if err != nil {
		t.Fatal(err)
	}
	var want []string
	for range published {
		select {
		case id := <-committed:
			want = append(want, id)
		case <-time.After(10 * time.Second):
			t.Fatalf("the save published %d entries, want %d", len(want), published)
		}
	}
	// What a power cut leaves: everything committed so far, the job
	// still running.
	stopped := filepath.Join(dir, "stopped.db")
	if _, err := s.db.Exec(`VACUUM INTO ?`, stopped); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(stopped, content, options)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reopened.Close() }()
	after, err := reopened.Job(context.Background(), bob, job.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Status != "interrupted" || !slices.Equal(after.CompletedIDs, want) {
		t.Fatalf("job after the stop = %s %v, want interrupted with %v", after.Status, after.CompletedIDs, want)
	}
	view, err := reopened.Get(context.Background(), sender, share.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(view.Recipients, func(p Recipient) bool { return p.UserID == bob.ID })
	if i < 0 || !view.Recipients[i].Saved || view.Recipients[i].SavedFiles != published-1 || !view.Recipients[i].SaveUncertain {
		t.Fatalf("Bob's receipt after the stop = %+v, want %d files saved, the count unconfirmed", view.Recipients, published-1)
	}
	var left int
	if err := reopened.db.QueryRow(`SELECT count(*) FROM share_save_progress`).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 0 {
		t.Fatalf("%d progress rows left after opening; the document should hold them", left)
	}
}
