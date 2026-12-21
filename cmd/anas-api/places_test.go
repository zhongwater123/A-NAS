package main

import (
	"bytes"
	"compress/gzip"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The photo service loads the place table when it is there; a table that is
// missing or unreadable leaves trips off with a warning, and never keeps the
// service from starting.
func TestThePhotoServiceOpensThePlaceTableItCan(t *testing.T) {
	table, err := os.ReadFile(filepath.Join("..", "..", "internal", "photos", "places", "testdata", "places.tsv"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	good := filepath.Join(dir, "places.tsv.gz")
	var packed bytes.Buffer
	writer := gzip.NewWriter(&packed)
	if _, err := writer.Write(table); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	bad := filepath.Join(dir, "bad.tsv.gz")
	for path, data := range map[string][]byte{good: packed.Bytes(), bad: []byte("not a table")} {
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var log bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&log, nil))
	rows := strings.Count(strings.TrimSpace(string(table)), "\n")
	if index := openPlaces(good, logger); index == nil || index.Len() != rows {
		t.Fatalf("openPlaces(table) = %v, want %d places", index, rows)
	}
	if index := openPlaces(filepath.Join(dir, "missing.tsv.gz"), logger); index != nil {
		t.Error("a missing table gave an index")
	}
	if index := openPlaces(bad, logger); index != nil {
		t.Error("an unreadable table gave an index")
	}
	for _, want := range []string{
		"level=INFO msg=\"photo place table loaded\"",
		"level=WARN msg=\"photo place table missing, so memories find no trips\"",
		"level=WARN msg=\"photo place table unreadable, so memories find no trips\"",
	} {
		if !strings.Contains(log.String(), want) {
			t.Errorf("log lacks %q:\n%s", want, log.String())
		}
	}
}
