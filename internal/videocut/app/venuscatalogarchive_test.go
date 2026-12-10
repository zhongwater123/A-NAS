package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
		songs = append(songs, archivedCatalogSong{Entry: entry, SHA: hash, TimingSHA: catalogTimingHash(entry)})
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

func TestCatalogChecksArchivedTiming(t *testing.T) {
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
	var metadata archivedCatalogSong
	if err := readCatalogJSON(path, maxCatalogBytes+256, &metadata); err != nil {
		t.Fatal(err)
	}
	metadata.Entry.Duration++
	data, err := json.Marshal(metadata)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readArchivedCatalogSong(filepath.Dir(folder), id); err == nil || !strings.Contains(err.Error(), "timing") {
		t.Fatalf("changed timing was accepted: %v", err)
	}
}
