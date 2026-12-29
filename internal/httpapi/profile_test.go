package httpapi_test

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func profilePNG(t *testing.T, width, height int) string {
	t.Helper()
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	for x := range width {
		for y := range height {
			picture.Set(x, y, color.RGBA{R: uint8(x), G: uint8(y), B: 160, A: 255})
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, picture); err != nil {
		t.Fatal(err)
	}
	return encoded.String()
}

func TestEveryoneChoosesTheirOwnNicknameAndAvatar(t *testing.T) {
	h := openHousehold(t, personalizedProduct(t))
	const profile, avatar = "/api/v1/session/profile", "/api/v1/session/avatar"
	asPNG := map[string]string{"Content-Type": "image/png"}
	var renamed, pictured, cleared accounts.User
	decode(t, h.alice.do(http.MethodPatch, profile, `{"nickname":" 小爱 "}`, nil, http.StatusOK).Body, &renamed)
	if renamed.Nickname != "小爱" || renamed.Username != "alice" {
		t.Fatalf("renamed user = %+v", renamed)
	}
	h.owner.refused(http.MethodPatch, profile, `{"nickname":"小爱"}`, http.StatusConflict, "nickname_unavailable")
	h.alice.refused(http.MethodPatch, profile, `{"nickname":"a\u202eb"}`, http.StatusUnprocessableEntity, "invalid_nickname")
	h.alice.refused(http.MethodPatch, profile, `{}`, http.StatusBadRequest, "invalid_request")

	// The page sends a cropped picture; the server always makes the avatar.
	h.alice.refused(http.MethodPut, avatar, "sent as JSON", http.StatusUnsupportedMediaType, "unsupported_image")
	if got := h.alice.do(http.MethodPut, avatar, "not a png", asPNG, http.StatusUnsupportedMediaType); answerCode(got) != "unsupported_image" {
		t.Fatalf("a broken picture = %s", got.Body.String())
	}
	if got := h.alice.do(http.MethodPut, avatar, strings.Repeat("x", 12<<20+1), asPNG, http.StatusRequestEntityTooLarge); answerCode(got) != "image_too_large" {
		t.Fatalf("a picture over 12 MiB = %s", got.Body.String())
	}
	decode(t, h.alice.do(http.MethodPut, avatar, profilePNG(t, 600, 400), asPNG, http.StatusOK).Body, &pictured)
	if pictured.AvatarVersion == "" || pictured.Nickname != "小爱" {
		t.Fatalf("pictured user = %+v", pictured)
	}

	// The session says it, and everyone signed in reads every profile.
	var session struct{ User accounts.User }
	h.alice.read("/api/v1/session", &session)
	if session.User.Nickname != "小爱" || session.User.AvatarVersion != pictured.AvatarVersion {
		t.Fatalf("session user = %+v", session.User)
	}
	var profiles struct{ Items []accounts.Profile }
	h.owner.read("/api/v1/profiles", &profiles)
	want := []accounts.Profile{{ID: h.member.ID, Username: "alice", Nickname: "小爱", AvatarVersion: pictured.AvatarVersion}, {ID: h.admin.ID, Username: "owner"}}
	if !slices.Equal(profiles.Items, want) {
		t.Fatalf("profiles = %+v, want %+v", profiles.Items, want)
	}
	path := "/api/v1/users/" + h.member.ID + "/avatar"
	served := h.owner.do(http.MethodGet, path+"?v="+pictured.AvatarVersion, "", nil, http.StatusOK)
	if got := served.Header().Get("Cache-Control"); got != "private, max-age=31536000, immutable" {
		t.Fatalf("versioned avatar Cache-Control = %q", got)
	}
	if picture, err := jpeg.Decode(served.Body); err != nil || picture.Bounds().Size() != image.Pt(256, 256) {
		t.Fatalf("avatar = %v, %v; want a JPEG of 256 by 256", picture, err)
	}
	another := h.owner.do(http.MethodGet, path+"?v=an-older-one", "", nil, http.StatusOK)
	if got := another.Header().Get("Cache-Control"); got != "private, no-cache" {
		t.Fatalf("avatar asked for by another version: Cache-Control = %q", got)
	}
	h.owner.do(http.MethodGet, path, "", map[string]string{"If-None-Match": another.Header().Get("ETag")}, http.StatusNotModified)

	// The log names people by nickname and finds them by it.
	found := h.owner.activity("?category=account&q=" + url.QueryEscape("小爱"))
	if !slices.Contains(found.actions(), "user.nickname_changed") || found.Items[0].Actor.Nickname != "小爱" {
		t.Fatalf("nickname change not found by nickname: %+v", found.Items)
	}

	decode(t, h.alice.do(http.MethodDelete, avatar, "", nil, http.StatusOK).Body, &cleared)
	if cleared.AvatarVersion != "" || cleared.Nickname != "小爱" {
		t.Fatalf("cleared user = %+v", cleared)
	}
	h.owner.refused(http.MethodGet, path, "", http.StatusNotFound, "not_found")
}
