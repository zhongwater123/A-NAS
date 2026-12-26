package photos_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func writeFile(t *testing.T, path string, content []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func objectFile(root string, content []byte) string {
	sum := sha256.Sum256(content)
	id := hex.EncodeToString(sum[:])
	return filepath.Join(root, "objects", id[0:2], id[2:4], id)
}

// A database-only restore can leave a valid but older Catalog beside newer
// originals. A later restore of the matching Catalog must still work.
func TestReconcileAfterCatalogRestoreKeepsOriginals(t *testing.T) {
	ctx := t.Context()
	service, clock, root := newService(t)
	private, shared := libraries(t, service, alice)
	before, after := encodePNG(30), encodePNG(31)
	importPhoto(t, service, alice, private.ID, "", "before.png", before)
	catalog := filepath.Join(root, "catalog.db")
	save := func(s *photos.Service) []byte {
		t.Helper()
		// Close SQLite before copying so no committed rows remain in the WAL.
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(catalog)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	older := save(service)
	service = openService(t, root, clock.Now)
	asset := importPhoto(t, service, alice, shared.ID, "", "after.png", after)
	current := save(service)

	writeFile(t, catalog, older)
	service = openService(t, root, clock.Now)
	for range 2 {
		report, err := service.Reconcile(ctx)
		if err != nil || report != (photos.ReconcileReport{UnreferencedObjects: 1}) {
			t.Fatalf("reconcile older catalog: %+v, %v", report, err)
		}
		for _, original := range [][]byte{before, after} {
			requireOriginal(t, root, original)
		}
		if _, err := service.Get(ctx, alice, asset.ID); !errors.Is(err, photos.ErrNotFound) {
			t.Fatalf("a retained original must not recreate an asset: %v", err)
		}
	}
	if err := service.Close(); err != nil {
		t.Fatal(err)
	}
	writeFile(t, catalog, current)
	service = openService(t, root, clock.Now)
	if report, err := service.Reconcile(ctx); err != nil || report != (photos.ReconcileReport{}) {
		t.Fatalf("reconcile matching catalog: %+v, %v", report, err)
	}
	content, err := service.Open(ctx, alice, asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = content.Reader.Close() }()
	if got, err := io.ReadAll(content.Reader); err != nil || !bytes.Equal(got, after) {
		t.Fatalf("restored asset read %d of %d bytes: %v", len(got), len(after), err)
	}
}

func requireOriginal(t *testing.T, root string, original []byte) {
	t.Helper()
	got, err := os.ReadFile(objectFile(root, original))
	if err != nil || !bytes.Equal(got, original) {
		t.Fatalf("original changed or lost: read %d of %d bytes: %v", len(got), len(original), err)
	}
}

func TestOpenDoesNotInitializeOverExistingOriginals(t *testing.T) {
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	original := encodePNG(32)
	importPhoto(t, service, alice, private.ID, "", "saved.png", original)
	if err := service.Close(); err != nil {
		t.Fatal(err)
	}
	catalog := filepath.Join(root, "catalog.db")
	if err := os.Remove(catalog); err != nil {
		t.Fatal(err)
	}
	for _, missing := range []bool{true, false} {
		if !missing {
			writeFile(t, catalog, nil)
		}
		if opened, err := photos.Open(root, photos.Options{}); err == nil {
			_ = opened.Close()
			t.Fatalf("initialized a new catalog over existing originals (missing=%v)", missing)
		}
		info, err := os.Stat(catalog)
		if missing && !os.IsNotExist(err) || !missing && (err != nil || info.Size() != 0) {
			t.Fatalf("catalog changed on failed open: %v, %v", info, err)
		}
		requireOriginal(t, root, original)
	}
}

func TestReconcileKeepsObjectMetadataWhenAnAssetRowIsMissing(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "photos")
	embedder := newReadingEmbedder()
	service := routeService(t, root, embedder, redRoute(t, "colour-1"))
	private, _ := libraries(t, service, namedAlice)
	asset := importPhoto(t, service, namedAlice, private.ID, "", "receipt.png", red)
	index(t, service, embedder)
	if _, err := service.CorrectText(ctx, namedAlice, asset.ID, "合计", "35.50"); err != nil {
		t.Fatal(err)
	}
	// Simulate an incomplete Catalog. A normal purge would have removed
	// the object and its corrections in the same transaction.
	db := catalogDB(t, root)
	if _, err := db.Exec("DELETE FROM assets WHERE id = ?", asset.ID); err != nil {
		t.Fatal(err)
	}
	if report, err := service.Reconcile(ctx); err != nil || report.UnreferencedObjects != 1 {
		t.Fatalf("reconcile incomplete catalog: %+v, %v", report, err)
	}
	requireOriginal(t, root, red)
	var correction string
	if err := db.QueryRow("SELECT value FROM text_corrections WHERE field = '合计'").Scan(&correction); err != nil || correction != "35.50" {
		t.Fatalf("correction = %q, %v", correction, err)
	}
}

func TestReconcileRemovesAbandonedStagingButKeepsOriginals(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	kept := importPhoto(t, service, alice, private.ID, "", "kept.png", encodePNG(20))
	lost := importPhoto(t, service, alice, private.ID, "", "lost.png", encodePNG(21))

	// An import interrupted while streaming.
	writeFile(t, filepath.Join(root, "staging", "interrupted.part"), []byte("partial"))
	// This could be a crash leftover or an original missing from the Catalog.
	orphan := encodePNG(22)
	writeFile(t, objectFile(root, orphan), orphan)
	// A file Reconcile does not own.
	writeFile(t, filepath.Join(root, "objects", "zz", "README"), []byte("not an object"))
	// A referenced original that went missing.
	if err := os.Remove(objectFile(root, encodePNG(21))); err != nil {
		t.Fatalf("remove original: %v", err)
	}

	report, err := service.Reconcile(ctx)
	if err != nil {
		t.Fatalf("Reconcile() error = %v", err)
	}
	want := photos.ReconcileReport{StagingRemoved: 1, UnreferencedObjects: 1, MissingObjects: 1, UnexpectedEntries: 1}
	if report != want {
		t.Fatalf("Reconcile() = %+v, want %+v", report, want)
	}
	requireOriginal(t, root, orphan)
	content, err := service.Open(ctx, alice, kept.ID)
	if err != nil {
		t.Fatalf("Open(kept) error = %v", err)
	}
	stored, _ := io.ReadAll(content.Reader)
	_ = content.Reader.Close()
	if !bytes.Equal(stored, encodePNG(20)) {
		t.Fatalf("referenced original changed")
	}
	if _, err := service.Open(ctx, alice, lost.ID); err == nil {
		t.Fatalf("Open(lost) succeeded without its original")
	}

	// Importing the same bytes again heals the missing original.
	importPhoto(t, service, alice, private.ID, "", "lost again.png", encodePNG(21))
	importPhoto(t, service, alice, private.ID, "", "found.png", orphan)
	report, err = service.Reconcile(ctx)
	if err != nil {
		t.Fatalf("second Reconcile() error = %v", err)
	}
	if want := (photos.ReconcileReport{UnexpectedEntries: 1}); report != want {
		t.Fatalf("second Reconcile() = %+v, want %+v", report, want)
	}
}

func TestReconcileLeavesImportsInProgressAlone(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	original := encodePNG(23)
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		_, err := service.Import(ctx, alice, photos.ImportRequest{LibraryID: private.ID, Name: "slow.png", Content: reader})
		done <- err
	}()

	// Once the first write returns, the import has created its staging file
	// and is waiting for more bytes.
	if _, err := writer.Write(original[:10]); err != nil {
		t.Fatalf("write first chunk: %v", err)
	}
	report, err := service.Reconcile(ctx)
	if err != nil || report.StagingRemoved != 0 {
		t.Fatalf("Reconcile() during import = %+v, %v", report, err)
	}
	if _, err := writer.Write(original[10:]); err != nil {
		t.Fatalf("write rest: %v", err)
	}
	_ = writer.Close()
	if err := <-done; err != nil {
		t.Fatalf("Import() error = %v", err)
	}
	if _, err := os.Stat(objectFile(root, original)); err != nil {
		t.Fatalf("original not stored: %v", err)
	}
}
