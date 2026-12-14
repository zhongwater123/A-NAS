package httpapi_test

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// TestMemoriesThroughTheProductAPI lists a memory, opens it, records what
// the member did, undoes the decision and saves it as an album, each answer
// checked against the contract.
func TestMemoriesThroughTheProductAPI(t *testing.T) {
	controlDB := filepath.Join(t.TempDir(), "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	morning := time.Date(2026, 10, 8, 5, 0, 0, 0, time.UTC)
	photoService, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{
		DisableCapacityReserve: true, Location: time.UTC, Now: func() time.Time { return morning },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: accounts.NewService(store, apiCredentials{}, accounts.Options{}),
		Photos:   localPhotos(t, photoService, sessionDirectory(t, controlDB)),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	owner := &apiClient{t: t, handler: handler}
	var session struct {
		User struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	owner.call(http.MethodPost, "/api/v1/setup/admin", map[string]string{"username": "owner", "password": "correct horse battery staple"},
		http.StatusCreated, &session)
	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	owner.call(http.MethodGet, "/api/v1/photos/libraries", nil, http.StatusOK, &libraries)
	var shared photos.Library
	for _, lib := range libraries.Items {
		if lib.Kind == photos.LibraryKindShared {
			shared = lib
		}
	}
	principal := photos.Principal{UserID: session.User.ID, Username: "owner"}
	for i, name := range []string{"IMG_20241008_100000.jpg", "IMG_20241008_100500.jpg", "IMG_20241008_101000.jpg", "IMG_20241008_101500.jpg"} {
		if _, err := photoService.Import(context.Background(), principal, photos.ImportRequest{
			LibraryID: shared.ID, Name: name, Content: bytes.NewReader(shadedJPEG(t, uint8(40*i))),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if ran, err := photoService.RunMemories(context.Background(), nil); err != nil || ran == 0 {
		t.Fatalf("daily pass: %d, %v", ran, err)
	}

	var listed struct {
		Items []photos.Memory `json:"items"`
	}
	owner.call(http.MethodGet, "/api/v1/photos/memories", nil, http.StatusOK, &listed)
	if len(listed.Items) != 1 {
		t.Fatalf("memories = %+v", listed.Items)
	}
	memory := listed.Items[0]
	path := "/api/v1/photos/libraries/" + memory.LibraryID + "/memories/" + url.PathEscape(memory.Key)
	var detail photos.MemoryDetail
	owner.call(http.MethodGet, path, nil, http.StatusOK, &detail)
	if len(detail.Assets) != memory.Photos {
		t.Fatalf("detail = %d assets, list says %d", len(detail.Assets), memory.Photos)
	}
	owner.call(http.MethodPost, path+"/actions", map[string]string{"kind": "open"}, http.StatusOK, nil)
	owner.call(http.MethodPost, path+"/actions", map[string]string{"kind": "like"}, http.StatusUnprocessableEntity, nil)
	var hidden struct {
		Preference photos.MemoryPreference `json:"preference"`
	}
	owner.call(http.MethodPost, path+"/actions", map[string]string{"kind": "hide"}, http.StatusOK, &hidden)
	owner.call(http.MethodGet, path, nil, http.StatusNotFound, nil)
	owner.call(http.MethodDelete, "/api/v1/photos/memory-preferences/"+url.PathEscape(hidden.Preference.ID), nil, http.StatusNoContent, nil)
	var album photos.Album
	owner.call(http.MethodPost, path+"/album", map[string]string{}, http.StatusCreated, &album)
	if album.Photos != memory.Photos || album.Name != memory.Title {
		t.Fatalf("album = %+v; want %d photos named %q", album, memory.Photos, memory.Title)
	}
	owner.call(http.MethodGet, "/api/v1/photos/memories?viewing="+url.QueryEscape(shared.ID), nil, http.StatusOK, &listed)
	if len(listed.Items) != 0 {
		t.Fatalf("with viewing the list is %+v", listed.Items)
	}
	// Emptying the trash was checked only by what the contract tool happened
	// to ask; the operations added here change what it asks, so check it here.
	var emptied struct {
		Purged int `json:"purged"`
	}
	owner.call(http.MethodDelete, "/api/v1/photos/libraries/"+shared.ID+"/trash", nil, http.StatusOK, &emptied)
}

func shadedJPEG(t *testing.T, shade uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for x := range 8 {
		for y := range 6 {
			img.Set(x, y, color.RGBA{R: shade, G: 255 - shade, B: 0x40, A: 0xff})
		}
	}
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}
