package app_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

func TestVenusThumbnailSkipsTheCacheWhenRoomCannotBeRead(t *testing.T) {
	e := newUploadEnv(t)
	const owner = "user:alice"
	project := e.create(owner, "draft", localFile("clip.mov", 2))
	path := protocol.PathPrefix + "/projects/" + project.ID + "/files/" + project.Files[0].ID + "/thumbnail"
	var jpegBody bytes.Buffer
	if err := jpeg.Encode(&jpegBody, image.NewRGBA(image.Rect(0, 0, 12, 12)), nil); err != nil {
		t.Fatal(err)
	}
	handler := protocol.New(e.store, nil)
	call := func(method, user string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, bytes.NewReader(jpegBody.Bytes()))
		request.Header.Set("Content-Type", "image/jpeg")
		request = request.WithContext(accounts.WithUser(request.Context(), accounts.User{ID: user, Username: "alice"}))
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request)
		return result
	}
	e.store.SetRoomError(errors.New("statfs failed"))
	for _, room := range []string{"unreadable", "full"} {
		if room == "full" {
			e.store.SetRoom(false)
		}
		result := call(http.MethodPut, owner)
		var product struct {
			Error struct{ Code string }
		}
		if result.Code != http.StatusRequestEntityTooLarge || json.Unmarshal(result.Body.Bytes(), &product) != nil || product.Error.Code != "storage_full" {
			t.Fatalf("%s room: PUT = %d %s", room, result.Code, result.Body)
		}
	}
	if got := call(http.MethodPut, "user:bob"); got.Code != http.StatusNotFound {
		t.Fatalf("another owner's PUT = %d", got.Code)
	}
	if got := call(http.MethodGet, owner); got.Code != http.StatusNotFound {
		t.Fatalf("GET after skipped cache = %d", got.Code)
	}
	e.store.SetRoom(true)
	if got := call(http.MethodPut, owner); got.Code != http.StatusNoContent {
		t.Fatalf("PUT with room = %d %s", got.Code, got.Body)
	}
	e.store.SetRoomError(errors.New("statfs failed"))
	if got := call(http.MethodPut, owner); got.Code != http.StatusNoContent {
		t.Fatalf("retry for existing thumbnail = %d %s", got.Code, got.Body)
	}
}

func TestVenusDraftCoverUsesEarliestSelectedFile(t *testing.T) {
	e := newUploadEnv(t)
	e.store.SetRoom(true)
	ctx := t.Context()
	const owner = "user:alice"
	late, early := localFile("late.mov", 2), localFile("early.mov", 2)
	late.TakenAt, early.TakenAt = "2026-12-01T09:00:00Z", "2026-12-01T11:00:00+03:00"
	project := e.create(owner, "draft", late, early)
	lateID, earlyID := project.Files[0].ID, project.Files[1].ID
	thumbnail := func(width int) []byte {
		var out bytes.Buffer
		if err := jpeg.Encode(&out, image.NewRGBA(image.Rect(0, 0, width, 12)), nil); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}
	assertCover := func(fileID string) {
		t.Helper()
		list, err := e.store.VenusProjects(ctx, owner)
		if err != nil || len(list) == 0 {
			t.Fatalf("projects = %v, %v", list, err)
		}
		if got := list[0]; got.CoverFileID != fileID || got.CoverAssetID != "" || got.Progress.Uploaded != 0 {
			t.Fatalf("thumbnail = %q, asset = %q, uploaded = %d; want thumbnail %q only", got.CoverFileID, got.CoverAssetID, got.Progress.Uploaded, fileID)
		}
	}
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, earlyID, thumbnail(481)); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("oversized dimensions: %v", err)
	}
	laterJPEG := thumbnail(16)
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, lateID, laterJPEG); err != nil {
		t.Fatal(err)
	}
	e.store.SetRoom(false)
	if err := e.store.SaveVenusThumbnail(ctx, "user:bob", project.ID, earlyID, thumbnail(20)); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another member's thumbnail with no spare space: %v", err)
	}
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, earlyID, thumbnail(20)); !errors.Is(err, app.ErrVenusThumbnailSpace) {
		t.Fatalf("new thumbnail with no spare space: %v", err)
	}
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, lateID, laterJPEG); err != nil {
		t.Fatalf("retry of an existing thumbnail with no spare space: %v", err)
	}
	e.store.SetRoom(true)
	// A thumbnail for a later file is not used in place of the first.
	assertCover("")
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, earlyID, thumbnail(20)); err != nil {
		t.Fatal(err)
	}
	assertCover(earlyID)
	selected := false
	if _, err := e.store.SelectVenusFiles(ctx, owner, project.ID, []app.VenusSelection{{FileID: earlyID, Selected: &selected}}); err != nil {
		t.Fatal(err)
	}
	assertCover(lateID)
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, lateID, thumbnail(22)); err != nil {
		t.Fatal(err)
	}
	got, err := e.store.VenusThumbnail(ctx, owner, project.ID, lateID)
	if err != nil || !bytes.Equal(got, laterJPEG) {
		t.Fatalf("original thumbnail on retry: %d bytes, %v", len(got), err)
	}
	if _, _, err := e.store.RemoveVenusFile(ctx, owner, project.ID, lateID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusThumbnail(ctx, owner, project.ID, lateID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("removed file's thumbnail: %v", err)
	}
	assertCover("")
	selected = true
	if _, err := e.store.SelectVenusFiles(ctx, owner, project.ID, []app.VenusSelection{{FileID: earlyID, Selected: &selected}}); err != nil {
		t.Fatal(err)
	}
	assertCover(earlyID)
	if err := e.store.DeleteVenusProject(ctx, owner, project.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.VenusThumbnail(ctx, owner, project.ID, earlyID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("deleted project's thumbnail: %v", err)
	}
}
