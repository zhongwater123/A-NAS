package httpapi_test

import (
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// On a baby's 百天 the family is shown the channel's photos of the first
// hundred days that the photo service picked, through the product API and
// its contract, once the shared library tries the babies' memories; an
// account outside the family is refused.
func TestABabysMemoryThroughTheProductAPI(t *testing.T) {
	dir := t.TempDir()
	controlDB := filepath.Join(dir, "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	users := accounts.NewService(store, apiCredentials{}, accounts.Options{})
	photoService, err := photos.Open(filepath.Join(dir, "photos"), photos.Options{DisableCapacityReserve: true, Location: time.Local})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	photoAPI := localPhotos(t, photoService, sessionDirectory(t, controlDB))
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: users,
		Photos: photoAPI, Family: familyAPI(t, dir, users, photoAPI), Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	f := &activityFixture{t: t, handler: handler, client: &contractClient{t: t, handler: handler}}
	owner := f.signIn("/api/v1/setup/admin", "owner", "correct horse battery staple", "", http.StatusCreated)
	owner.do(http.MethodPost, "/api/v1/users", `{"username":"bob","password":"bob password for testing"}`, nil, http.StatusCreated)
	bob := f.signIn("/api/v1/session", "bob", "bob password for testing", "172.18.45.21", http.StatusOK)
	owner.do(http.MethodPost, "/api/v1/family/join", `{"role":"妈妈"}`, nil, http.StatusOK)

	// Born 99 days ago: today is the 百天.
	now := time.Now()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.Local)
	birth := today.AddDate(0, 0, -99)
	var baby family.Baby
	decode(t, owner.do(http.MethodPost, "/api/v1/family/babies",
		`{"name":"小米粒","sex":"female","birthDate":"`+birth.Format(time.DateOnly)+`"}`, nil, http.StatusCreated).Body, &baby)

	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	decode(t, owner.do(http.MethodGet, "/api/v1/photos/libraries", "", nil, http.StatusOK).Body, &libraries)
	var shared string
	for _, library := range libraries.Items {
		if library.Kind == photos.LibraryKindShared {
			shared = library.ID
		}
	}
	var uploaded []string
	for i, days := range []int{3, 20, 41, 77} {
		taken := birth.AddDate(0, 0, days).Add(10 * time.Hour)
		body, contentType := multipartFile(t, "IMG_"+taken.Format("20060102_150405")+".jpg", shadedJPEG(t, uint8(50*i)))
		var asset photos.Asset
		decode(t, owner.do(http.MethodPost, "/api/v1/photos/libraries/"+shared+"/uploads", body,
			map[string]string{"Content-Type": contentType}, http.StatusCreated).Body, &asset)
		uploaded = append(uploaded, asset.ID)
	}
	photosJSON := `"` + uploaded[0] + `","` + uploaded[1] + `","` + uploaded[2] + `","` + uploaded[3] + `"`
	owner.do(http.MethodPost, "/api/v1/family/babies/"+baby.ID+"/records",
		`{"requestKey":"r1","kind":"photos","photos":[`+photosJSON+`]}`, nil, http.StatusCreated)

	var listed struct {
		Items []family.BabyMemory `json:"items"`
	}
	// Until the babies' memories pass their owner review there are none,
	// unless an administrator tries them in the shared library.
	decode(t, owner.do(http.MethodGet, "/api/v1/family/memories", "", nil, http.StatusOK).Body, &listed)
	if len(listed.Items) != 0 {
		t.Fatalf("memories before the trial = %+v", listed.Items)
	}
	var library photos.Library
	decode(t, owner.do(http.MethodPatch, "/api/v1/photos/libraries/"+shared, `{"memoryTrial":true}`, nil, http.StatusOK).Body, &library)
	if !library.MemoryTrial {
		t.Fatalf("the shared library after the trial came on = %+v", library)
	}
	decode(t, owner.do(http.MethodGet, "/api/v1/family/memories", "", nil, http.StatusOK).Body, &listed)
	if len(listed.Items) != 1 {
		t.Fatalf("memories = %+v", listed.Items)
	}
	memory := listed.Items[0]
	if memory.Key != "baby:"+baby.ID+":day-100" || memory.Title != "小米粒百天" ||
		!slices.Equal(memory.Photos, uploaded) || !slices.Contains(uploaded, memory.CoverID) {
		t.Fatalf("memory = %+v; want the four photos %v", memory, uploaded)
	}
	bob.do(http.MethodGet, "/api/v1/family/memories", "", nil, http.StatusForbidden)

	// Trial off: the kept memory is not shown.
	owner.do(http.MethodPatch, "/api/v1/photos/libraries/"+shared, `{"memoryTrial":false}`, nil, http.StatusOK)
	decode(t, owner.do(http.MethodGet, "/api/v1/family/memories", "", nil, http.StatusOK).Body, &listed)
	if len(listed.Items) != 0 {
		t.Fatalf("memories after the trial went off = %+v", listed.Items)
	}
}
