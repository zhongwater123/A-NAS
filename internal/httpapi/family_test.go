package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/familyapi"
	"github.com/zhongwater123/A-NAS/internal/familyservice"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// decode reads a JSON answer into target.
func decode(t *testing.T, body *bytes.Buffer, target any) {
	t.Helper()
	if err := json.Unmarshal(body.Bytes(), target); err != nil {
		t.Fatalf("decode %s: %v", body.String(), err)
	}
}

// sendUnreadableParts sends, as the client, multipart/form-data bodies that
// cannot be read, and fails unless the answer is that the request is not
// valid: one whose first part has a header line that is none, and one that
// breaks off inside its file. The contract does not allow such a request, so
// it does not go through do, which checks the request too.
func sendUnreadableParts(t *testing.T, c *contractClient, method, path string) {
	t.Helper()
	for name, body := range map[string]string{
		"a header line that is none": "--x\r\nnot a header\r\n\r\nvalue\r\n--x--\r\n",
		"ends inside the file":       "--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.m4a\"\r\nContent-Type: audio/mp4\r\n\r\nval",
	} {
		recorder := httptest.NewRecorder()
		c.handler.ServeHTTP(recorder, c.request(method, path, body, map[string]string{"Content-Type": "multipart/form-data; boundary=x"}))
		if recorder.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s %s (%s) = %d %s, want 422", method, path, name, recorder.Code, recorder.Body)
		}
	}
}

// familyForm is a multipart body with text fields, then one file part.
func familyForm(t *testing.T, fields map[string]string, name, contentType string, content []byte) (string, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, key := range []string{"requestKey", "title", "occurredOn"} {
		if value, ok := fields[key]; ok {
			_ = writer.WriteField(key, value)
		}
	}
	header := textproto.MIMEHeader{}
	header.Set("Content-Disposition", `form-data; name="file"; filename="`+name+`"`)
	header.Set("Content-Type", contentType)
	part, err := writer.CreatePart(header)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write(content)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return body.String(), writer.FormDataContentType()
}

// TestFamilyCenterKeepsToTheContract drives 家庭中心 through the Product
// Service as development runs it: the family store and the photo service in
// process, each confirming the session itself.
func TestFamilyCenterKeepsToTheContract(t *testing.T) {
	dir := t.TempDir()
	controlDB := filepath.Join(dir, "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	users := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	photoService, err := photos.Open(filepath.Join(dir, "photos"), photos.Options{DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	photoAPI := localPhotos(t, photoService, sessionDirectory(t, controlDB))
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: users,
		Photos: photoAPI, Family: familyAPI(t, dir, users, photoAPI), Logger: logger,
	})
	f := &activityFixture{t: t, handler: handler, client: &contractClient{t: t, handler: handler}}

	owner := f.signIn("/api/v1/setup/admin", "owner", "correct horse battery staple", "", http.StatusCreated)
	owner.do(http.MethodPost, "/api/v1/users", `{"username":"alice","password":"alice password for testing"}`, nil, http.StatusCreated)
	owner.do(http.MethodPost, "/api/v1/users", `{"username":"bob","password":"bob password for testing"}`, nil, http.StatusCreated)
	alice := f.signIn("/api/v1/session", "alice", "alice password for testing", "172.18.45.20", http.StatusOK)
	bob := f.signIn("/api/v1/session", "bob", "bob password for testing", "172.18.45.21", http.StatusOK)

	// Joining: the owner founds the family, alice asks and is let in.
	owner.do(http.MethodGet, "/api/v1/family", "", nil, http.StatusOK)
	owner.do(http.MethodGet, "/api/v1/family/catalog", "", nil, http.StatusOK)
	owner.do(http.MethodPost, "/api/v1/family/join", `{"role":"妈妈"}`, nil, http.StatusOK)
	alice.do(http.MethodPost, "/api/v1/family/join", `{"role":"外婆"}`, nil, http.StatusOK)
	alice.do(http.MethodGet, "/api/v1/family/hints", "", nil, http.StatusOK)
	var aliceID, bobID string
	var overview family.Overview
	decode(t, owner.do(http.MethodGet, "/api/v1/family", "", nil, http.StatusOK).Body, &overview)
	if len(overview.Requests) != 1 {
		t.Fatalf("requests = %+v", overview.Requests)
	}
	aliceID = overview.Requests[0].AccountID
	// A guardian approves the role shown; a changed request is looked at again.
	owner.do(http.MethodPost, "/api/v1/family/requests/"+aliceID+"/approve", `{"revision":"stale"}`, nil, http.StatusConflict)
	owner.do(http.MethodPost, "/api/v1/family/requests/"+aliceID+"/approve", `{"revision":"`+overview.Requests[0].Revision+`"}`, nil, http.StatusOK)
	bob.do(http.MethodPost, "/api/v1/family/join", `{"role":"舅舅"}`, nil, http.StatusOK)
	bob.do(http.MethodDelete, "/api/v1/family/join", "", nil, http.StatusNoContent)
	bob.do(http.MethodPost, "/api/v1/family/join", `{"role":"舅舅"}`, nil, http.StatusOK)
	decode(t, owner.do(http.MethodGet, "/api/v1/family", "", nil, http.StatusOK).Body, &overview)
	bobID = overview.Requests[0].AccountID
	owner.do(http.MethodDelete, "/api/v1/family/requests/"+bobID, "", nil, http.StatusNoContent)
	bob.do(http.MethodGet, "/api/v1/family/babies/none/records", "", nil, http.StatusForbidden)
	alice.do(http.MethodPatch, "/api/v1/family/me", `{"role":"姥姥"}`, nil, http.StatusOK)
	owner.do(http.MethodPatch, "/api/v1/family/members/"+aliceID, `{"guardian":true}`, nil, http.StatusOK)
	owner.do(http.MethodPatch, "/api/v1/family/members/"+aliceID, `{"guardian":false}`, nil, http.StatusOK)
	owner.do(http.MethodPost, "/api/v1/family/leave", "", nil, http.StatusConflict)

	// A baby and the profile.
	var baby family.Baby
	decode(t, owner.do(http.MethodPost, "/api/v1/family/babies", `{"name":"小米粒","sex":"female","birthDate":"2026-03-15"}`, nil, http.StatusCreated).Body, &baby)
	alice.do(http.MethodPost, "/api/v1/family/babies", `{"name":"二宝","sex":"male","birthDate":"2026-03-15"}`, nil, http.StatusForbidden)
	babyPath := "/api/v1/family/babies/" + baby.ID
	alice.do(http.MethodGet, babyPath, "", nil, http.StatusOK)
	owner.do(http.MethodPatch, babyPath, `{"name":"小米粒","nickname":"米米","sex":"female","birthDate":"2026-03-15","version":1}`, nil, http.StatusOK)
	owner.do(http.MethodPatch, babyPath, `{"name":"小米粒","sex":"female","birthDate":"2026-03-15","version":1}`, nil, http.StatusConflict)
	body, contentType := multipartFile(t, "avatar.png", tinyPNG(t))
	owner.do(http.MethodPut, babyPath+"/avatar", body, map[string]string{"Content-Type": contentType}, http.StatusOK)
	// A body that cannot be read as parts is a request that is not valid: it
	// was answered as a failure of the server (500) until 2026-12-02.
	sendUnreadableParts(t, owner, http.MethodPut, babyPath+"/avatar")
	alice.do(http.MethodGet, babyPath+"/avatar", "", nil, http.StatusOK)
	owner.do(http.MethodDelete, babyPath+"/avatar", "", nil, http.StatusOK)
	alice.do(http.MethodGet, babyPath+"/avatar", "", nil, http.StatusNotFound)

	// Photos go into the shared library as the uploader, then into a record.
	var libraries struct {
		Items []photos.Library `json:"items"`
	}
	decode(t, alice.do(http.MethodGet, "/api/v1/photos/libraries", "", nil, http.StatusOK).Body, &libraries)
	var shared, own string
	for _, library := range libraries.Items {
		if library.Kind == photos.LibraryKindShared {
			shared = library.ID
		} else {
			own = library.ID
		}
	}
	body, contentType = multipartFile(t, "park.png", tinyPNG(t))
	var asset photos.Asset
	decode(t, alice.do(http.MethodPost, "/api/v1/photos/libraries/"+shared+"/uploads", body, map[string]string{"Content-Type": contentType}, http.StatusCreated).Body, &asset)
	var record family.Record
	decode(t, alice.do(http.MethodPost, babyPath+"/records", `{"requestKey":"r1","kind":"photos","text":"公园","photos":["`+asset.ID+`"]}`, nil, http.StatusCreated).Body, &record)
	if record.AuthorID != aliceID || len(record.Photos) != 1 {
		t.Fatalf("photo record = %+v", record)
	}
	alice.do(http.MethodPost, babyPath+"/records", `{"kind":"photos","photos":["missing"]}`, nil, http.StatusUnprocessableEntity)
	// A picker learns what the album has; a photo record of nothing new is refused.
	var contains struct {
		AssetIDs []string `json:"assetIds"`
	}
	decode(t, owner.do(http.MethodPost, babyPath+"/album/contains", `{"assetIds":["other","`+asset.ID+`"]}`, nil, http.StatusOK).Body, &contains)
	if len(contains.AssetIDs) != 1 || contains.AssetIDs[0] != asset.ID {
		t.Fatalf("album contains = %v, want %s", contains.AssetIDs, asset.ID)
	}
	alice.do(http.MethodPost, babyPath+"/records", `{"kind":"photos","photos":["`+asset.ID+`"]}`, nil, http.StatusConflict)
	// The same photo in alice's own library names its shared copy.
	body, contentType = multipartFile(t, "park.png", tinyPNG(t))
	var kept photos.Asset
	decode(t, alice.do(http.MethodPost, "/api/v1/photos/libraries/"+own+"/uploads", body, map[string]string{"Content-Type": contentType}, http.StatusCreated).Body, &kept)
	decode(t, alice.do(http.MethodGet, "/api/v1/photos/assets/"+kept.ID, "", nil, http.StatusOK).Body, &kept)
	if kept.SharedCopy != asset.ID {
		t.Fatalf("shared copy of alice's own photo = %q, want %s", kept.SharedCopy, asset.ID)
	}
	recordPath := "/api/v1/family/records/" + record.ID
	owner.do(http.MethodGet, babyPath+"/records", "", nil, http.StatusOK)
	owner.do(http.MethodGet, babyPath+"/records?kind=photos", "", nil, http.StatusOK)
	owner.do(http.MethodGet, babyPath+"/album", "", nil, http.StatusOK)
	owner.do(http.MethodGet, recordPath, "", nil, http.StatusOK)
	owner.do(http.MethodPatch, recordPath, `{"text":"改","version":1}`, nil, http.StatusForbidden)
	alice.do(http.MethodPatch, recordPath, `{"text":"公园散步","version":1}`, nil, http.StatusOK)
	var comment family.Comment
	decode(t, owner.do(http.MethodPost, recordPath+"/comments", `{"text":"真可爱"}`, nil, http.StatusCreated).Body, &comment)
	alice.do(http.MethodDelete, "/api/v1/family/comments/"+comment.ID, "", nil, http.StatusForbidden)
	owner.do(http.MethodDelete, "/api/v1/family/comments/"+comment.ID, "", nil, http.StatusNoContent)
	owner.do(http.MethodDelete, recordPath, "", nil, http.StatusNoContent)
	alice.do(http.MethodGet, babyPath+"/trash", "", nil, http.StatusOK)
	alice.do(http.MethodPost, recordPath+"/restore", "", nil, http.StatusOK)

	// Growth, vaccines, milestones and the message wall.
	alice.do(http.MethodPost, babyPath+"/records", `{"kind":"measurement","occurredOn":"2026-09-15","measurement":{"heightCm":66,"weightKg":7.2,"headCm":42.5}}`, nil, http.StatusCreated)
	alice.do(http.MethodGet, babyPath+"/growth", "", nil, http.StatusOK)
	owner.do(http.MethodPost, babyPath+"/records", `{"kind":"vaccine","occurredOn":"2026-05-16","vaccine":{"code":"dtap-ipv-hib","dose":1,"clinic":"社区医院"}}`, nil, http.StatusCreated)
	owner.do(http.MethodPut, babyPath+"/vaccine-plan", `{"codes":["pcv13"]}`, nil, http.StatusOK)
	owner.do(http.MethodPut, babyPath+"/vaccine-plan", `{"codes":["dtap"]}`, nil, http.StatusUnprocessableEntity)
	alice.do(http.MethodGet, babyPath+"/vaccines", "", nil, http.StatusOK)
	owner.do(http.MethodPost, babyPath+"/records", `{"kind":"milestone","milestone":{"title":"","autoKey":"day-100"},"text":"百天"}`, nil, http.StatusCreated)
	alice.do(http.MethodGet, babyPath+"/milestones", "", nil, http.StatusOK)
	alice.do(http.MethodPost, babyPath+"/wall", `{"text":"外婆想你了"}`, nil, http.StatusCreated)
	owner.do(http.MethodGet, babyPath+"/wall", "", nil, http.StatusOK)

	// Recordings stream in and play back with Range.
	body, contentType = familyForm(t, map[string]string{"title": "儿歌", "requestKey": "a1"}, "song.mp3", "audio/mpeg", silentMP3("儿歌", 20))
	var recording family.Record
	decode(t, alice.do(http.MethodPost, babyPath+"/recordings", body, map[string]string{"Content-Type": contentType}, http.StatusCreated).Body, &recording)
	alice.do(http.MethodGet, "/api/v1/family/records/"+recording.ID+"/audio", "", nil, http.StatusOK)
	alice.do(http.MethodGet, "/api/v1/family/records/"+recording.ID+"/audio", "", map[string]string{"Range": "bytes=0-9"}, http.StatusPartialContent)
	body, contentType = familyForm(t, nil, "clip.mp4", "video/mp4", []byte("not audio"))
	alice.do(http.MethodPost, babyPath+"/recordings", body, map[string]string{"Content-Type": contentType}, http.StatusUnprocessableEntity)
	sendUnreadableParts(t, alice, http.MethodPost, babyPath+"/recordings")

	// The desktop tells each member once.
	var hints struct {
		Items []family.Hint `json:"items"`
	}
	decode(t, alice.do(http.MethodGet, "/api/v1/family/hints", "", nil, http.StatusOK).Body, &hints)
	if len(hints.Items) == 0 {
		t.Fatal("a seven-month-old has doses due")
	}
	keys, _ := json.Marshal(map[string][]string{"keys": {hints.Items[0].Key}})
	alice.do(http.MethodPost, "/api/v1/family/hints/seen", string(keys), nil, http.StatusNoContent)

	// Removing a member, deleting a baby and bringing it back.
	bob.do(http.MethodPost, "/api/v1/family/join", `{"role":"舅舅"}`, nil, http.StatusOK)
	decode(t, owner.do(http.MethodGet, "/api/v1/family", "", nil, http.StatusOK).Body, &overview)
	owner.do(http.MethodPost, "/api/v1/family/requests/"+bobID+"/approve", `{"revision":"`+overview.Requests[0].Revision+`"}`, nil, http.StatusOK)
	bob.do(http.MethodPost, "/api/v1/family/leave", "", nil, http.StatusNoContent)
	owner.do(http.MethodDelete, "/api/v1/family/members/"+aliceID, "", nil, http.StatusNoContent)
	alice.do(http.MethodGet, babyPath+"/records", "", nil, http.StatusForbidden)
	owner.do(http.MethodDelete, babyPath+"?name=%E5%B0%8F%E7%B1%B3", "", nil, http.StatusUnprocessableEntity)
	owner.do(http.MethodDelete, babyPath+"?name=%E5%B0%8F%E7%B1%B3%E7%B2%92", "", nil, http.StatusNoContent)
	owner.do(http.MethodGet, babyPath, "", nil, http.StatusNotFound)
	owner.do(http.MethodPost, babyPath+"/restore", "", nil, http.StatusOK)
	alice.do(http.MethodPost, "/api/v1/family/recovery-code", "", nil, http.StatusForbidden)
	owner.do(http.MethodPost, "/api/v1/family/recovery-code", "", nil, http.StatusOK)
	owner.do(http.MethodDelete, "/api/v1/family/recovery-code", "", nil, http.StatusNoContent)
	blocked := owner.do(http.MethodPost, "/api/v1/family/leave", "", nil, http.StatusConflict)
	var failure struct{ Error struct{ Code string } }
	decode(t, blocked.Body, &failure)
	if failure.Error.Code != "recovery_code_required" {
		t.Fatalf("leave after revocation: %s", failure.Error.Code)
	}
	issued := owner.do(http.MethodPost, "/api/v1/family/recovery-code", "", nil, http.StatusOK)
	if issued.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("recovery response is cacheable")
	}
	var credential struct{ Code string }
	decode(t, issued.Body, &credential)
	owner.do(http.MethodPost, "/api/v1/family/leave", "", nil, http.StatusNoContent)
	alice.do(http.MethodGet, babyPath, "", nil, http.StatusForbidden)
	payload, _ := json.Marshal(map[string]string{"role": "外婆", "code": credential.Code})
	alice.do(http.MethodPost, "/api/v1/family/recover", string(payload), nil, http.StatusNoContent)
	alice.do(http.MethodGet, babyPath, "", nil, http.StatusOK)

}

// familyAPI serves 家庭中心 from a store in dir, as development does: the
// accounts in use come from users and channel photos from photoAPI.
func familyAPI(t *testing.T, dir string, users *accounts.Service, photoAPI http.Handler) http.Handler {
	t.Helper()
	root := filepath.Join(dir, "family")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	store, err := family.Open(root, family.Options{
		Accounts: familyservice.Accounts(func(ctx context.Context) ([]accounts.Profile, error) {
			active, err := users.ActiveUsers(ctx)
			if err != nil {
				return nil, err
			}
			profiles := []accounts.Profile{}
			for _, user := range active {
				profiles = append(profiles, accounts.Profile{ID: user.ID, Username: user.Username})
			}
			return profiles, nil
		}),
		Photos: familyservice.Photos{API: photoAPI},
		Admits: func(string, int64) (bool, error) { return true, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	// As development serves it: the family service's headers, such as a
	// screen's device token, arrive as they would over its socket.
	return serviceproxy.Local(familyapi.New(store, slog.New(slog.NewTextHandler(io.Discard, nil)), nil))
}
