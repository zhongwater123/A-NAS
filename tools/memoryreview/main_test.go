package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

var alice = photos.Principal{UserID: "user:alice", Username: "alice"}

func shade(t *testing.T, value uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for x := range 8 {
		for y := range 6 {
			img.Set(x, y, color.RGBA{R: value, G: 255 - value, B: 0x40, A: 0xff})
		}
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

// A library that tries the kinds on trial, open as the photo service holds
// it, with a theme story of three photos its owner was shown on 2026-10-08.
func trialLibrary(t *testing.T) (root, libraryID string, assets []string) {
	t.Helper()
	ctx := context.Background()
	root = filepath.Join(t.TempDir(), "photos")
	service, err := photos.Open(root, photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	libs, err := service.Libraries(ctx, alice)
	if err != nil {
		t.Fatal(err)
	}
	for _, lib := range libs {
		if lib.OwnerUserID == alice.UserID {
			libraryID = lib.ID
		}
	}
	for i, name := range []string{"IMG_20231008_100000.jpg", "IMG_20231008_100500.jpg", "IMG_20231008_101000.jpg"} {
		asset, err := service.Import(ctx, alice, photos.ImportRequest{LibraryID: libraryID, Name: name,
			Content: bytes.NewReader(shade(t, uint8(40*i)))})
		if err != nil {
			t.Fatal(err)
		}
		assets = append(assets, asset.ID)
	}
	picks, err := json.Marshal(assets)
	if err != nil {
		t.Fatal(err)
	}
	db, err := sqlitedb.Open(filepath.Join(root, catalogFile), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, statement := range []struct {
		query string
		args  []any
	}{
		{"UPDATE libraries SET memory_trial = 1 WHERE id = ?", []any{libraryID}},
		{`INSERT INTO stories(library_id, day, story_key, kind, shown, anchor_date, picks, cover_asset_id, score, content,
       candidates, created_at) VALUES(?, '2026-10-08', 'theme:snow:2023', 'theme', 1, '2026-10-08', ?, ?, 1, 1, 3, '')`,
			[]any{libraryID, string(picks), assets[1]}},
	} {
		if _, err := db.ExecContext(ctx, statement.query, statement.args...); err != nil {
			t.Fatal(err)
		}
	}
	return root, libraryID, assets
}

// The export reads the live library without changing it and writes what the
// owner saw, with the very originals.
func TestTheExportWritesWhatTheOwnerSaw(t *testing.T) {
	root, libraryID, assets := trialLibrary(t)
	before, err := os.ReadFile(filepath.Join(root, catalogFile))
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "review")
	var stdout bytes.Buffer
	since := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	if err := run(context.Background(), options{root: root, out: out, since: since}, &stdout); err != nil {
		t.Fatal(err)
	}
	if after, err := os.ReadFile(filepath.Join(root, catalogFile)); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("the export changed the Catalog (%v)", err)
	}
	data, err := os.ReadFile(filepath.Join(out, "review.json"))
	if err != nil {
		t.Fatal(err)
	}
	var export Export
	if err := json.Unmarshal(data, &export); err != nil {
		t.Fatal(err)
	}
	if len(export.Libraries) != 1 || export.Libraries[0] != (Library{ID: libraryID, Kind: "private", Reviewer: alice.UserID,
		Memories: 1}) {
		t.Fatalf("libraries: %+v", export.Libraries)
	}
	if len(export.Memories) != 1 {
		t.Fatalf("memories: %+v", export.Memories)
	}
	m := export.Memories[0]
	if m.Key != "theme:snow:2023" || m.Day != "2026-10-08" || m.CoverID != assets[1] || m.TitleSource != "template" ||
		m.Title == "" || m.Why == "" || len(m.Photos) != 3 {
		t.Fatalf("the memory: %+v", m)
	}
	for _, photo := range m.Photos {
		content, err := os.ReadFile(filepath.Join(out, filepath.FromSlash(photo.File)))
		if err != nil {
			t.Fatal(err)
		}
		if sum := sha256.Sum256(content); hex.EncodeToString(sum[:]) != photo.Object || photo.File != "photos/"+photo.Object+".jpg" {
			t.Fatalf("photo %s: %s for object %s", photo.ID, photo.File, photo.Object)
		}
	}
	for _, private := range []string{out, filepath.Join(out, "photos"), filepath.Join(out, "review.json")} {
		if info, err := os.Stat(private); err != nil || info.Mode().Perm()&0o077 != 0 {
			t.Fatalf("%s is open to others: %v, %v", private, info.Mode(), err)
		}
	}
	if err := run(context.Background(), options{root: root, out: out, since: since}, io.Discard); err == nil {
		t.Fatal("the export wrote over an earlier one")
	}
}

// Nothing of the members' stays behind when the export fails.
func TestAFailedExportLeavesNothing(t *testing.T) {
	root, _, _ := trialLibrary(t)
	objects, err := filepath.Glob(filepath.Join(root, "objects", "*", "*", "*"))
	if err != nil || len(objects) == 0 {
		t.Fatalf("objects: %v, %v", objects, err)
	}
	if err := os.Chmod(objects[0], 0o600); err != nil { // the store keeps originals read-only
		t.Fatal(err)
	}
	if err := os.WriteFile(objects[0], []byte("not the photo"), 0o600); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "review")
	err = run(context.Background(), options{root: root, out: out, since: time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)}, io.Discard)
	if err == nil {
		t.Fatal("an original that is not its object was exported")
	}
	if _, statErr := os.Stat(out); !os.IsNotExist(statErr) {
		t.Fatalf("a failed export left %s (%v)", out, statErr)
	}
}

// Without the administrator who reviews it, the shared library is left out.
func TestTheSharedLibraryNeedsItsReviewer(t *testing.T) {
	root, _, _ := trialLibrary(t)
	db, err := sqlitedb.Open(filepath.Join(root, catalogFile), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE libraries SET memory_trial = 1 WHERE kind = 'shared'"); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	since := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	for reviewer, want := range map[string]Library{
		"":           {Kind: "shared", Skipped: "no -shared-reviewer"},
		"user:admin": {Kind: "shared", Reviewer: "user:admin"},
	} {
		out := filepath.Join(t.TempDir(), "review")
		if err := run(context.Background(), options{root: root, out: out, since: since, sharedReviewer: reviewer}, io.Discard); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(out, "review.json"))
		if err != nil {
			t.Fatal(err)
		}
		var export Export
		if err := json.Unmarshal(data, &export); err != nil {
			t.Fatal(err)
		}
		var shared *Library
		for i := range export.Libraries {
			if export.Libraries[i].Kind == "shared" {
				shared = &export.Libraries[i]
			}
		}
		if shared == nil {
			t.Fatalf("reviewer %q: no shared library in %+v", reviewer, export.Libraries)
		}
		want.ID = shared.ID
		if *shared != want {
			t.Fatalf("reviewer %q: %+v, want %+v", reviewer, *shared, want)
		}
	}
}
