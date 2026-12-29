package photos_test

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

const liveID = "01234567-89AB-CDEF-0123-456789ABCDEF"

func importStill(t *testing.T, s *photos.Service, p photos.Principal, libraryID, name string, content []byte) photos.Asset {
	t.Helper()
	return importPhoto(t, s, p, libraryID, "", name, content)
}

func attach(s *photos.Service, p photos.Principal, libraryID, name string) ([]photos.Asset, error) {
	return s.AttachLiveVideo(context.Background(), p, photos.LiveVideoRequest{LibraryID: libraryID, Name: name, Content: bytes.NewReader(movieBytes())})
}

func TestALiveStillWithoutItsVideoIsCompletedByTheVideoLater(t *testing.T) {
	ctx := t.Context()
	s, _, _ := videoService(t, liveProbe(liveID))
	private, shared := libraries(t, s, alice)
	still := importStill(t, s, alice, private.ID, "IMG_7.jpg", appleJPEG(t, liveID))
	if !still.LiveVideoMissing || still.Motion != nil {
		t.Fatalf("Live Photo still imported alone = %+v; want its video missing", still)
	}
	if plain := importStill(t, s, alice, private.ID, "plain.jpg", jpegBytes(t)); plain.LiveVideoMissing {
		t.Fatalf("an ordinary photo says a Live Photo video is missing")
	}
	// A copy in the same library is the same Live Photo and waits too.
	duplicate := importStill(t, s, alice, private.ID, "IMG_7 copy.jpg", appleJPEG(t, liveID))

	completed, err := attach(s, alice, private.ID, "IMG_0007.MOV")
	if err != nil || !sameIDs(completed, still.ID, duplicate.ID) {
		t.Fatalf("completed %+v, %v; want the still and its duplicate, matched by identifier not name", completed, err)
	}
	for _, asset := range completed {
		if asset.Motion == nil || *asset.Motion != (photos.Motion{Kind: "live-photo", Duration: 3}) || asset.LiveVideoMissing {
			t.Fatalf("completed asset = %+v", asset)
		}
	}
	video, err := s.OpenMotion(ctx, alice, still.ID)
	if err != nil {
		t.Fatal(err)
	}
	_ = video.Reader.Close()
	if video.Name != "IMG_7.MOV" {
		t.Fatalf("video named %q; want the still's name", video.Name)
	}
	if _, err := attach(s, alice, private.ID, "IMG_0007.MOV"); !errors.Is(err, photos.ErrNoLiveStill) {
		t.Fatalf("attaching again error = %v, want no waiting still", err)
	}

	// Uploaded where no still waits for it, the same MOV is a video like any other.
	result, err := s.Upload(ctx, alice, photos.ImportRequest{LibraryID: shared.ID, Name: "IMG_7.MOV", Content: bytes.NewReader(movieBytes())})
	if err != nil || result.Asset == nil || result.Asset.Video == nil || result.Asset.Width != 320 || result.Asset.Height != 240 || len(result.Completed) != 0 {
		t.Fatalf("Upload(MOV nobody waits for) = %+v, %v", result, err)
	}
}

func TestALiveVideoCompletesOnlyItsOwnPhotosThatTheCallerMayChange(t *testing.T) {
	s, worker, root := videoService(t, liveProbe(liveID))
	alicePrivate, shared := libraries(t, s, alice)
	bobPrivate, _ := libraries(t, s, bob)
	importStill(t, s, alice, alicePrivate.ID, "IMG_1.jpg", appleJPEG(t, "abc"))
	importStill(t, s, alice, alicePrivate.ID, "IMG_2.jpg", jpegBytes(t))
	bobs := map[string]string{
		bobPrivate.ID: importStill(t, s, bob, bobPrivate.ID, "IMG_3.jpg", appleJPEG(t, liveID)).ID,
		shared.ID:     importStill(t, s, bob, shared.ID, "IMG_3.jpg", appleJPEG(t, liveID)).ID,
	}
	viewer := admin
	viewer.Viewing = []photos.ViewingGrant{{GrantID: "grant:1", OwnerUserID: bob.UserID, ExpiresAt: time.Now().Add(time.Hour)}}
	stored := objectFiles(t, root)
	for _, tc := range []struct {
		name       string
		who        photos.Principal
		library    string
		video      string
		identifier string
		want       error
	}{
		{"another photo of that name", alice, alicePrivate.ID, "IMG_1.MOV", liveID, photos.ErrNoLiveStill},
		{"a photo of that name without an identifier", alice, alicePrivate.ID, "IMG_2.MOV", liveID, photos.ErrNoLiveStill},
		{"a video without an identifier", alice, alicePrivate.ID, "IMG_1.MOV", "", photos.ErrInvalidMotion},
		{"no MOV", alice, alicePrivate.ID, "IMG_1.mp4", "abc", photos.ErrInvalidMotion},
		{"a library she does not see", alice, bobPrivate.ID, "IMG_3.MOV", liveID, photos.ErrNotFound},
		{"a library he only views", viewer, bobPrivate.ID, "IMG_3.MOV", liveID, photos.ErrForbidden},
		{"a shared photo of someone else", alice, shared.ID, "IMG_3.MOV", liveID, photos.ErrNoLiveStill},
	} {
		worker.probe = liveProbe(tc.identifier)
		if completed, err := attach(s, tc.who, tc.library, tc.video); !errors.Is(err, tc.want) || len(completed) != 0 || !slices.Equal(objectFiles(t, root), stored) {
			t.Errorf("%s: completed %+v, %v; want %v and nothing stored", tc.name, completed, err, tc.want)
		}
	}
	worker.probe = liveProbe(liveID)
	for library, still := range bobs {
		if completed, err := attach(s, bob, library, "IMG_3.MOV"); err != nil || !sameIDs(completed, still) {
			t.Errorf("bob completing his own photo in %s = %+v, %v", library, completed, err)
		}
	}
}

func TestStillsImportedBeforeIdentifiersWereKeptAreReadByName(t *testing.T) {
	s, _, root := videoService(t, liveProbe(liveID))
	private, _ := libraries(t, s, alice)
	older := importStill(t, s, alice, private.ID, "IMG_5.HEIC", appleJPEG(t, liveID))
	renamed := importStill(t, s, alice, private.ID, "beach.jpg", appleJPEG(t, liveID))
	// What a catalog upgraded from version 8 holds: identifiers unread.
	if _, err := catalogDB(t, root).Exec("UPDATE objects SET live_id = NULL"); err != nil {
		t.Fatal(err)
	}
	// Both photos share the original, so reading one names both.
	if completed, err := attach(s, alice, private.ID, "img_5.mov"); err != nil || !sameIDs(completed, older.ID, renamed.ID) {
		t.Fatalf("completed %+v, %v; want both photos of that original", completed, err)
	}
}

// sameIDs reports whether assets are exactly the photos with these IDs, in
// any order.
func sameIDs(assets []photos.Asset, ids ...string) bool {
	var got []string
	for _, asset := range assets {
		got = append(got, asset.ID)
	}
	slices.Sort(got)
	return slices.Equal(got, slices.Sorted(slices.Values(ids)))
}
