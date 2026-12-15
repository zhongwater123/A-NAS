package shares

import (
	"context"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

func receiptTestBackend(manifest []Entry, fullAt string) *testBackend {
	return &testBackend{
		capture: func(_ context.Context, visit func(Entry, io.Reader) error) error {
			for _, entry := range manifest {
				var contents io.Reader
				if !entry.IsDir {
					entry.Size = 1
					contents = strings.NewReader("x")
				}
				if err := visit(entry, contents); err != nil {
					return err
				}
			}
			return nil
		},
		save: func(_ context.Context, entries []Entry, open func(string) (io.ReadCloser, error), commit func(string, func() error) error) error {
			for _, entry := range entries {
				if entry.Path == fullAt {
					return syscall.ENOSPC
				}
				if !entry.IsDir {
					reader, err := open(entry.ID)
					if err != nil {
						return err
					}
					_, err = io.Copy(io.Discard, reader)
					_ = reader.Close()
					if err != nil {
						return err
					}
				}
				if err := commit(entry.ID, func() error { return nil }); err != nil {
					return err
				}
			}
			return nil
		},
	}
}

func receiptTestIDs(t *testing.T, share Share, paths ...string) []string {
	t.Helper()
	ids := make([]string, 0, len(paths))
	for _, path := range paths {
		i := slices.IndexFunc(share.Entries, func(entry Entry) bool { return entry.Path == path })
		if i < 0 {
			t.Fatalf("share fixture missing %q", path)
		}
		ids = append(ids, share.Entries[i].ID)
	}
	return ids
}

func assertSenderSaveReceipt(t *testing.T, s *Store, shareID string, wantSaved bool, wantFiles int) {
	t.Helper()
	view, err := s.Get(context.Background(), sender, shareID, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, receipt := range view.Recipients {
		if receipt.UserID != bob.ID {
			continue
		}
		if receipt.Saved != wantSaved || receipt.SavedFiles != wantFiles || receipt.SaveUncertain {
			t.Fatalf("Bob's sender receipt: %+v, want Saved=%t SavedFiles=%d SaveUncertain=false", receipt, wantSaved, wantFiles)
		}
		return
	}
	t.Fatal("sender did not see Bob's receipt")
}

func TestSaveReceiptCountsContentsNotDirectoryShells(t *testing.T) {
	for _, tt := range []struct {
		name      string
		manifest  []Entry
		selected  []string
		fullAt    string
		published []string
		wantSaved bool
		wantFiles int
		saveAgain []string
	}{
		{
			name: "required ancestor before first file runs out of space",
			manifest: []Entry{
				{Path: "album", IsDir: true},
				{Path: "album/first.bin"},
				{Path: "album/unselected.bin"},
			},
			selected:  []string{"album/first.bin"},
			fullAt:    "album/first.bin",
			published: []string{"album"},
		},
		{
			name: "parent of a directory is not itself empty",
			manifest: []Entry{
				{Path: "album", IsDir: true},
				{Path: "album/empty", IsDir: true},
			},
			selected:  []string{"album"},
			fullAt:    "album/empty",
			published: []string{"album"},
		},
		{
			name: "empty directory is saved even with a similarly named nonempty sibling",
			manifest: []Entry{
				{Path: "album", IsDir: true},
				{Path: "album-other", IsDir: true},
				{Path: "album-other/first.bin"},
			},
			selected:  []string{"album"},
			published: []string{"album"},
			wantSaved: true,
		},
		{
			name: "a completed file survives a later failure and counts once across saves",
			manifest: []Entry{
				{Path: "album", IsDir: true},
				{Path: "album/first.bin"},
				{Path: "album/second.bin"},
			},
			selected:  []string{"album"},
			fullAt:    "album/second.bin",
			published: []string{"album", "album/first.bin"},
			wantSaved: true,
			wantFiles: 1,
			saveAgain: []string{"album/first.bin"},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s, _ := setup(t, receiptTestBackend(tt.manifest, tt.fullAt))
			share := publish(t, s)
			save := func(request string, paths []string, status string) Job {
				t.Helper()
				job, err := s.Save(context.Background(), bob, share.ID, SaveRequest{
					RequestID: request,
					EntryIDs:  receiptTestIDs(t, share, paths...),
					Target:    Target{RootID: "home"},
				})
				if err != nil {
					t.Fatal(err)
				}
				return awaitJob(t, s, job.ID, status)
			}
			status := "completed"
			if tt.fullAt != "" {
				status = "failed"
			}
			done := save("receipt", tt.selected, status)
			if want := receiptTestIDs(t, share, tt.published...); !slices.Equal(done.CompletedIDs, want) {
				t.Fatalf("published nodes: %v, want %v", done.CompletedIDs, want)
			}
			assertSenderSaveReceipt(t, s, share.ID, tt.wantSaved, tt.wantFiles)
			if len(tt.saveAgain) != 0 {
				again := save("receipt-again", tt.saveAgain, "completed")
				if want := receiptTestIDs(t, share, tt.published...); !slices.Equal(again.CompletedIDs, want) {
					t.Fatalf("second save's published nodes: %v, want %v", again.CompletedIDs, want)
				}
				assertSenderSaveReceipt(t, s, share.ID, true, 1)
			}
		})
	}
}

func TestLegacySaveReceipt(t *testing.T) {
	dir := t.TempDir()
	opts := Options{Backend: &testBackend{}, Active: func(context.Context, string) (bool, error) { return true, nil }}
	open := func() *Store {
		t.Helper()
		s, err := Open(filepath.Join(dir, "db"), filepath.Join(dir, "content"), opts)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	// Old versions marked every published directory as saved.
	r := &record{Share: Share{ID: newID(), Sender: sender, Status: "revoked",
		Entries:    []Entry{{ID: "parent", Path: "album", IsDir: true}, {ID: "empty", Path: "album/empty", IsDir: true}},
		Recipients: []Recipient{{UserID: bob.ID, Saved: true}, {UserID: carol.ID, Saved: true}}},
		Jobs: map[string]*storedJob{
			"a": {Job: Job{Status: "failed", UserID: bob.ID, CompletedIDs: []string{"parent"}}},
			"b": {Job: Job{Status: "completed", UserID: carol.ID, CompletedIDs: []string{"parent", "empty"}}},
		}}
	if err := s.persist(r); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := open()
	defer func() { _ = reopened.Close() }()
	view, err := reopened.Get(context.Background(), sender, r.Share.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if view.Recipients[0].Saved || !view.Recipients[1].Saved {
		t.Fatalf("reopened receipts: %+v", view.Recipients)
	}
}

func TestSaveReceiptAfterConfirmedPublicationButMetadataFailure(t *testing.T) {
	for _, tt := range []struct {
		name      string
		manifest  []Entry
		wantSaved bool
		wantFiles int
	}{
		{
			name: "only a directory shell was published",
			manifest: []Entry{
				{Path: "album", IsDir: true},
				{Path: "album/first.bin"},
			},
		},
		{
			name:      "an empty directory was published",
			manifest:  []Entry{{Path: "empty", IsDir: true}},
			wantSaved: true,
		},
		{
			name:      "a whole file was published",
			manifest:  []Entry{{Path: "saved.bin"}},
			wantSaved: true,
			wantFiles: 1,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			backend := receiptTestBackend(tt.manifest, "")
			s, _ := setup(t, backend)
			backend.save = func(_ context.Context, entries []Entry, _ func(string) (io.ReadCloser, error), commit func(string, func() error) error) error {
				// Publish succeeds. The following progress record cannot be persisted.
				return commit(entries[0].ID, s.db.Close)
			}
			share := publish(t, s)
			ids := receiptTestIDs(t, share, tt.manifest[0].Path)
			job, err := s.Save(context.Background(), bob, share.ID, SaveRequest{
				RequestID: "metadata-receipt",
				EntryIDs:  ids,
				Target:    Target{RootID: "home"},
			})
			if err != nil {
				t.Fatal(err)
			}
			done := awaitJob(t, s, job.ID, "failed")
			if !slices.Equal(done.CompletedIDs, ids) || !strings.Contains(done.Error, "recorded") {
				t.Fatalf("confirmed physical publication lost from failed job: %+v", done)
			}
			assertSenderSaveReceipt(t, s, share.ID, tt.wantSaved, tt.wantFiles)
		})
	}
}
