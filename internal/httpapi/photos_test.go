package httpapi_test

import (
	"bytes"
	"context"
	"image"
	"image/png"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
)

const photoLibraries = photosapi.PathPrefix + "/libraries"

// newPhotoProduct is the product with 相册.
func newPhotoProduct(t *testing.T) (*contentProduct, *photos.Service) {
	t.Helper()
	var service *photos.Service
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		service, to.Photos = p.openPhotos(t, nil)
	})
	return p, service
}

// photoLibrariesOf lists the libraries a member sees: the shared one and
// their own.
func photoLibrariesOf(t *testing.T, client contentClient) (shared, own photos.Library) {
	t.Helper()
	var list struct {
		Items []photos.Library `json:"items"`
	}
	decode(t, client.do(http.MethodGet, photoLibraries, "", nil, http.StatusOK).Body, &list)
	if len(list.Items) != 2 {
		t.Fatalf("libraries = %+v", list.Items)
	}
	for _, library := range list.Items {
		if library.Kind == photos.LibraryKindShared {
			shared = library
		} else {
			own = library
		}
	}
	return shared, own
}

func importContentPhoto(t *testing.T, service *photos.Service, user accounts.User, libraryID, name string, content []byte) photos.Asset {
	t.Helper()
	asset, err := service.Import(t.Context(), photos.Principal{UserID: user.ID, Username: user.Username}, photos.ImportRequest{
		LibraryID: libraryID, Name: name, Content: bytes.NewReader(content),
	})
	if err != nil {
		t.Fatal(err)
	}
	return asset
}

func TestAnAdministratorViewsAMembersPhotosReadOnly(t *testing.T) {
	p, service := newPhotoProduct(t)
	_, library := photoLibrariesOf(t, p.alice)
	if library.OwnerUserID != p.aliceUser.ID {
		t.Fatalf("alice's library = %+v", library)
	}
	asset := importContentPhoto(t, service, p.aliceUser, library.ID, "wedding.png", tinyPNG(t))
	timeline := photoLibraries + "/" + library.ID + "/timeline"
	assetPath := photosapi.PathPrefix + "/assets/" + asset.ID
	viewing := "/api/v1/users/" + p.aliceUser.ID + "/viewing"
	p.owner.refused(http.MethodGet, timeline, "", http.StatusNotFound, "not_found")
	p.owner.refused(http.MethodPost, viewing, `{"password":"`+contentPassword+`","reason":"x","scope":"everything"}`, http.StatusBadRequest, "invalid_request")

	var grant accounts.ViewingGrant
	decode(t, p.owner.do(http.MethodPost, viewing, `{"password":"`+contentPassword+`","reason":"find the wedding photos","scope":"library"}`, nil, http.StatusCreated).Body, &grant)
	if grant.Scope != accounts.ViewingScopeLibrary {
		t.Fatalf("grant = %+v", grant)
	}
	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	decode(t, p.owner.do(http.MethodGet, photoLibraries, "", nil, http.StatusOK).Body, &libraries)
	viewed := false
	for _, seen := range libraries.Items {
		viewed = viewed || seen.ID == library.ID && seen.OwnerName == "alice" && seen.Viewing != nil && seen.Viewing.GrantID == grant.ID
	}
	if !viewed {
		t.Fatalf("libraries while viewing = %+v", libraries.Items)
	}
	var page struct {
		Items []photos.Asset `json:"items"`
	}
	decode(t, p.owner.do(http.MethodGet, timeline, "", nil, http.StatusOK).Body, &page)
	if len(page.Items) != 1 || page.Items[0].ID != asset.ID {
		t.Fatalf("viewed timeline = %+v", page.Items)
	}
	p.owner.do(http.MethodGet, photoLibraries+"/"+library.ID+"/trash", "", nil, http.StatusOK)
	p.owner.refused(http.MethodPost, photoLibraries+"/"+library.ID+"/albums", `{"name":"mine"}`, http.StatusForbidden, "forbidden")
	p.owner.refused(http.MethodPatch, assetPath, `{"name":"mine.png"}`, http.StatusForbidden, "forbidden")
	p.owner.refused(http.MethodDelete, assetPath, "", http.StatusForbidden, "forbidden")
	var kept photos.Asset
	decode(t, p.alice.do(http.MethodGet, assetPath, "", nil, http.StatusOK).Body, &kept)
	if kept.Name != "wedding.png" || kept.Trash != nil {
		t.Fatalf("alice's photo after the refusals = %+v", kept)
	}
	var notifications struct {
		Items []accounts.Notification `json:"items"`
	}
	decode(t, p.alice.do(http.MethodGet, "/api/v1/notifications", "", nil, http.StatusOK).Body, &notifications)
	if len(notifications.Items) != 1 || notifications.Items[0].Kind != accounts.NotificationAdminLibraryViewing {
		t.Fatalf("alice's notifications = %+v", notifications.Items)
	}

	p.owner.do(http.MethodDelete, "/api/v1/viewing/"+grant.ID, "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodGet, timeline, "", http.StatusNotFound, "not_found")
}

// The contract declares each of these refusals for its operation.
func TestPhotoRefusalsKeepToTheContract(t *testing.T) {
	p, service := newPhotoProduct(t)
	_, own := photoLibrariesOf(t, p.owner)
	library := photoLibraries + "/" + own.ID
	var directory photos.Directory
	decode(t, p.owner.do(http.MethodPost, library+"/directories", `{"name":"Trips"}`, nil, http.StatusCreated).Body, &directory)
	asset := importContentPhoto(t, service, p.ownerUser, own.ID, "sample.png", tinyPNG(t))

	const missingAsset, missingDirectory = photosapi.PathPrefix + "/assets/missing", photosapi.PathPrefix + "/directories/missing"
	for _, missing := range []struct{ method, path, body string }{
		{http.MethodDelete, missingAsset, ""},
		{http.MethodPatch, missingAsset, `{"name":"Renamed"}`},
		{http.MethodPost, missingAsset + "/copies", `{"libraryId":"` + own.ID + `"}`},
		{http.MethodPost, missingAsset + "/restore", ""},
		{http.MethodDelete, photosapi.PathPrefix + "/trash/missing", ""},
		{http.MethodDelete, missingDirectory, ""},
		{http.MethodPatch, missingDirectory, `{"name":"Renamed"}`},
		{http.MethodPost, photoLibraries + "/missing/directories", `{"name":"Renamed"}`},
	} {
		p.owner.refused(missing.method, missing.path, missing.body, http.StatusNotFound, "not_found")
	}
	p.owner.refused(http.MethodPatch, photosapi.PathPrefix+"/assets/"+asset.ID, `{"name":"not/a/name"}`, http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodPatch, photosapi.PathPrefix+"/directories/"+directory.ID, `{"name":"not/a/name"}`, http.StatusUnprocessableEntity, "validation_failed")

	var empty bytes.Buffer
	form := multipart.NewWriter(&empty)
	_ = form.Close()
	if answer := p.owner.send(http.MethodPost, library+"/uploads", empty.String(), map[string]string{"Content-Type": form.FormDataContentType()}); answer.Code != http.StatusBadRequest || answerCode(answer) != "file_required" {
		t.Errorf("upload without a file = %d %s", answer.Code, answer.Body)
	}
	p.owner.do(http.MethodDelete, library+"/trash?trashedUntil=2026-10-08T09:00:00.5Z", "", nil, http.StatusOK)
}

// A photo sent resumably through the Product Service, as the photo window
// does: every tus step and the questions after it keep to the contract.
func TestAPhotoIsUploadedResumably(t *testing.T) {
	p, _ := newPhotoProduct(t)
	_, own := photoLibrariesOf(t, p.owner)
	content := string(tinyPNG(t))
	create := func(name string) string {
		path, _ := tusCreated(t, tusCreate(p.owner, photosapi.UploadsPath, len(content), map[string]string{
			"filename": name, "libraryId": own.ID, "lastModified": "1764565200123",
		}))
		return path
	}
	path, half := create("trip.png"), len(content)/2
	if first := tusPart(p.owner, path, 0, content[:half]); first.Code != http.StatusNoContent {
		t.Fatalf("first part = %d %s", first.Code, first.Body)
	}
	if head := tus(p.owner, http.MethodHead, path, "", nil); head.Code != http.StatusOK || head.Header().Get("Upload-Offset") != strconv.Itoa(half) {
		t.Fatalf("HEAD to resume = %d %v, want offset %d", head.Code, head.Header(), half)
	}
	if last := tusPart(p.owner, path, half, content[half:]); last.Code != http.StatusNoContent {
		t.Fatalf("last part = %d %s", last.Code, last.Body)
	}
	var status photos.UploadStatus
	waitForContent(t, "the import of the upload", func() bool {
		decode(t, p.owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &status)
		return status.State == photos.UploadDone
	})
	var matches struct {
		Items []struct {
			AssetID string `json:"assetId"`
		} `json:"items"`
	}
	sent := `{"files":[{"name":"trip.png","size":` + strconv.Itoa(len(content)) + `,"lastModified":1764565200123}]}`
	decode(t, p.owner.do(http.MethodPost, photoLibraries+"/"+own.ID+"/asset-matches", sent, nil, http.StatusOK).Body, &matches)
	if status.AssetID == "" || len(matches.Items) != 1 || matches.Items[0].AssetID != status.AssetID {
		t.Fatalf("asset-matches = %+v, want %q", matches, status.AssetID)
	}

	// Another upload is canceled before it is sent.
	if canceled := tus(p.owner, http.MethodDelete, create("later.png"), "", nil); canceled.Code != http.StatusNoContent {
		t.Fatalf("cancel = %d %s", canceled.Code, canceled.Body)
	}
}

func tinyPNG(t *testing.T) []byte {
	t.Helper()
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewGray(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

// localPhotos is the photo API of service as development runs it in the
// Product Service: behind the photo service's own authentication.
func localPhotos(t *testing.T, service *photos.Service, sessions photoservice.SessionResolver) http.Handler {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return photoservice.Local(service, sessions, photoservice.NewGate(time.Hour, logger), logger)
}

// serviceSessions resolves sessions through the account service and its
// clock, for fixtures whose time is not the wall clock's.
type serviceSessions struct{ *accounts.Service }

func (s serviceSessions) ResolveSessionUser(ctx context.Context, token string) (accounts.SessionUser, error) {
	session, err := s.ResolveSession(ctx, token)
	if err != nil {
		return accounts.SessionUser{}, err
	}
	viewings, err := s.LibraryViewings(ctx, session.User)
	if err != nil {
		return accounts.SessionUser{}, err
	}
	user := session.User
	return accounts.SessionUser{UserID: user.ID, Username: user.Username, Role: user.Role, MustChangePassword: user.MustChangePassword, Viewing: viewings}, nil
}
