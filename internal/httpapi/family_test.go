package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/familyapi"
	"github.com/zhongwater123/A-NAS/internal/familyservice"
	"github.com/zhongwater123/A-NAS/internal/files"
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

const familyPath = "/api/v1/family"

// newFamilyProduct is the product with 家庭中心 and the photo library, each
// confirming the session itself as development runs them.
func newFamilyProduct(t *testing.T) *contentProduct {
	t.Helper()
	return newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		_, to.Photos = p.openPhotos(t, nil)
		to.Family = familyAPI(t, p.dir, p.accounts, to.Photos)
	})
}

// joinFamily has client ask to join in role and the owner let them in.
func joinFamily(t *testing.T, owner, client contentClient, role string) family.JoinRequest {
	t.Helper()
	client.do(http.MethodPost, familyPath+"/join", `{"role":"`+role+`"}`, nil, http.StatusOK)
	var overview family.Overview
	decode(t, owner.do(http.MethodGet, familyPath, "", nil, http.StatusOK).Body, &overview)
	if len(overview.Requests) != 1 || overview.Requests[0].Role != role {
		t.Fatalf("requests = %+v, want one for %s", overview.Requests, role)
	}
	request := overview.Requests[0]
	// A guardian approves the role they were shown, not a later one.
	owner.refused(http.MethodPost, familyPath+"/requests/"+request.AccountID+"/approve", `{"revision":"stale"}`, http.StatusConflict, "request_changed")
	owner.do(http.MethodPost, familyPath+"/requests/"+request.AccountID+"/approve", `{"revision":"`+request.Revision+`"}`, nil, http.StatusOK)
	return request
}

func TestAFamilyIsJoinedLeftAndRecovered(t *testing.T) {
	p := newFamilyProduct(t)
	bob := p.join(t, "bob")
	// Whoever has not joined reads empty lists, which the window goes through.
	for _, page := range []string{"", "/hints"} {
		bob.do(http.MethodGet, familyPath+page, "", nil, http.StatusOK)
	}
	p.owner.do(http.MethodPost, familyPath+"/join", `{"role":"妈妈"}`, nil, http.StatusOK)
	alice := familyPath + "/members/" + joinFamily(t, p.owner, p.alice, "外婆").AccountID
	p.owner.refused(http.MethodPost, familyPath+"/leave", "", http.StatusConflict, "last_guardian")
	bob.do(http.MethodPost, familyPath+"/join", `{"role":"舅舅"}`, nil, http.StatusOK)
	bob.do(http.MethodDelete, familyPath+"/join", "", nil, http.StatusNoContent)
	bobs := joinFamily(t, p.owner, bob, "叔叔")
	bob.do(http.MethodPost, familyPath+"/leave", "", nil, http.StatusNoContent)
	bob.do(http.MethodPost, familyPath+"/join", `{"role":"舅舅"}`, nil, http.StatusOK)
	p.owner.do(http.MethodDelete, familyPath+"/requests/"+bobs.AccountID, "", nil, http.StatusNoContent)

	var baby family.Baby
	const born = `"sex":"female","birthDate":"2026-03-15"`
	p.alice.refused(http.MethodPost, familyPath+"/babies", `{"name":"二宝",`+born+`}`, http.StatusForbidden, "forbidden")
	decode(t, p.owner.do(http.MethodPost, familyPath+"/babies", `{"name":"小米粒",`+born+`}`, nil, http.StatusCreated).Body, &baby)
	babyPath := familyPath + "/babies/" + baby.ID
	bob.refused(http.MethodGet, babyPath, "", http.StatusForbidden, "not_family_member")

	p.alice.do(http.MethodPatch, familyPath+"/me", `{"role":"姥姥"}`, nil, http.StatusOK)
	for _, guardian := range []bool{true, false} {
		var member family.Member
		body, _ := json.Marshal(map[string]bool{"guardian": guardian})
		decode(t, p.owner.do(http.MethodPatch, alice, string(body), nil, http.StatusOK).Body, &member)
		if member.Role != "姥姥" || member.Guardian != guardian {
			t.Errorf("alice made guardian (%t) = %+v", guardian, member)
		}
	}
	p.owner.do(http.MethodDelete, alice, "", nil, http.StatusNoContent)
	p.alice.refused(http.MethodGet, babyPath+"/records", "", http.StatusForbidden, "not_family_member")

	// The last member leaves the family to whoever has the recovery code,
	// and only once there is one.
	const recovery = familyPath + "/recovery-code"
	p.alice.refused(http.MethodPost, recovery, "", http.StatusForbidden, "not_family_member")
	p.owner.do(http.MethodPost, recovery, "", nil, http.StatusOK)
	p.owner.do(http.MethodDelete, recovery, "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodPost, familyPath+"/leave", "", http.StatusConflict, "recovery_code_required")
	issued := p.owner.do(http.MethodPost, recovery, "", nil, http.StatusOK)
	if issued.Header().Get("Cache-Control") != "no-store" {
		t.Error("a browser may keep the recovery code")
	}
	var credential struct{ Code string }
	decode(t, issued.Body, &credential)
	p.owner.do(http.MethodPost, familyPath+"/leave", "", nil, http.StatusNoContent)
	p.alice.refused(http.MethodGet, babyPath, "", http.StatusForbidden, "not_family_member")
	p.alice.do(http.MethodPost, familyPath+"/recover", `{"role":"外婆","code":"`+credential.Code+`"}`, nil, http.StatusNoContent)
	p.alice.do(http.MethodGet, babyPath, "", nil, http.StatusOK)
}

func TestAFamilyKeepsRecordsOfABaby(t *testing.T) {
	p := newFamilyProduct(t)
	p.owner.do(http.MethodPost, familyPath+"/join", `{"role":"妈妈"}`, nil, http.StatusOK)
	joinFamily(t, p.owner, p.alice, "外婆")

	// The profile. A saved change is not overwritten by an older page.
	var baby family.Baby
	const born = `"sex":"female","birthDate":"2026-03-15"`
	decode(t, p.owner.do(http.MethodPost, familyPath+"/babies", `{"name":"小米粒",`+born+`}`, nil, http.StatusCreated).Body, &baby)
	babyPath := familyPath + "/babies/" + baby.ID
	p.owner.do(http.MethodPatch, babyPath, `{"name":"小米粒","nickname":"米米",`+born+`,"version":1}`, nil, http.StatusOK)
	p.owner.refused(http.MethodPatch, babyPath, `{"name":"小米粒",`+born+`,"version":1}`, http.StatusConflict, "changed")
	picture, form := contentForm(t, nil, "avatar.png", "image/png", tinyPNG(t))
	p.owner.do(http.MethodPut, babyPath+"/avatar", picture, form, http.StatusOK)
	p.alice.do(http.MethodGet, babyPath+"/avatar", "", nil, http.StatusOK)
	p.owner.do(http.MethodDelete, babyPath+"/avatar", "", nil, http.StatusOK)
	p.alice.refused(http.MethodGet, babyPath+"/avatar", "", http.StatusNotFound, "not_found")

	// add writes a record as client and returns it.
	add := func(client contentClient, body string) (record family.Record) {
		t.Helper()
		decode(t, client.do(http.MethodPost, babyPath+"/records", body, nil, http.StatusCreated).Body, &record)
		return record
	}
	// A photo goes into the shared library as its uploader's, then into a
	// record, and once only.
	upload := func(library string) (asset photos.Asset) {
		t.Helper()
		body, headers := contentForm(t, nil, "park.png", "image/png", tinyPNG(t))
		decode(t, p.alice.do(http.MethodPost, "/api/v1/photos/libraries/"+library+"/uploads", body, headers, http.StatusCreated).Body, &asset)
		return asset
	}
	shared, own := photoLibrariesOf(t, p.alice)
	asset := upload(shared.ID)
	record := add(p.alice, `{"requestKey":"r1","kind":"photos","text":"公园","photos":["`+asset.ID+`"]}`)
	if record.AuthorID != p.aliceUser.ID || len(record.Photos) != 1 || record.Photos[0].AssetID != asset.ID {
		t.Fatalf("photo record = %+v", record)
	}
	p.alice.refused(http.MethodPost, babyPath+"/records", `{"kind":"photos","photos":["`+asset.ID+`"]}`, http.StatusConflict, "already_in_channel")
	p.alice.refused(http.MethodPost, babyPath+"/records", `{"kind":"photos","photos":["missing"]}`, http.StatusUnprocessableEntity, "validation_failed")
	var contains struct {
		AssetIDs []string `json:"assetIds"`
	}
	decode(t, p.owner.do(http.MethodPost, babyPath+"/album/contains", `{"assetIds":["other","`+asset.ID+`"]}`, nil, http.StatusOK).Body, &contains)
	if len(contains.AssetIDs) != 1 || contains.AssetIDs[0] != asset.ID {
		t.Fatalf("album contains = %v, want %s", contains.AssetIDs, asset.ID)
	}
	// The same photo in alice's own library names its shared copy.
	kept := upload(own.ID)
	decode(t, p.alice.do(http.MethodGet, "/api/v1/photos/assets/"+kept.ID, "", nil, http.StatusOK).Body, &kept)
	if kept.SharedCopy != asset.ID {
		t.Fatalf("shared copy of alice's own photo = %q, want %s", kept.SharedCopy, asset.ID)
	}

	// A record and a comment are their author's to change.
	recordPath := familyPath + "/records/" + record.ID
	p.owner.refused(http.MethodPatch, recordPath, `{"text":"改","version":1}`, http.StatusForbidden, "forbidden")
	p.alice.do(http.MethodPatch, recordPath, `{"text":"公园散步","version":1}`, nil, http.StatusOK)
	var comment family.Comment
	decode(t, p.owner.do(http.MethodPost, recordPath+"/comments", `{"text":"真可爱"}`, nil, http.StatusCreated).Body, &comment)
	p.alice.refused(http.MethodDelete, familyPath+"/comments/"+comment.ID, "", http.StatusForbidden, "forbidden")
	p.owner.do(http.MethodDelete, familyPath+"/comments/"+comment.ID, "", nil, http.StatusNoContent)
	p.owner.do(http.MethodDelete, recordPath, "", nil, http.StatusNoContent)
	if trash := p.alice.do(http.MethodGet, babyPath+"/trash", "", nil, http.StatusOK); !strings.Contains(trash.Body.String(), record.ID) {
		t.Errorf("trash = %s", trash.Body)
	}
	p.alice.do(http.MethodPost, recordPath+"/restore", "", nil, http.StatusOK)

	measured := add(p.alice, `{"kind":"measurement","occurredOn":"2026-09-15","measurement":{"heightCm":66,"weightKg":7.2,"headCm":42.5}}`)
	add(p.owner, `{"kind":"vaccine","occurredOn":"2026-05-16","vaccine":{"code":"dtap-ipv-hib","dose":1,"clinic":"社区医院"}}`)
	add(p.owner, `{"kind":"milestone","milestone":{"title":"","autoKey":"day-100"},"text":"百天"}`)
	p.owner.do(http.MethodPut, babyPath+"/vaccine-plan", `{"codes":["pcv13"]}`, nil, http.StatusOK)
	p.owner.refused(http.MethodPut, babyPath+"/vaccine-plan", `{"codes":["dtap"]}`, http.StatusUnprocessableEntity, "validation_failed")
	p.alice.do(http.MethodPost, babyPath+"/wall", `{"text":"外婆想你了"}`, nil, http.StatusCreated)

	// A recording streams in, once however often it is sent, and plays back
	// with Range.
	song := silentMP3("儿歌", 20)
	body, headers := contentForm(t, map[string]string{"title": "儿歌", "requestKey": "a1"}, "song.mp3", "audio/mpeg", song)
	var recording, resent family.Record
	decode(t, p.alice.do(http.MethodPost, babyPath+"/recordings", body, headers, http.StatusCreated).Body, &recording)
	decode(t, p.alice.do(http.MethodPost, babyPath+"/recordings", body, headers, http.StatusCreated).Body, &resent)
	if resent.ID != recording.ID {
		t.Errorf("a recording sent twice is kept as %s and %s", recording.ID, resent.ID)
	}
	audio := familyPath + "/records/" + recording.ID + "/audio"
	if whole := p.alice.do(http.MethodGet, audio, "", nil, http.StatusOK); !bytes.Equal(whole.Body.Bytes(), song) || whole.Header().Get("Content-Type") != "audio/mpeg" {
		t.Errorf("recording = %d bytes, %v", whole.Body.Len(), whole.Header())
	}
	p.alice.do(http.MethodGet, audio, "", map[string]string{"Range": "bytes=0-9"}, http.StatusPartialContent)
	body, headers = contentForm(t, nil, "clip.mp4", "video/mp4", []byte("not audio"))
	if refused := p.alice.send(http.MethodPost, babyPath+"/recordings", body, headers); refused.Code != http.StatusUnprocessableEntity || answerCode(refused) != "validation_failed" {
		t.Errorf("a recording that is none = %d %s", refused.Code, refused.Body)
	}

	// Each page of the channel shows what was written for it.
	for path, want := range map[string]string{
		babyPath:                             `"nickname":"米米"`,
		babyPath + "/records":                measured.ID,
		babyPath + "/records?kind=photos":    "公园散步",
		babyPath + "/album":                  asset.ID,
		babyPath + "/growth":                 `"heightCm":66`,
		babyPath + "/vaccines":               "社区医院",
		babyPath + "/milestones":             "百天",
		babyPath + "/wall":                   "外婆想你了",
		familyPath + "/records/" + record.ID: "公园散步",
		familyPath + "/catalog":              "dtap-ipv-hib",
	} {
		if page := p.owner.do(http.MethodGet, path, "", nil, http.StatusOK); !strings.Contains(page.Body.String(), want) {
			t.Errorf("%s = %s, want %s in it", path, page.Body, want)
		}
	}
	if page := p.owner.do(http.MethodGet, babyPath+"/records?kind=photos", "", nil, http.StatusOK); strings.Contains(page.Body.String(), measured.ID) {
		t.Errorf("the photo records hold a measurement: %s", page.Body)
	}

	// A body that cannot be read as parts is a request that is not valid,
	// no failure of the server.
	for _, upload := range [][2]string{{http.MethodPut, "/avatar"}, {http.MethodPost, "/recordings"}} {
		for _, broken := range []string{
			"--x\r\nnot a header\r\n\r\nvalue\r\n--x--\r\n",
			"--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.m4a\"\r\nContent-Type: audio/mp4\r\n\r\nval",
		} {
			answer := p.owner.send(upload[0], babyPath+upload[1], broken, map[string]string{"Content-Type": "multipart/form-data; boundary=x"})
			if answer.Code != http.StatusUnprocessableEntity {
				t.Errorf("%v of %q = %d %s, want 422", upload, broken, answer.Code, answer.Body)
			}
		}
	}

	// The desktop tells each member once.
	hints := func() (keys []string) {
		t.Helper()
		var list struct {
			Items []family.Hint `json:"items"`
		}
		decode(t, p.alice.do(http.MethodGet, familyPath+"/hints", "", nil, http.StatusOK).Body, &list)
		for _, hint := range list.Items {
			keys = append(keys, hint.Key)
		}
		return keys
	}
	due := hints()
	if len(due) == 0 {
		t.Fatal("a seven-month-old has doses due")
	}
	seen, _ := json.Marshal(map[string][]string{"keys": due})
	p.alice.do(http.MethodPost, familyPath+"/hints/seen", string(seen), nil, http.StatusNoContent)
	if again := hints(); len(again) != 0 {
		t.Errorf("alice is told again: %v", again)
	}

	// Deleting a baby takes its whole name, and is undone.
	p.owner.refused(http.MethodDelete, babyPath+"?name=%E5%B0%8F%E7%B1%B3", "", http.StatusUnprocessableEntity, "validation_failed")
	p.owner.do(http.MethodDelete, babyPath+"?name=%E5%B0%8F%E7%B1%B3%E7%B2%92", "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodGet, babyPath, "", http.StatusNotFound, "not_found")
	p.owner.do(http.MethodPost, babyPath+"/restore", "", nil, http.StatusOK)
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
