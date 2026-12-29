package httpapi_test

import (
	"encoding/json"
	"image/png"
	"maps"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/eink"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

const einkPath = "/api/v1/eink"

// An administrator pairs a screen, which then asks with its device token
// (docs/specs/eink-screens.md).
func TestAnEinkScreenIsPairedAndServed(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		to.Family = familyAPI(t, p.dir, p.accounts, nil)
	})
	var paired struct {
		Screen family.Screen `json:"screen"`
		Token  string        `json:"token"`
	}
	const screens = einkPath + "/screens"
	decode(t, p.owner.do(http.MethodPost, screens, `{"name":"客厅"}`, nil, http.StatusCreated).Body, &paired)
	if paired.Screen.Name != "客厅" || len(paired.Token) < 40 {
		t.Fatalf("paired = %+v", paired)
	}
	path := screens + "/" + paired.Screen.ID
	p.owner.refused(http.MethodPost, screens, `{"name":"客厅"}`, http.StatusConflict, "conflict")
	p.owner.refused(http.MethodPost, screens, `{"name":"   "}`, http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodPatch, screens+"/scr_missing", `{"name":"书房"}`, http.StatusNotFound, "not_found")
	p.owner.refused(http.MethodGet, screens+"/scr_missing/picture", "", http.StatusNotFound, "not_found")
	for _, change := range []string{`{"name":"客厅屏"}`, `{"pollMinutes":5}`, `{"role":"baby"}`} {
		p.owner.do(http.MethodPatch, path, change, nil, http.StatusOK)
	}
	// What the screen would show now, for the administrator to look at.
	look := p.owner.do(http.MethodGet, path+"/picture", "", nil, http.StatusOK)
	if config, err := png.DecodeConfig(look.Body); err != nil || config.Width != 800 || config.Height != 480 || look.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("the picture is %+v, %v, %v", config, err, look.Header())
	}
	// Visitor mode: no answer gives the password.
	const visitor, wifi = screens + "/visitor", `{"ssid":"访客","password":"fixture-password"}`
	for _, c := range [][2]string{
		{http.MethodPut, wifi}, {http.MethodPost, `{"on":true}`}, {http.MethodGet, ""}, {http.MethodPost, `{"on":false}`},
	} {
		answer := p.owner.do(c[0], visitor, c[1], nil, http.StatusOK).Body.String()
		if !strings.Contains(answer, `"passwordConfigured":true`) || strings.Contains(answer, "fixture-password") {
			t.Fatalf("visitor mode = %s; want it to say there is a password, not which", answer)
		}
	}
	// All of this is the administrators'.
	for _, c := range [][3]string{
		{http.MethodPost, screens, `{"name":"玄关"}`}, {http.MethodGet, screens, ""}, {http.MethodGet, path + "/picture", ""},
		{http.MethodGet, visitor, ""}, {http.MethodPut, visitor, wifi}, {http.MethodPost, visitor, `{"on":true}`},
	} {
		p.alice.refused(c[0], c[1], c[2], http.StatusForbidden, "forbidden")
	}

	// The screen asks: no cookie, its token as a bearer token.
	screen := contentClient{&contractClient{t: t, handler: p.handler, forwardedFor: "172.18.45.60"}}
	bearer := map[string]string{"Authorization": "Bearer " + paired.Token}
	const next = einkPath + "/next"
	type einkAnswer struct {
		Action     string `json:"action"`
		Reason     string `json:"reason"`
		Key        string `json:"key"`
		Bin        string `json:"bin"`
		Bar        string `json:"bar"`
		ServerTime string `json:"server_time"`
		NextAt     string `json:"next_at"`
	}
	ask := func(query, sample string) (answer einkAnswer) {
		t.Helper()
		body := screen.do(http.MethodGet, next+query, "", bearer, http.StatusOK).Body
		sameFieldsAs(t, sample, body.Bytes())
		decode(t, body, &answer)
		return answer
	}
	first := ask("?fw=0.2.5-s3&bat=35&usb=0&hist=0712a-none-4", "next-full.json")
	stamp := regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$`)
	hash, _ := strings.CutSuffix(first.Key, ":bw")
	if first.Action != "full" || first.Reason != "开机" || !regexp.MustCompile(`^[0-9a-f]{16}:bw$`).MatchString(first.Key) ||
		first.Bin != einkPath+"/screen.bin?h="+hash || first.Bar != einkPath+"/screen-bar.bin" ||
		!stamp.MatchString(first.ServerTime) || !stamp.MatchString(first.NextAt) {
		t.Fatalf("first answer = %+v", first)
	}
	if again := ask("?shown="+first.Key, "next-none.json"); again.Action != "none" || again.Bin != "" {
		t.Fatalf("nothing changed, yet the answer is %+v", again)
	}
	// The picture is the board drawn now, keyed as next said; the bar is the
	// time of this question, white on black. Without fonts-noto-cjk both are
	// unavailable, which CI does not allow (docs/development/testing.md).
	if _, err := eink.LoadFonts(eink.FontDir); err != nil && os.Getenv("ANAS_EINK_FONTS_REQUIRED") != "1" {
		t.Logf("%v: checking that pictures are unavailable instead", err)
		screen.do(http.MethodGet, first.Bin, "", bearer, http.StatusServiceUnavailable)
		screen.do(http.MethodGet, first.Bar, "", bearer, http.StatusServiceUnavailable)
	} else {
		picture := screen.do(http.MethodGet, first.Bin, "", bearer, http.StatusOK)
		if picture.Body.Len() != 48000 || picture.Header().Get("X-Content-Hash") != hash {
			t.Fatalf("picture of %d bytes keyed %q, want 48000 keyed %q", picture.Body.Len(), picture.Header().Get("X-Content-Hash"), hash)
		}
		if bar := screen.do(http.MethodGet, first.Bar, "", bearer, http.StatusOK); bar.Body.Len() != 5920 {
			t.Fatalf("bar of %d bytes, want 5920", bar.Body.Len())
		}
	}
	var list struct {
		Items []family.Screen `json:"items"`
	}
	decode(t, p.owner.do(http.MethodGet, screens, "", nil, http.StatusOK).Body, &list)
	if len(list.Items) != 1 || list.Items[0].Name != "客厅屏" || list.Items[0].Role != family.RoleBaby || list.Items[0].PollMinutes != 5 ||
		list.Items[0].SeenAt == nil || list.Items[0].Report == nil ||
		*list.Items[0].Report.Battery != 35 || list.Items[0].Report.Firmware != "0.2.5-s3" {
		t.Fatalf("screens = %+v", list.Items)
	}

	// A browser never asks as a screen, not even with a session; a wrong
	// token is refused like none, and so is a removed screen's.
	screen.do(http.MethodGet, next, "", map[string]string{"Authorization": "Bearer " + paired.Token, "Origin": "http://172.18.45.10"}, http.StatusForbidden)
	screen.do(http.MethodGet, next, "", map[string]string{"Authorization": "Bearer wrong"}, http.StatusUnauthorized)
	screen.do(http.MethodGet, next, "", nil, http.StatusUnauthorized)
	p.owner.do(http.MethodGet, next, "", nil, http.StatusUnauthorized)
	p.owner.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodDelete, path, "", http.StatusNotFound, "not_found")
	screen.do(http.MethodGet, next, "", bearer, http.StatusUnauthorized)
}

// sameFieldsAs checks an answer has the fields of the sample the firmware
// reads (internal/eink/testdata/device/README.md).
func sameFieldsAs(t *testing.T, sample string, body []byte) {
	t.Helper()
	fields := func(raw []byte) []string {
		var answer map[string]json.RawMessage
		if err := json.Unmarshal(raw, &answer); err != nil {
			t.Fatal(err)
		}
		return slices.Sorted(maps.Keys(answer))
	}
	raw, err := os.ReadFile("../eink/testdata/device/" + sample)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := fields(body), fields(raw); !slices.Equal(got, want) {
		t.Errorf("the answer has fields %v, the firmware's sample %s has %v", got, sample, want)
	}
}
