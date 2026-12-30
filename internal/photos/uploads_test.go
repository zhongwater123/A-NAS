package photos_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

const modified = int64(1764565200123)

// sendUpload opens a resumable upload of content and sends it in parts of
// at most part bytes, then waits for its import.
func sendUpload(t *testing.T, service *photos.Service, p photos.Principal, request photos.UploadRequest, content []byte, part int) photos.UploadStatus {
	t.Helper()
	ctx := context.Background()
	request.Size = int64(len(content))
	id, err := service.BeginUpload(ctx, p, request)
	if err != nil {
		t.Fatalf("BeginUpload() error = %v", err)
	}
	for offset := 0; offset < len(content); offset += part {
		end := min(offset+part, len(content))
		written, err := service.WriteUpload(ctx, p, id, int64(offset), bytes.NewReader(content[offset:end]))
		if err != nil || written != int64(end-offset) {
			t.Fatalf("WriteUpload(%d) = %d, %v", offset, written, err)
		}
	}
	if err := service.FinishUpload(ctx, p, id); err != nil {
		t.Fatalf("FinishUpload() error = %v", err)
	}
	service.WaitUploads()
	status, err := service.UploadStatus(ctx, p, id)
	if err != nil {
		t.Fatalf("UploadStatus() error = %v", err)
	}
	return status
}

// beginPartly opens a resumable upload of content and sends only its first
// 10 bytes, as an upload paused or left behind has.
func beginPartly(t *testing.T, service *photos.Service, request photos.UploadRequest, content []byte) string {
	t.Helper()
	id, err := service.BeginUpload(t.Context(), alice, request)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(t.Context(), alice, id, 0, bytes.NewReader(content[:10])); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestResumableUploadImportsWhatArrivedInParts(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x21)
	request := photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: int64(len(content)), ModifiedMS: modified}

	id, err := service.BeginUpload(ctx, alice, request)
	if err != nil {
		t.Fatalf("BeginUpload() error = %v", err)
	}
	half := len(content) / 2
	if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content[:half])); err != nil {
		t.Fatalf("first part: %v", err)
	}
	status, err := service.UploadStatus(ctx, alice, id)
	if err != nil || status.State != photos.UploadReceiving || status.Offset != int64(half) || status.Size != int64(len(content)) {
		t.Fatalf("after the first part: %+v, %v", status, err)
	}
	// A part that does not start where the upload ends is refused whole.
	if _, err := service.WriteUpload(ctx, alice, id, 1, bytes.NewReader(content[1:])); !errors.Is(err, photos.ErrUploadOffset) {
		t.Fatalf("misplaced part error = %v, want ErrUploadOffset", err)
	}
	// Finishing before every byte arrived is refused too.
	if err := service.FinishUpload(ctx, alice, id); !errors.Is(err, photos.ErrUploadOffset) {
		t.Fatalf("early FinishUpload() error = %v", err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, int64(half), bytes.NewReader(content[half:])); err != nil {
		t.Fatalf("second part: %v", err)
	}
	if err := service.FinishUpload(ctx, alice, id); err != nil {
		t.Fatalf("FinishUpload() error = %v", err)
	}
	// A browser that missed the answer finishes again; nothing changes.
	if err := service.FinishUpload(ctx, alice, id); err != nil {
		t.Fatalf("second FinishUpload() error = %v", err)
	}
	service.WaitUploads()
	status, err = service.UploadStatus(ctx, alice, id)
	if err != nil || status.State != photos.UploadDone || status.AssetID == "" || status.Reused || status.Asset == nil ||
		status.Asset.Name != "a.png" || status.Offset != int64(len(content)) {
		t.Fatalf("done: %+v, %v", status, err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, int64(len(content)), bytes.NewReader(nil)); !errors.Is(err, photos.ErrUploadState) {
		t.Fatalf("part after the import error = %v", err)
	}

	original, err := service.Open(ctx, alice, status.AssetID)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	stored, _ := io.ReadAll(original.Reader)
	_ = original.Reader.Close()
	if sha256.Sum256(stored) != sha256.Sum256(content) {
		t.Fatal("the stored original differs from what was sent")
	}
	for _, dir := range []string{"uploads", "staging"} {
		if entries, _ := os.ReadDir(filepath.Join(root, dir)); len(entries) != 0 {
			t.Fatalf("%s left %d files", dir, len(entries))
		}
	}

	// The asset is found again by its name, size and modification time.
	matches, err := service.MatchAssets(ctx, alice, private.ID, []photos.FileKey{
		{Name: "a.png", Size: int64(len(content)), ModifiedMS: modified},
		{Name: "a.png", Size: int64(len(content)), ModifiedMS: modified + 1},
		{Name: "a.png", Size: int64(len(content)) + 1, ModifiedMS: modified},
		{Name: "b.png", Size: int64(len(content)), ModifiedMS: modified},
		{Name: "a.png", Size: int64(len(content))},
	})
	if err != nil || len(matches) != 5 || matches[0] != status.AssetID || matches[1]+matches[2]+matches[3]+matches[4] != "" {
		t.Fatalf("MatchAssets() = %q, %v", matches, err)
	}
	// Bob cannot see Alice's private library; a trashed asset no longer
	// matches.
	if _, err := service.MatchAssets(ctx, bob, private.ID, []photos.FileKey{{Name: "a.png"}}); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("MatchAssets(bob) error = %v", err)
	}
	if _, err := service.Trash(ctx, alice, status.AssetID); err != nil {
		t.Fatalf("Trash() error = %v", err)
	}
	if matches, err := service.MatchAssets(ctx, alice, private.ID, []photos.FileKey{{Name: "a.png", Size: int64(len(content)), ModifiedMS: modified}}); err != nil || matches[0] != "" {
		t.Fatalf("MatchAssets() after trashing = %q, %v", matches, err)
	}
	if _, err := service.MatchAssets(ctx, alice, private.ID, make([]photos.FileKey, photos.MaxAssetMatches+1)); !errors.Is(err, photos.ErrTooManyMatches) {
		t.Fatalf("MatchAssets() of too many error = %v", err)
	}
}

func TestMatchAssetsKeepsInputPositionsAndPicksTheOldestVisibleCopy(t *testing.T) {
	ctx := t.Context()
	service, clock, _ := newService(t)
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x35)
	create := func(name string) photos.Asset {
		t.Helper()
		asset, err := service.Import(ctx, alice, photos.ImportRequest{
			LibraryID: private.ID, Name: name, ModifiedMS: modified, Content: bytes.NewReader(content),
		})
		if err != nil {
			t.Fatal(err)
		}
		clock.Advance(time.Second)
		return asset
	}
	oldest, newer, other := create("a.png"), create("a.png"), create("另一张.png")
	key := photos.FileKey{Name: "a.png", Size: int64(len(content)), ModifiedMS: modified}
	trimmed, invalid, differentSize, otherKey := key, key, key, key
	trimmed.Name = " a.png "
	invalid.Name = "../a.png"
	differentSize.Size++
	otherKey.Name = "另一张.png"

	check := func(first string) {
		t.Helper()
		for _, trial := range []struct {
			keys []photos.FileKey
			want []string
		}{
			{nil, []string{}},
			{[]photos.FileKey{key, invalid, otherKey, differentSize}, []string{first, "", other.ID, ""}},
			{[]photos.FileKey{key, invalid, otherKey, differentSize, trimmed, key}, []string{first, "", other.ID, "", first, first}},
			{make([]photos.FileKey, photos.MaxAssetMatches), make([]string, photos.MaxAssetMatches)},
		} {
			got, err := service.MatchAssets(ctx, alice, private.ID, trial.keys)
			if err != nil || got == nil || !slices.Equal(got, trial.want) {
				t.Fatalf("match for %d keys = %q, %v; want %q", len(trial.keys), got, err, trial.want)
			}
		}
	}

	check(oldest.ID)
	if _, err := service.Trash(ctx, alice, oldest.ID); err != nil {
		t.Fatal(err)
	}
	check(newer.ID)
}

func TestResumableUploadReusesTheSameBytesOnlyWhenAsked(t *testing.T) {
	service, _, _ := newService(t)
	private, shared := libraries(t, service, alice)
	content := pngBytes(t, 0x42)
	existing := importPhoto(t, service, alice, private.ID, "", "first.png", content)

	reused := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "again.png", ModifiedMS: modified, Reuse: true}, content, 7)
	if reused.State != photos.UploadDone || !reused.Reused || reused.AssetID != existing.ID {
		t.Fatalf("with reuse: %+v, want %s", reused, existing.ID)
	}
	// Without reuse an identical original is a duplicate, as any upload.
	duplicate := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "again.png", ModifiedMS: modified}, content, 1<<20)
	if duplicate.State != photos.UploadDone || duplicate.Reused || duplicate.AssetID == existing.ID || duplicate.AssetID == "" {
		t.Fatalf("without reuse: %+v", duplicate)
	}
	// Reuse looks in the target library only.
	other := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: shared.ID, Name: "again.png", Reuse: true}, content, 1<<20)
	if other.Reused || other.AssetID == existing.ID {
		t.Fatalf("another library reused %+v", other)
	}
}

// A photo the library had before modification times were kept is found by
// its file once a reusing upload of the same file met it, so the next
// project does not send it again (#719 review); only under its own name.
func TestAReusedUploadLeavesItsFileKeyOnTheAsset(t *testing.T) {
	service, _, _ := newService(t)
	ctx := t.Context()
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x43)
	existing := importPhoto(t, service, alice, private.ID, "", "same.png", content)
	key := photos.FileKey{Name: "same.png", Size: int64(len(content)), ModifiedMS: modified}
	if matches, err := service.MatchAssets(ctx, alice, private.ID, []photos.FileKey{key}); err != nil || matches[0] != "" {
		t.Fatalf("before = %q, %v", matches, err)
	}
	renamed := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "other.png", ModifiedMS: modified + 1, Reuse: true}, content, 1<<20)
	if !renamed.Reused || renamed.AssetID != existing.ID {
		t.Fatalf("reuse under another name = %+v", renamed)
	}
	other := photos.FileKey{Name: "other.png", Size: key.Size, ModifiedMS: modified + 1}
	if matches, err := service.MatchAssets(ctx, alice, private.ID, []photos.FileKey{other}); err != nil || matches[0] != "" {
		t.Fatalf("another name matched = %q, %v", matches, err)
	}
	reused := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "same.png", ModifiedMS: modified, Reuse: true}, content, 1<<20)
	if !reused.Reused || reused.AssetID != existing.ID {
		t.Fatalf("reuse = %+v", reused)
	}
	if matches, err := service.MatchAssets(ctx, alice, private.ID, []photos.FileKey{key}); err != nil || matches[0] != existing.ID {
		t.Fatalf("after = %q, %v, want %s", matches, err, existing.ID)
	}
}

// A file sent whole again reclaims what an earlier upload of it left
// behind, as a page reloaded midway leaves it; an upload still moving, and
// one of another file, stay (#719 review).
func TestAFileSentWholeReclaimsItsAbandonedUploads(t *testing.T) {
	ctx := context.Background()
	service, clock, root := newService(t)
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x44)
	request := photos.UploadRequest{LibraryID: private.ID, Name: "again.png", ModifiedMS: modified, Size: int64(len(content))}
	left := beginPartly(t, service, request, content)
	other := request
	other.Name = "other.png"
	another := beginPartly(t, service, other, content)
	clock.Advance(3 * time.Minute)
	// A part arrived for it just now: someone is still sending it.
	moving := beginPartly(t, service, request, content)
	if status := sendUpload(t, service, alice, request, content, 1<<20); status.State != photos.UploadDone {
		t.Fatalf("sent whole = %+v", status)
	}
	if _, err := service.UploadStatus(ctx, alice, left); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("the upload left behind = %v, want not found", err)
	}
	if _, err := os.Stat(filepath.Join(root, "uploads", left+".part")); !os.IsNotExist(err) {
		t.Fatalf("its part = %v, want removed", err)
	}
	for _, id := range []string{another, moving} {
		if status, err := service.UploadStatus(ctx, alice, id); err != nil || status.State != photos.UploadReceiving {
			t.Fatalf("upload %s = %+v, %v; want still receiving", id, status, err)
		}
	}
}

// A paused upload keeps what it received when the same file is sent whole
// somewhere else: into another directory of the library, or for another
// VideoCut work. Only the same file sent to the same place takes it as left
// behind, as a reloaded page sends it again. The NAS web sends every upload
// to the library root, so there "another album" is still the same place.
func TestAPausedUploadSurvivesTheSameFileSentElsewhere(t *testing.T) {
	ctx := context.Background()
	service, clock, _ := newService(t)
	private, _ := libraries(t, service, alice)
	trips, err := service.CreateDirectory(ctx, alice, private.ID, "", "trips")
	if err != nil {
		t.Fatal(err)
	}
	content := pngBytes(t, 0x47)
	request := photos.UploadRequest{LibraryID: private.ID, Name: "paused.png", ModifiedMS: modified, Size: int64(len(content))}
	forWork := request
	forWork.VenusProjectID = "project:first"
	atRoot, atWork := beginPartly(t, service, request, content), beginPartly(t, service, forWork, content)
	clock.Advance(3 * time.Minute)
	elsewhere := request
	elsewhere.DirectoryID = trips.ID
	otherWork := request
	otherWork.VenusProjectID = "project:second"
	for _, r := range []photos.UploadRequest{elsewhere, otherWork} {
		if status := sendUpload(t, service, alice, r, content, 1<<20); status.State != photos.UploadDone {
			t.Fatalf("sent whole to %+v = %+v", r, status)
		}
	}
	// The offset is the part file's length: the bytes are still there.
	for _, id := range []string{atRoot, atWork} {
		if status, err := service.UploadStatus(ctx, alice, id); err != nil || status.State != photos.UploadReceiving || status.Offset != 10 {
			t.Fatalf("paused upload %s = %+v, %v; want still receiving at 10", id, status, err)
		}
	}
	// It resumes from where it paused.
	if written, err := service.WriteUpload(ctx, alice, atRoot, 10, bytes.NewReader(content[10:])); err != nil || written != int64(len(content)-10) {
		t.Fatalf("resumed = %d, %v", written, err)
	}
	if err := service.FinishUpload(ctx, alice, atRoot); err != nil {
		t.Fatalf("FinishUpload() = %v", err)
	}
	// The same file sent whole to the same place still reclaims it.
	clock.Advance(3 * time.Minute)
	sendUpload(t, service, alice, forWork, content, 1<<20)
	if _, err := service.UploadStatus(ctx, alice, atWork); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("the work's upload left behind = %v, want not found", err)
	}
}

func TestResumableUploadBelongsToItsUploader(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	private, shared := libraries(t, service, alice)
	content := pngBytes(t, 0x10)
	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: shared.ID, Name: "s.png", Size: int64(len(content))})
	if err != nil {
		t.Fatalf("BeginUpload() error = %v", err)
	}
	if _, err := service.UploadStatus(ctx, bob, id); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("UploadStatus(bob) error = %v", err)
	}
	if _, err := service.WriteUpload(ctx, bob, id, 0, bytes.NewReader(content)); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("WriteUpload(bob) error = %v", err)
	}
	if err := service.FinishUpload(ctx, bob, id); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("FinishUpload(bob) error = %v", err)
	}
	if err := service.CancelUpload(ctx, bob, id); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("CancelUpload(bob) error = %v", err)
	}
	assistant := photos.Principal{UserID: alice.UserID, Assistant: true}
	if _, err := service.UploadStatus(ctx, assistant, id); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("UploadStatus(assistant) error = %v", err)
	}
	if _, err := service.BeginUpload(ctx, assistant, photos.UploadRequest{LibraryID: private.ID, Name: "a.png"}); !errors.Is(err, photos.ErrForbidden) {
		t.Fatalf("BeginUpload(assistant) error = %v", err)
	}
	if _, err := service.BeginUpload(ctx, bob, photos.UploadRequest{LibraryID: private.ID, Name: "a.png"}); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("BeginUpload(bob, alice's library) error = %v", err)
	}
}

func TestResumableUploadLimitsFailuresAndCancellation(t *testing.T) {
	ctx := context.Background()
	c := newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := photos.Open(root, photos.Options{Now: c.Now, DisableCapacityReserve: true, MaxImportBytes: 64, MaxVideoBytes: 1024})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	private, _ := libraries(t, service, alice)

	if _, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "big.mp4", Size: 1025}); !errors.Is(err, photos.ErrTooLarge) {
		t.Fatalf("BeginUpload() past the video limit error = %v", err)
	}
	if _, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "../a.png", Size: 1}); !errors.Is(err, photos.ErrInvalidName) {
		t.Fatalf("BeginUpload() with a bad name error = %v", err)
	}
	// What is not a photo or a video fails in the import, with the code a
	// single-request upload answers.
	failed := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "notes.png"}, []byte("plain text, not a picture"), 5)
	if failed.State != photos.UploadFailed || failed.Error == nil || failed.Error.Code != "unsupported_media_type" || failed.AssetID != "" {
		t.Fatalf("unsupported upload: %+v", failed)
	}
	// A photo past its own limit fails once its type is known.
	tooLarge := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "large.png"}, append(pngBytes(t, 1), make([]byte, 64)...), 1024)
	if tooLarge.State != photos.UploadFailed || tooLarge.Error.Code != "too_large" {
		t.Fatalf("photo past its limit: %+v", tooLarge)
	}

	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "c.png", Size: 10})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader([]byte("12345"))); err != nil {
		t.Fatal(err)
	}
	if err := service.CancelUpload(ctx, alice, id); err != nil {
		t.Fatalf("CancelUpload() error = %v", err)
	}
	if _, err := service.UploadStatus(ctx, alice, id); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("UploadStatus() after cancel error = %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "uploads", id+".part")); !os.IsNotExist(err) {
		t.Fatalf("canceled upload kept its bytes: %v", err)
	}
}

func TestResumableUploadsExpireAndSurviveRestarts(t *testing.T) {
	ctx := context.Background()
	c := newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service, err := photos.Open(root, photos.Options{Now: c.Now, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x33)
	waiting, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "w.png", Size: int64(len(content))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(ctx, alice, waiting, 0, bytes.NewReader(content[:10])); err != nil {
		t.Fatal(err)
	}
	cut, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "x.png", Size: 1})
	if err != nil {
		t.Fatal(err)
	}
	// A stop during this one's import leaves it importing.
	if err := service.SetUploadState(ctx, cut, photos.UploadImporting); err != nil {
		t.Fatal(err)
	}
	// Reconciliation after a restart leaves the waiting upload's bytes.
	_ = service.Close()
	service = openService(t, root, c.Now)
	if _, err := service.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	status, err := service.UploadStatus(ctx, alice, waiting)
	if err != nil || status.State != photos.UploadReceiving || status.Offset != 10 {
		t.Fatalf("waiting upload after a restart: %+v, %v", status, err)
	}
	if status, err := service.UploadStatus(ctx, alice, cut); err != nil || status.State != photos.UploadFailed || status.Error.Code != "interrupted" {
		t.Fatalf("interrupted import after a restart: %+v, %v", status, err)
	}

	// A part file no upload owns goes at the next expiry; an upload no part
	// arrived for in a day goes after it.
	orphan := filepath.Join(root, "uploads", "orphan.part")
	if err := os.WriteFile(orphan, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if expired, err := service.ExpireUploads(ctx); err != nil || expired != 0 {
		t.Fatalf("ExpireUploads() = %d, %v", expired, err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan part file kept: %v", err)
	}
	c.Advance(25 * time.Hour)
	if expired, err := service.ExpireUploads(ctx); err != nil || expired != 1 {
		t.Fatalf("ExpireUploads() a day later = %d, %v", expired, err)
	}
	if _, err := service.UploadStatus(ctx, alice, waiting); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("expired upload error = %v", err)
	}
	if entries, _ := os.ReadDir(filepath.Join(root, "uploads")); len(entries) != 0 {
		t.Fatalf("expired upload left %d files", len(entries))
	}
	c.Advance(7 * 24 * time.Hour)
	if expired, err := service.ExpireUploads(ctx); err != nil || expired != 1 {
		t.Fatalf("ExpireUploads() of the failed result = %d, %v", expired, err)
	}
}

// cutPart stands in for a part whose connection dropped after some bytes.
type cutPart struct{ data []byte }

func (c *cutPart) Read(p []byte) (int, error) {
	if len(c.data) == 0 {
		return 0, errors.New("connection reset")
	}
	n := copy(p, c.data)
	c.data = c.data[n:]
	return n, nil
}

func TestResumableUploadsAreBoundedPerMember(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	private, _ := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	var first string
	for i := range 64 {
		id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: 10})
		if err != nil {
			t.Fatalf("upload %d: %v", i, err)
		}
		if first == "" {
			first = id
		}
	}
	if _, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: 10}); !errors.Is(err, photos.ErrTooManyUploads) {
		t.Fatalf("65th upload error = %v, want ErrTooManyUploads", err)
	}
	// Another member has a limit of their own; a canceled upload frees a place.
	if _, err := service.BeginUpload(ctx, bob, photos.UploadRequest{LibraryID: bobPrivate.ID, Name: "b.png", Size: 10}); err != nil {
		t.Fatalf("bob's upload: %v", err)
	}
	if err := service.CancelUpload(ctx, alice, first); err != nil {
		t.Fatal(err)
	}
	if _, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: 10}); err != nil {
		t.Fatalf("upload after a cancel: %v", err)
	}
}

func TestResumableUploadResultsKeepTheNewest(t *testing.T) {
	defer photos.SetMaxUploadResults(2)()
	ctx := context.Background()
	service, clock, _ := newService(t)
	private, _ := libraries(t, service, alice)
	var ids []string
	for i := range 3 {
		status := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "x.png"}, []byte("not a picture"), 64)
		if status.State != photos.UploadFailed {
			t.Fatalf("upload %d: %+v", i, status)
		}
		ids = append(ids, status.ID)
		clock.Advance(time.Second)
	}
	if _, err := service.UploadStatus(ctx, alice, ids[0]); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("oldest result kept: %v", err)
	}
	for _, id := range ids[1:] {
		if _, err := service.UploadStatus(ctx, alice, id); err != nil {
			t.Fatalf("newer result %s: %v", id, err)
		}
	}
}

func TestPartsArrivingKeepAnUploadAndAnImportKeepsItsPart(t *testing.T) {
	ctx := context.Background()
	service, clock, root := newService(t)
	private, _ := libraries(t, service, alice)
	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: 100})
	if err != nil {
		t.Fatal(err)
	}
	// Late in the day a part is cut off after 10 bytes; those bytes still
	// count as activity.
	clock.Advance(23 * time.Hour)
	if written, _ := service.WriteUpload(ctx, alice, id, 0, &cutPart{data: make([]byte, 10)}); written != 10 {
		t.Fatalf("written = %d", written)
	}
	clock.Advance(2 * time.Hour)
	if expired, err := service.ExpireUploads(ctx); err != nil || expired != 0 {
		t.Fatalf("ExpireUploads() = %d, %v", expired, err)
	}
	// An upload whose import has not yet moved its part keeps the part.
	if err := service.SetUploadState(ctx, id, photos.UploadImporting); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ExpireUploads(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "uploads", id+".part")); err != nil {
		t.Fatalf("importing upload lost its part: %v", err)
	}
}

func TestConcurrentReusingUploadsMakeOneAsset(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x55)
	var ids []string
	for range 4 {
		request := photos.UploadRequest{LibraryID: private.ID, Name: "same.png", Size: int64(len(content)), Reuse: true}
		id, err := service.BeginUpload(ctx, alice, request)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content)); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	for _, id := range ids {
		if err := service.FinishUpload(ctx, alice, id); err != nil {
			t.Fatal(err)
		}
	}
	service.WaitUploads()
	assets := map[string]bool{}
	reused := 0
	for _, id := range ids {
		status, err := service.UploadStatus(ctx, alice, id)
		if err != nil || status.State != photos.UploadDone {
			t.Fatalf("%s: %+v, %v", id, status, err)
		}
		assets[status.AssetID] = true
		if status.Reused {
			reused++
		}
	}
	if len(assets) != 1 || reused != len(ids)-1 {
		t.Fatalf("assets %v, reused %d", assets, reused)
	}
}

func TestAnUploadWhoseBytesAllArrivedImportsWhenAskedAbout(t *testing.T) {
	ctx := context.Background()
	c := newClock()
	root := filepath.Join(t.TempDir(), "photos")
	service := openService(t, root, c.Now)
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x44)
	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "late.png", Size: int64(len(content))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	// The service stopped before the last part's answer started the import;
	// tusd will not finish an upload whose offset is its size again.
	_ = service.Close()
	service = openService(t, root, c.Now)
	if _, err := service.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	status, err := service.UploadStatus(ctx, alice, id)
	if err != nil || status.State != photos.UploadImporting {
		t.Fatalf("asked about: %+v, %v", status, err)
	}
	service.WaitUploads()
	if status, err = service.UploadStatus(ctx, alice, id); err != nil || status.State != photos.UploadDone || status.AssetID == "" {
		t.Fatalf("imported: %+v, %v", status, err)
	}
}

func TestAnUploadWhoseDirectoryWentFailsAndDropsItsBytes(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	directory, err := service.CreateDirectory(ctx, alice, private.ID, "", "旅行")
	if err != nil {
		t.Fatal(err)
	}
	content := pngBytes(t, 0x45)
	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, DirectoryID: directory.ID, Name: "gone.png", Size: int64(len(content))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	if err := service.DeleteDirectory(ctx, alice, directory.ID); err != nil {
		t.Fatal(err)
	}
	if err := service.FinishUpload(ctx, alice, id); err != nil {
		t.Fatal(err)
	}
	service.WaitUploads()
	status, err := service.UploadStatus(ctx, alice, id)
	if err != nil || status.State != photos.UploadFailed || status.Error.Code != "not_found" {
		t.Fatalf("status = %+v, %v", status, err)
	}
	if entries, _ := os.ReadDir(filepath.Join(root, "uploads")); len(entries) != 0 {
		t.Fatalf("the failed upload left %d files", len(entries))
	}
}

// Uploads whose bytes all arrived faster than they import wait in line for
// an import slot. The line holds no goroutine and counts toward the member's
// limit on unfinished uploads, so it is bounded; once slots free, it imports.
func TestUploadsWaitingToImportAreBoundedAndImportOnceSlotsFree(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	private, _ := libraries(t, service, alice)
	release := service.HoldImports()
	goroutines := runtime.NumGoroutine()
	var ids []string
	for i := range 64 {
		content := pngBytes(t, uint8(i))
		id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: int64(len(content))})
		if err != nil {
			t.Fatalf("upload %d: %v", i, err)
		}
		if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content)); err != nil {
			t.Fatal(err)
		}
		if err := service.FinishUpload(ctx, alice, id); err != nil {
			t.Fatalf("FinishUpload(%d) error = %v", i, err)
		}
		ids = append(ids, id)
	}
	// Asked about, one waiting reads as importing and joins the line once.
	if status, err := service.UploadStatus(ctx, alice, ids[0]); err != nil || status.State != photos.UploadImporting {
		t.Fatalf("waiting upload: %+v, %v", status, err)
	}
	if waiting, running := service.ImportsInLine(); waiting != 64 || running != 2 {
		t.Fatalf("in line %d, running %d; want 64 waiting behind the 2 held slots", waiting, running)
	}
	if grown := runtime.NumGoroutine() - goroutines; grown > 8 {
		t.Fatalf("waiting uploads hold %d more goroutines", grown)
	}
	if _, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: 10}); !errors.Is(err, photos.ErrTooManyUploads) {
		t.Fatalf("an upload past a full line: %v, want ErrTooManyUploads", err)
	}

	// At most two import at a time once the slots are free, until the line is empty.
	var mostRunning int
	var mu sync.Mutex
	defer photos.SetAfterUploadImport(func(string) {
		_, running := service.ImportsInLine()
		mu.Lock()
		mostRunning = max(mostRunning, running)
		mu.Unlock()
	})()
	release()
	service.WaitUploads()
	if mostRunning == 0 || mostRunning > 2 {
		t.Fatalf("imports running at once: %d", mostRunning)
	}
	for _, id := range ids {
		if status, err := service.UploadStatus(ctx, alice, id); err != nil || status.State != photos.UploadDone || status.AssetID == "" {
			t.Fatalf("%s: %+v, %v", id, status, err)
		}
	}
	if waiting, running := service.ImportsInLine(); waiting != 0 || running != 0 {
		t.Fatalf("after the line emptied: %d waiting, %d running", waiting, running)
	}
	if _, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: 10}); err != nil {
		t.Fatalf("an upload once the line emptied: %v", err)
	}
}

// A waiting upload canceled before its turn imports nothing.
func TestAnUploadCanceledWhileWaitingToImportIsSkipped(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	release := service.HoldImports()
	content := pngBytes(t, 0x61)
	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "a.png", Size: int64(len(content))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	if err := service.FinishUpload(ctx, alice, id); err != nil {
		t.Fatal(err)
	}
	if err := service.CancelUpload(ctx, alice, id); err != nil {
		t.Fatalf("CancelUpload() while waiting = %v", err)
	}
	release()
	service.WaitUploads()
	if _, err := service.UploadStatus(ctx, alice, id); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("canceled upload: %v", err)
	}
	if page, err := service.Timeline(ctx, alice, private.ID, "", 100); err != nil || len(page.Assets) != 0 {
		t.Fatalf("timeline = %+v, %v", page, err)
	}
	if entries, _ := os.ReadDir(filepath.Join(root, "uploads")); len(entries) != 0 {
		t.Fatalf("the canceled upload left %d files", len(entries))
	}
}

// The importer can claim the part between CancelUpload's read and delete.
// The trigger makes that interleaving deterministic at the conditional delete.
func TestCancelUploadKeepsThePartWhenImportClaimsIt(t *testing.T) {
	ctx := context.Background()
	service, _, root := newService(t)
	private, _ := libraries(t, service, alice)
	content := pngBytes(t, 0x61)
	id, err := service.BeginUpload(ctx, alice, photos.UploadRequest{LibraryID: private.ID, Name: "claimed.png", Size: int64(len(content))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.WriteUpload(ctx, alice, id, 0, bytes.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	if _, err := catalogDB(t, root).Exec(`CREATE TRIGGER claim_before_cancel BEFORE DELETE ON uploads
		WHEN OLD.state = 'receiving' BEGIN
		  UPDATE uploads SET state = 'importing' WHERE id = OLD.id;
		  SELECT RAISE(IGNORE);
		END`); err != nil {
		t.Fatal(err)
	}
	if err := service.CancelUpload(ctx, alice, id); !errors.Is(err, photos.ErrUploadState) {
		t.Fatalf("cancel after claim = %v, want ErrUploadState", err)
	}
	status, err := service.UploadStatus(ctx, alice, id)
	if err != nil || status.State != photos.UploadImporting {
		t.Fatalf("claimed upload = %+v, %v", status, err)
	}
	part, err := os.ReadFile(filepath.Join(root, "uploads", id+".part"))
	if err != nil || !bytes.Equal(part, content) {
		t.Fatalf("claimed part has %d bytes, want original %d bytes: %v", len(part), len(content), err)
	}
}

// A Live Photo's MOV sent on its own records its upload done with the
// stills it completed in the transaction that pairs them: a stop right after
// the pairing leaves an upload that still answers with them.
func TestALivePhotoMOVUploadIsRecordedWithItsPairing(t *testing.T) {
	ctx := context.Background()
	probe := motionProbe()
	probe.Format.Tags = map[string]string{"com.apple.quicktime.content.identifier": liveID}
	service, decoder, root := videoService(t, probe)
	private, _ := libraries(t, service, alice)
	still := importStill(t, service, alice, private.ID, "IMG_7.jpg", appleJPEG(t, liveID))

	var atStop photos.UploadStatus
	var stopErr error
	defer photos.SetAfterUploadImport(func(id string) { atStop, stopErr = service.UploadStatus(ctx, alice, id) })()
	status := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "IMG_7.MOV"}, movieBytes(), 1<<20)
	if stopErr != nil || atStop.State != photos.UploadDone || atStop.AssetID != "" || !sameIDs(atStop.Completed, still.ID) {
		t.Fatalf("right after the pairing: %+v, %v", atStop, stopErr)
	}

	_ = service.Close()
	service, err := photos.Open(root, photos.Options{Media: decoder, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	reopened, err := service.UploadStatus(ctx, alice, status.ID)
	if err != nil || reopened.State != photos.UploadDone || !sameIDs(reopened.Completed, still.ID) || reopened.Completed[0].Motion == nil {
		t.Fatalf("after reopening: %+v, %v", reopened, err)
	}
	// The MOV became no video of its own.
	page, err := service.Timeline(ctx, alice, private.ID, "", 100)
	if err != nil || len(page.Assets) != 1 || page.Assets[0].ID != still.ID {
		t.Fatalf("timeline = %+v, %v", page, err)
	}
}

func TestAVenusUploadReceiptSurvivesBeforeTheWorkAttachesIt(t *testing.T) {
	defer photos.SetMaxUploadResults(1)()
	ctx := t.Context()
	service, decoder, root := videoService(t, motionProbe())
	private, _ := libraries(t, service, alice)
	original := movieBytes()
	const project = "project:resume"
	originalFile := photos.FileKey{Name: "trip.mov", Size: int64(len(original)), ModifiedMS: 1200}
	upload := sendUpload(t, service, alice, photos.UploadRequest{
		LibraryID: private.ID, Name: originalFile.Name, ModifiedMS: originalFile.ModifiedMS, VenusProjectID: project, Reuse: true,
	}, original, 1<<20)
	if upload.State != photos.UploadDone || upload.AssetID == "" {
		t.Fatalf("uploaded: %+v", upload)
	}
	sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: "later.mov"}, original, 1<<20)
	if _, err := service.UploadStatus(ctx, alice, upload.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("ordinary upload status was not pruned: %v", err)
	}

	if err := service.Close(); err != nil {
		t.Fatal(err)
	}
	service, err := photos.Open(root, photos.Options{Media: decoder, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := service.Close(); err != nil {
			t.Error(err)
		}
	})
	owner := granting(alice)
	for _, scope := range []string{project, "project:other"} {
		grant, err := service.RegisterGrant(ctx, owner, scope, []string{upload.AssetID})
		if err != nil {
			t.Fatal(err)
		}
		receipt, err := service.LookupGrantedTransfer(ctx, owner, grant.ID, upload.AssetID, originalFile)
		if err != nil || receipt == nil || (receipt.Bytes != nil) != (scope == project) {
			t.Fatalf("receipt for %s after restart: %+v %v", scope, receipt, err)
		}
		if receipt.Bytes != nil && *receipt.Bytes != int64(len(original)) {
			t.Fatalf("received %d bytes, want %d", *receipt.Bytes, len(original))
		}
	}
}

func TestAVenusReceiptStopsCountingAtItsRetentionCutoffBeforeCleanup(t *testing.T) {
	ctx := t.Context()
	start := time.Now().UTC().Truncate(time.Second).Add(24 * time.Hour)
	clock := clocktest.New(start)
	root := filepath.Join(t.TempDir(), "photos")
	service, err := photos.Open(root, photos.Options{Media: &videoDecoder{probe: motionProbe()}, DisableCapacityReserve: true, Now: clock.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	private, _ := libraries(t, service, alice)
	original := movieBytes()
	const project = "project:retention"
	file := photos.FileKey{Name: "late.mov", Size: int64(len(original)), ModifiedMS: modified}
	upload := sendUpload(t, service, alice, photos.UploadRequest{
		LibraryID: private.ID, Name: file.Name, ModifiedMS: file.ModifiedMS, VenusProjectID: project,
	}, original, 1<<20)
	owner := granting(alice)
	grant, err := service.RegisterGrant(ctx, owner, project, []string{upload.AssetID})
	if err != nil {
		t.Fatal(err)
	}
	const retention = 30 * 24 * time.Hour
	clock.Advance(retention)
	atCutoff, err := service.LookupGrantedTransfer(ctx, owner, grant.ID, upload.AssetID, file)
	if err != nil || atCutoff == nil || atCutoff.Bytes == nil || atCutoff.ReceiptID != upload.ID {
		t.Fatalf("receipt on the inclusive cutoff: %+v, %v", atCutoff, err)
	}
	clock.Advance(time.Nanosecond)
	expired, err := service.LookupGrantedTransfer(ctx, owner, grant.ID, upload.AssetID, file)
	if err != nil || expired == nil || expired.Bytes != nil || expired.ReceiptID != "" ||
		expired.CoverageFrom == nil || !expired.CoverageFrom.Equal(start.Add(time.Nanosecond)) {
		t.Fatalf("expired receipt before cleanup: %+v, %v", expired, err)
	}
	var stillStored int
	if err := catalog(t, root).QueryRow("SELECT COUNT(*) FROM venus_upload_receipts WHERE id = ?", upload.ID).Scan(&stillStored); err != nil || stillStored != 1 {
		t.Fatalf("physical receipt without cleanup: %d, %v", stillStored, err)
	}
}

// A work's receipts go with its revoked grant and with its member; a work
// already revoked records none, and a scope that is no work records none.
func TestVenusUploadReceiptsFollowTheirGrantAndMember(t *testing.T) {
	ctx := t.Context()
	service, _, root := videoService(t, motionProbe())
	private, _ := libraries(t, service, alice)
	db := catalog(t, root)
	receipts := func() int {
		t.Helper()
		var n int
		if err := db.QueryRow("SELECT COUNT(*) FROM venus_upload_receipts").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	upload := func(name, project string) photos.UploadStatus {
		t.Helper()
		status := sendUpload(t, service, alice, photos.UploadRequest{LibraryID: private.ID, Name: name, ModifiedMS: modified, VenusProjectID: project}, movieBytes(), 1<<20)
		if status.State != photos.UploadDone {
			t.Fatalf("upload %s = %+v", name, status)
		}
		return status
	}

	upload("plain.mov", "")
	upload("other.mov", "album:1")
	upload("long.mov", "project:"+string(bytes.Repeat([]byte("x"), 128)))
	if n := receipts(); n != 0 {
		t.Fatalf("receipts without a work = %d", n)
	}

	revoked := upload("revoked.mov", "project:revoked")
	if n := receipts(); n != 1 {
		t.Fatalf("receipts of a work = %d", n)
	}
	grant, err := service.RegisterGrant(ctx, granting(alice), "project:revoked", []string{revoked.AssetID})
	if err != nil {
		t.Fatal(err)
	}
	if err := service.RevokeGrant(ctx, grant.ID); err != nil {
		t.Fatal(err)
	}
	if n := receipts(); n != 0 {
		t.Fatalf("receipts after the work's grant was revoked = %d", n)
	}
	upload("again.mov", "project:revoked")
	if n := receipts(); n != 0 {
		t.Fatalf("a revoked work recorded a receipt: %d", n)
	}

	upload("mine.mov", "project:member")
	if n := receipts(); n != 1 {
		t.Fatalf("receipts before the member left = %d", n)
	}
	if _, err := service.RemoveAccount(ctx, photos.AccountRemoval{UserID: alice.UserID}); err != nil {
		t.Fatal(err)
	}
	if n := receipts(); n != 0 {
		t.Fatalf("receipts after the member left = %d", n)
	}
}

// pacedPart is a part that arrives over a slow link: before each read after
// the first, arriving runs, as the clock and other requests move meanwhile.
type pacedPart struct {
	content  []byte
	reads    int
	arriving func(read int)
}

func (p *pacedPart) Read(buffer []byte) (int, error) {
	if len(p.content) == 0 {
		return 0, io.EOF
	}
	p.reads++
	if p.reads > 1 {
		p.arriving(p.reads)
	}
	n := copy(buffer[:min(len(buffer), 1<<20)], p.content)
	p.content = p.content[n:]
	return n, nil
}

// One part that takes minutes over a slow link keeps its upload alive: the
// same file sent whole meanwhile does not take it as left behind.
func TestAPartStillArrivingIsNotReclaimed(t *testing.T) {
	ctx := context.Background()
	service, clock, _ := newService(t)
	private, _ := libraries(t, service, alice)
	content := bytes.Repeat([]byte{0x45}, 3<<20)
	request := photos.UploadRequest{LibraryID: private.ID, Name: "slow.png", ModifiedMS: modified, Size: int64(len(content))}
	slow, err := service.BeginUpload(ctx, alice, request)
	if err != nil {
		t.Fatal(err)
	}
	part := &pacedPart{content: content, arriving: func(read int) {
		clock.Advance(90 * time.Second)
		if read == 3 {
			// Three minutes into the part, the same file arrives whole.
			sendUpload(t, service, alice, request, content, 1<<20)
		}
	}}
	if written, err := service.WriteUpload(ctx, alice, slow, 0, part); err != nil || written != int64(len(content)) {
		t.Fatalf("WriteUpload() = %d, %v", written, err)
	}
	// All its bytes are there; asking about it starts its import.
	if status, err := service.UploadStatus(ctx, alice, slow); err != nil || status.Offset != int64(len(content)) {
		t.Fatalf("the slow upload = %+v, %v; want it whole", status, err)
	}
}

// A member who resumes an upload just after another upload of the same file
// found it left behind keeps it, and the part just sent: the reclaim decides
// again when it discards, not from its earlier query.
func TestAPartThatArrivesAfterTheReclaimLookedKeepsItsUpload(t *testing.T) {
	ctx := context.Background()
	service, clock, _ := newService(t)
	private, _ := libraries(t, service, alice)
	content := bytes.Repeat([]byte{0x46}, 3<<20)
	request := photos.UploadRequest{LibraryID: private.ID, Name: "resumed.png", ModifiedMS: modified, Size: int64(len(content))}
	resumed, err := service.BeginUpload(ctx, alice, request)
	if err != nil {
		t.Fatal(err)
	}
	clock.Advance(3 * time.Minute)
	arrived := false
	defer photos.SetAfterReclaimQuery(func(string) {
		if arrived {
			return
		}
		arrived = true
		if written, err := service.WriteUpload(ctx, alice, resumed, 0, bytes.NewReader(content[:1<<20])); err != nil || written != 1<<20 {
			t.Fatalf("the resumed part = %d, %v", written, err)
		}
	})()
	sendUpload(t, service, alice, request, content, 1<<20)
	if !arrived {
		t.Fatal("the reclaim never found the idle upload")
	}
	if status, err := service.UploadStatus(ctx, alice, resumed); err != nil || status.Offset != 1<<20 {
		t.Fatalf("the resumed upload = %+v, %v; want its part kept", status, err)
	}
}

// A file whose name has spaces around it is stored under its cleaned name,
// as any upload is, and its receipt is found by the name the browser has.
func TestAVenusReceiptIsFoundByTheNameTheBrowserHas(t *testing.T) {
	ctx := t.Context()
	service, _, _ := videoService(t, motionProbe())
	private, _ := libraries(t, service, alice)
	original := movieBytes()
	const project = "project:spaces"
	file := photos.FileKey{Name: "  trip.mov ", Size: int64(len(original)), ModifiedMS: modified}
	upload := sendUpload(t, service, alice, photos.UploadRequest{
		LibraryID: private.ID, Name: file.Name, ModifiedMS: file.ModifiedMS, VenusProjectID: project,
	}, original, 1<<20)
	if upload.State != photos.UploadDone || upload.Asset == nil || upload.Asset.Name != "trip.mov" {
		t.Fatalf("uploaded: %+v", upload)
	}
	grant, err := service.RegisterGrant(ctx, granting(alice), project, []string{upload.AssetID})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{file.Name, "trip.mov"} {
		key := file
		key.Name = name
		receipt, err := service.LookupGrantedTransfer(ctx, granting(alice), grant.ID, upload.AssetID, key)
		if err != nil || receipt == nil || receipt.Bytes == nil || *receipt.Bytes != int64(len(original)) {
			t.Fatalf("receipt for %q: %+v, %v", name, receipt, err)
		}
	}
}
