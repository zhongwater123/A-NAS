package app

import (
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

func openDemoArchiveInputs(t *testing.T) string {
	t.Helper()
	source := t.TempDir()
	if err := WriteDemoCatalog(source); err != nil {
		t.Fatal(err)
	}
	return source
}

func TestCatalogArchivePublishesAllOrNone(t *testing.T) {
	source := openDemoArchiveInputs(t)
	_, installed, err := loadCatalog(source)
	if err != nil {
		t.Fatal(err)
	}
	var songs []archivedCatalogSong
	for _, entry := range installed.Songs[:2] {
		hash, err := catalogAudioHash(filepath.Join(source, entry.File))
		if err != nil {
			t.Fatal(err)
		}
		songs = append(songs, archivedCatalogSong{Entry: entry, SHA: hash})
	}
	dir := t.TempDir()
	store := &Store{retainedSongs: map[string]retainedCatalogSong{}}
	last := filepath.Join(source, songs[1].Entry.File)
	if err := os.Rename(last, last+".held"); err != nil {
		t.Fatal(err)
	}
	if err := store.publishCatalogBatch(dir, source, songs); err == nil {
		t.Fatal("a partial batch was reported as published")
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 || len(store.retainedSongs) != 0 {
		t.Fatalf("partial archive reserved song IDs: %v, %v", entries, err)
	}
	if err := os.Rename(last+".held", last); err != nil {
		t.Fatal(err)
	}
	if err := store.publishCatalogBatch(dir, source, songs); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 || len(store.retainedSongs) != 2 {
		t.Fatalf("batch contents: %v, %v", entries, err)
	}
}

func TestCatalogChecksAudioAgainstSourceManifest(t *testing.T) {
	source := openDemoArchiveInputs(t)
	_, installed, err := loadCatalog(source)
	if err != nil {
		t.Fatal(err)
	}
	entry := &installed.Songs[0]
	path := filepath.Join(source, entry.File)
	entry.SHA256, err = catalogAudioHash(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, 128); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	store := &Store{root: dir, retainedSongs: map[string]retainedCatalogSong{}}
	if err := store.retainCatalog(dir, source, installed, nil); err == nil || !strings.Contains(err.Error(), "source checksum") {
		t.Fatalf("truncated audio was accepted: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("truncated audio reserved an ID: %v, %v", entries, err)
	}
}

func TestCatalogReadsAnOlderOrNewerArchivedStructure(t *testing.T) {
	source := openDemoArchiveInputs(t)
	_, installed, err := loadCatalog(source)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	store := &Store{root: dir, retainedSongs: map[string]retainedCatalogSong{}}
	if err := store.retainCatalog(dir, source, installed, nil); err != nil {
		t.Fatal(err)
	}
	id := installed.Songs[0].ID
	folder := filepath.Dir(store.retainedSongs[id].path)
	path := filepath.Join(folder, archivedSongFile)
	var metadata map[string]any
	if err := readCatalogJSON(path, maxCatalogBytes+256, &metadata); err != nil {
		t.Fatal(err)
	}
	structure := metadata["song"].(map[string]any)["structure"].(map[string]any)
	delete(structure, "model")
	structure["futureOptionalField"] = true
	metadata["timingSha256"] = "legacy-go-type-checksum"
	data, err := json.Marshal(metadata)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := readArchivedCatalogSong(filepath.Dir(folder), id); err != nil || got.song.ID != id {
		t.Fatalf("reading an archive from another schema version: %+v, %v", got, err)
	}
}

func TestCatalogRestoresMissingArchivedAudioOnlyFromMatchingSource(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, CatalogDir)
	if err := WriteDemoCatalog(source); err != nil {
		t.Fatal(err)
	}
	store := &Store{root: root, logger: slog.Default()}
	if err := store.loadCatalogs(t.Context()); err != nil || store.catalog == nil {
		t.Fatalf("load initial catalog: %v", err)
	}
	const id = "demo-fast"
	saved := store.retainedSongs[id]
	if err := os.Remove(saved.path); err != nil {
		t.Fatal(err)
	}
	reopened := &Store{root: root, logger: slog.Default()}
	if err := reopened.loadCatalogs(t.Context()); err != nil || reopened.catalog == nil || reopened.retainedSongs[id].sha != saved.sha {
		t.Fatalf("matching source did not restore the catalog: %v", err)
	}
	if got, err := catalogAudioHash(saved.path); err != nil || got != saved.sha {
		t.Fatalf("restored file has hash %q: %v", got, err)
	}
	if err := os.Remove(saved.path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, saved.song.File), []byte("different audio"), 0o600); err != nil {
		t.Fatal(err)
	}
	badSource := &Store{root: root, logger: slog.Default()}
	if err := badSource.loadCatalogs(t.Context()); err != nil || badSource.catalog != nil {
		t.Fatalf("different audio restored an archive: %v", err)
	}
	if _, err := os.Stat(saved.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("different audio was published: %v", err)
	}
}

func TestCatalogArchiveLockReportsContention(t *testing.T) {
	store := &Store{root: t.TempDir(), logger: slog.Default()}
	lock, err := os.Create(filepath.Join(store.root, catalogArchiveLock))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Close() }()
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := store.loadCatalogs(t.Context()); !errors.Is(err, unix.EWOULDBLOCK) {
		t.Fatalf("lock contention: %v", err)
	}
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	if err := store.loadCatalogs(t.Context()); err != nil {
		t.Fatalf("retry after release: %v", err)
	}
}

func TestDemoCatalogKeepsTheOriginalIDOnlyForItsOriginalContent(t *testing.T) {
	entry := domain.VenusCatalogEntry{Duration: 30, Structure: videocutcompute.Structure{BPM: 120}}
	const hash = "original-audio-hash"
	song := demoSong{id: "demo-test", legacyFingerprint: demoFingerprint(entry, hash)}
	if got := song.catalogID(entry, hash); got != song.id {
		t.Fatalf("original content got ID %q, want %q", got, song.id)
	}

	longer, faster := entry, entry
	longer.Duration++
	faster.Structure.BPM++
	for _, tc := range []struct {
		name  string
		entry domain.VenusCatalogEntry
		hash  string
	}{
		{"different duration", longer, hash},
		{"different structure", faster, hash},
		{"different audio", entry, "changed-audio-hash"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := song.catalogID(tc.entry, tc.hash); !strings.HasPrefix(got, song.id+"-") {
				t.Fatalf("changed content got ID %q, want a new ID under %q", got, song.id)
			}
		})
	}
}
