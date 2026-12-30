package httpapi_test

import (
	"bytes"
	"context"
	"image"
	"image/png"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/filepreview"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

// previewWorker draws any file as a picture a hundredth as wide as asked for.
type previewWorker struct{ ffmpegworker.Worker }

func (previewWorker) Image(_ context.Context, _ *os.File, size int) ([]byte, error) {
	var b bytes.Buffer
	err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, size/100, 2)))
	return b.Bytes(), err
}

func TestAPreviewIsOnlyForWhoMayReadTheFile(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		to.FilePreviews = filepreview.New(p.files, previewWorker{})
	})
	photo, err := p.files.Upload(t.Context(), p.ownerUser, p.private.ID, "", "photo.heic", strings.NewReader("original HEIC"))
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/v1/files/" + photo.ID + "/preview"
	var etag string
	for query, width := range map[string]int{"": 3, "?size=thumbnail": 3, "?size=preview": 16} {
		preview := p.owner.do(http.MethodGet, path+query, "", nil, http.StatusOK)
		header := preview.Header()
		if picture, err := png.DecodeConfig(preview.Body); err != nil || picture.Width != width {
			t.Errorf("preview %s = %+v, %v; want it %d wide", query, picture, err, width)
		}
		if header.Get("Content-Type") != "image/png" || header.Get("Cache-Control") != "private, no-cache" || header.Get("Vary") != "Cookie" ||
			header.Get("X-Content-Type-Options") != "nosniff" || header.Get("ETag") == "" {
			t.Errorf("preview %s = %v", query, header)
		}
		if query == "" {
			etag = header.Get("ETag")
		}
	}
	p.owner.refused(http.MethodGet, path+"?size=99999", "", http.StatusBadRequest, "invalid_request")
	original := p.owner.do(http.MethodGet, "/api/v1/files/"+photo.ID+"/content", "", nil, http.StatusOK)
	if original.Body.String() != "original HEIC" || !strings.HasPrefix(original.Header().Get("Content-Disposition"), "attachment") {
		t.Errorf("original = %q %v", original.Body, original.Header())
	}

	// A browser that kept the picture still asks each time, and is told
	// whether it may go on showing it.
	kept := map[string]string{"If-None-Match": etag}
	if unchanged := p.owner.do(http.MethodGet, path, "", kept, http.StatusNotModified); unchanged.Body.Len() != 0 || unchanged.Header().Get("Cache-Control") != "private, no-cache" || unchanged.Header().Get("Vary") != "Cookie" {
		t.Errorf("unchanged preview = %v %s", unchanged.Header(), unchanged.Body)
	}
	p.owner.do(http.MethodGet, path, "", map[string]string{"If-None-Match": `"old-version"`}, http.StatusOK)
	if other := p.alice.send(http.MethodGet, path, "", kept); other.Code != http.StatusForbidden || answerCode(other) != "forbidden" || other.Header().Get("Cache-Control") != "private, no-store" {
		t.Errorf("another member's = %d %v %s", other.Code, other.Header(), other.Body)
	}
	if _, err := p.files.DeleteByID(t.Context(), p.ownerUser, photo.ID); err != nil {
		t.Fatal(err)
	}
	if gone := p.owner.send(http.MethodGet, path, "", kept); gone.Code != http.StatusNotFound || answerCode(gone) != "not_found" {
		t.Errorf("deleted file's = %d %s", gone.Code, gone.Body)
	}
}
