package httpapi_test

import (
	"image/jpeg"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/personalization"
)

func TestAdministratorsChooseTheWallpaperEveryoneSees(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		settings, err := personalization.Open(filepath.Join(p.dir, "personalization.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = settings.Close() })
		to.Personalization = settings
	})
	type wallpaperImage struct {
		Version string `json:"version"`
		Width   int    `json:"width"`
		Height  int    `json:"height"`
	}
	type wallpaperView struct {
		Style string          `json:"style"`
		Image *wallpaperImage `json:"image"`
	}
	const path, image = "/api/v1/wallpaper", "/api/v1/wallpaper/image"
	// ask sends the owner's request, and checks that its answer is what the
	// member sees from then on.
	ask := func(method, path, body string, headers map[string]string) (style string, image wallpaperImage) {
		t.Helper()
		var answer, seen wallpaperView
		decode(t, p.owner.do(method, path, body, headers, http.StatusOK).Body, &answer)
		decode(t, p.alice.do(http.MethodGet, "/api/v1/wallpaper", "", nil, http.StatusOK).Body, &seen)
		if answer.Image != nil {
			image = *answer.Image
		}
		if seen.Style != answer.Style || (seen.Image == nil) != (answer.Image == nil) || seen.Image != nil && *seen.Image != image {
			t.Fatalf("%s %s = %+v %+v, but the member sees %+v %+v", method, path, answer, image, seen, seen.Image)
		}
		return answer.Style, image
	}
	if style, image := ask(http.MethodGet, path, "", nil); style != "fill" || image != (wallpaperImage{}) {
		t.Fatalf("default wallpaper = %s %+v", style, image)
	}
	p.owner.refused(http.MethodGet, image, "", http.StatusNotFound, "not_found")

	png := map[string]string{"Content-Type": "image/png"}
	_, set := ask(http.MethodPut, image, profilePNG(t, 800, 600), png)
	if set.Version == "" || set.Width != 800 || set.Height != 600 {
		t.Fatalf("after uploading = %+v", set)
	}
	ask(http.MethodPatch, path, `{"style":"center"}`, nil)

	// What is refused changes nothing.
	p.owner.refused(http.MethodPatch, path, `{"style":"zoom"}`, http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodPatch, path, `{}`, http.StatusBadRequest, "invalid_request")
	p.alice.refused(http.MethodPatch, path, `{"style":"tile"}`, http.StatusForbidden, "forbidden")
	p.alice.refused(http.MethodDelete, image, "", http.StatusForbidden, "forbidden")
	p.alice.do(http.MethodPut, image, profilePNG(t, 80, 60), png, http.StatusForbidden)
	if refused := p.owner.do(http.MethodPut, image, "not a png", png, http.StatusUnsupportedMediaType); answerCode(refused) != "unsupported_image" {
		t.Errorf("a file that is no picture = %s", refused.Body)
	}
	if style, kept := ask(http.MethodGet, path, "", nil); style != "center" || kept != set {
		t.Fatalf("after what was refused = %s %+v, want center %+v", style, kept, set)
	}

	// Only an address that names the version may be kept.
	for address, caching := range map[string]string{
		image + "?v=" + set.Version: "private, max-age=31536000, immutable", image: "private, no-cache",
	} {
		served := p.alice.do(http.MethodGet, address, "", nil, http.StatusOK)
		picture, err := jpeg.DecodeConfig(served.Body)
		if err != nil || picture.Width != 800 || picture.Height != 600 || served.Header().Get("Cache-Control") != caching {
			t.Errorf("%s = %+v, %v, %v; want it 800 by 600, %s", address, picture, err, served.Header(), caching)
		}
	}
	if style, image := ask(http.MethodDelete, image, "", nil); style != "fill" || image != (wallpaperImage{}) {
		t.Fatalf("after restoring the default = %s %+v", style, image)
	}
	p.alice.refused(http.MethodGet, image, "", http.StatusNotFound, "not_found")
}
