package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

func venusThumbnailJPEG(t *testing.T, width int) []byte {
	t.Helper()
	var body bytes.Buffer
	if err := jpeg.Encode(&body, image.NewRGBA(image.Rect(0, 0, width, 12)), nil); err != nil {
		t.Fatal(err)
	}
	return body.Bytes()
}

func TestVenusThumbnailSkipsTheCacheWhenRoomCannotBeRead(t *testing.T) {
	e := newUploadEnv(t)
	const owner = "user:alice"
	project := e.create(owner, "draft", localFile("clip.mov", 2))
	path := protocol.PathPrefix + "/projects/" + project.ID + "/files/" + project.Files[0].ID + "/thumbnail"
	jpegBody := venusThumbnailJPEG(t, 12)
	handler := protocol.New(e.store, nil)
	call := func(method, user string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, bytes.NewReader(jpegBody))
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

func TestVenusThumbnailChecksRoomBeforeOpeningWriteTransaction(t *testing.T) {
	e := newUploadEnv(t)
	const owner = "user:alice"
	project := e.create(owner, "draft", localFile("clip.mov", 2))
	body := venusThumbnailJPEG(t, 12)
	var reportErr error
	e.store.SetRoomCheck(func(_ string, _ int64) (bool, error) {
		// Reporting needs its own write transaction on the same connection.
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		reportErr = e.store.ReportVenus(ctx, owner, project.ID)
		return true, nil
	})
	if err := e.store.SaveVenusThumbnail(t.Context(), owner, project.ID, project.Files[0].ID, body); err != nil {
		t.Fatal(err)
	}
	if reportErr != nil {
		t.Fatalf("report while checking thumbnail room: %v", reportErr)
	}
}

func TestVenusFailedProjectWithTimelineUsesFirstShotForCover(t *testing.T) {
	e := newUploadEnv(t)
	e.store.SetRoom(true)
	const owner = "user:alice"
	project := e.create(owner, "draft", localFile("clip.mov", 2))
	body := venusThumbnailJPEG(t, 12)
	if err := e.store.SaveVenusThumbnail(t.Context(), owner, project.ID, project.Files[0].ID, body); err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "UPDATE venus_projects SET state = 'failed' WHERE id = ?", project.ID)
	e.store.Exec(t, "INSERT INTO venus_timelines(project_id, revision, timeline_json, created_at, updated_at) VALUES(?, 1, ?, '', '')",
		project.ID, `{"duration":4,"shots":[{"assetId":"asset:first-shot","from":0}]}`)
	list, err := e.store.VenusProjects(t.Context(), owner)
	if err != nil || len(list) == 0 {
		t.Fatalf("projects = %v, %v", list, err)
	}
	got := list[0]
	if got.Film != nil || got.CoverFileID != "" || got.CoverAssetID != "asset:first-shot" || got.CoverAt == nil || *got.CoverAt != 0 {
		t.Fatalf("failed project cover = %+v, want timeline's first shot at zero", got)
	}
	if kept, err := e.store.VenusThumbnail(t.Context(), owner, project.ID, project.Files[0].ID); err != nil || !bytes.Equal(kept, body) {
		t.Fatalf("saved thumbnail was lost: %v", err)
	}
}

func TestVenusDraftCoverUsesFirstReadyImport(t *testing.T) {
	e := newUploadEnv(t)
	e.store.SetRoom(true)
	ctx := t.Context()
	const owner = "user:alice"
	late, early := localFile("late.mov", 2), localFile("early.mov", 2)
	late.TakenAt, early.TakenAt = "2026-12-01T09:00:00Z", "2026-12-01T11:00:00+03:00"
	project := e.create(owner, "draft", late, early)
	lateID, earlyID := project.Files[0].ID, project.Files[1].ID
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
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, earlyID, venusThumbnailJPEG(t, 481)); !errors.Is(err, domain.ErrInvalid) {
		t.Fatalf("oversized dimensions: %v", err)
	}
	laterJPEG := venusThumbnailJPEG(t, 16)
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, lateID, laterJPEG); err != nil {
		t.Fatal(err)
	}
	e.store.SetRoom(false)
	if err := e.store.SaveVenusThumbnail(ctx, "user:bob", project.ID, earlyID, venusThumbnailJPEG(t, 20)); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("another member's thumbnail with no spare space: %v", err)
	}
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, earlyID, venusThumbnailJPEG(t, 20)); !errors.Is(err, app.ErrVenusThumbnailSpace) {
		t.Fatalf("new thumbnail with no spare space: %v", err)
	}
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, lateID, laterJPEG); err != nil {
		t.Fatalf("retry of an existing thumbnail with no spare space: %v", err)
	}
	e.store.SetRoom(true)
	// Import order wins even though the second video was shot earlier.
	assertCover(lateID)
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, earlyID, venusThumbnailJPEG(t, 20)); err != nil {
		t.Fatal(err)
	}
	assertCover(lateID)
	selected := false
	if _, err := e.store.SelectVenusFiles(ctx, owner, project.ID, []app.VenusSelection{{FileID: lateID, Selected: &selected}}); err != nil {
		t.Fatal(err)
	}
	assertCover(lateID)
	if err := e.store.SaveVenusThumbnail(ctx, owner, project.ID, lateID, venusThumbnailJPEG(t, 22)); err != nil {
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
	assertCover(earlyID)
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
