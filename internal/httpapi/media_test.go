package httpapi_test

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/media"
	"github.com/zhongwater123/A-NAS/internal/mediaapi"
)

type mediaFixture struct {
	*contentProduct
	media   *media.Service
	admin   accounts.User
	library string
	film    string
	show    string
	episode string
	folder  string
}

// newMediaFixture is the product with 影视中心, which has scanned a shared
// library holding a film with a poster and a WebVTT subtitle, and a show
// with one episode.
func newMediaFixture(t *testing.T) *mediaFixture {
	t.Helper()
	ctx := context.Background()
	fixture := &mediaFixture{}
	fixture.contentProduct = newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		store, err := media.OpenSQLite(filepath.Join(p.dir, "media.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })
		fixture.media, err = media.NewService(store, media.Options{
			Files: p.files, Spaces: p.accounts, CacheDir: filepath.Join(p.dir, "cache"), ChangeDelay: 10 * time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(fixture.media.Close)
		to.Media, to.FilesChanged = mediaapi.New(fixture.media, to.Logger), fixture.media.SpaceChanged
	})
	fixture.admin = fixture.ownerUser
	var poster bytes.Buffer
	if err := jpeg.Encode(&poster, image.NewGray(image.Rect(0, 0, 4, 6)), nil); err != nil {
		t.Fatal(err)
	}
	for name, contents := range map[string]string{
		"Heat (1995)/Heat (1995).mkv":    "0123456789abcdefghij",
		"Heat (1995)/poster.jpg":         poster.String(),
		"Heat (1995)/Heat (1995).zh.vtt": "WEBVTT\n\n00:01.000 --> 00:02.000\n你好\n",
		"繁花/繁花 第01集.mp4":                 "episode",
	} {
		fixture.write(t, "shared/影视/"+name, []byte(contents))
	}
	tree, err := fixture.files.Tree(ctx, fixture.admin, fixture.shared.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range tree {
		if entry.Path == "影视" {
			fixture.folder = entry.ID
		}
	}
	library, err := fixture.media.CreateLibrary(ctx, fixture.admin, media.LibraryInput{Name: "影视", Kind: media.LibraryMixed, SpaceID: fixture.shared.ID, FolderIDs: []string{fixture.folder}})
	if err != nil {
		t.Fatal(err)
	}
	fixture.library = library.ID
	if err := fixture.media.Scan(ctx, fixture.admin, library.ID); err != nil {
		t.Fatal(err)
	}
	titles, err := fixture.media.Titles(ctx, fixture.admin, media.TitleQuery{})
	if err != nil {
		t.Fatal(err)
	}
	for _, title := range titles.Items {
		switch title.Type {
		case media.TypeMovie:
			fixture.film = title.ID
		case media.TypeShow:
			fixture.show = title.ID
		}
	}
	show, err := fixture.media.Show(ctx, fixture.admin, fixture.show)
	if err != nil {
		t.Fatal(err)
	}
	fixture.episode = show.SeasonList[0].Episodes[0].ID
	if fixture.film == "" || fixture.episode == "" {
		t.Fatalf("fixture titles = %+v", titles.Items)
	}
	return fixture
}

// mediaAPIFor returns the media API acting for user, as the Product Service
// mounts it after confirming the session.
func mediaAPIFor(service *media.Service, user accounts.User) http.Handler {
	api := mediaapi.New(service, nil)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		api.ServeHTTP(w, r.WithContext(accounts.WithUser(r.Context(), user)))
	})
}

func TestTheMediaCenterPlaysAFilm(t *testing.T) {
	f := newMediaFixture(t)
	if home := f.owner.do(http.MethodGet, mediaapi.PathPrefix+"/home", "", nil, http.StatusOK); !strings.Contains(home.Body.String(), f.film) {
		t.Fatalf("home = %s", home.Body)
	}
	// Each account keeps its own favorites.
	const favorites = mediaapi.PathPrefix + "/favorites"
	f.owner.do(http.MethodPut, favorites+"/"+f.film, "", nil, http.StatusNoContent)
	if kept := f.owner.do(http.MethodGet, favorites, "", nil, http.StatusOK); !strings.Contains(kept.Body.String(), f.film) {
		t.Fatalf("favorites = %s", kept.Body)
	}
	if others := f.alice.do(http.MethodGet, favorites, "", nil, http.StatusOK); strings.Contains(others.Body.String(), f.film) {
		t.Fatalf("another account's favorites = %s", others.Body)
	}

	video := mediaapi.PathPrefix + "/videos/" + f.film
	original := f.owner.do(http.MethodGet, video+"/file", "", map[string]string{"Range": "bytes=10-13"}, http.StatusPartialContent)
	if original.Body.String() != "abcd" || original.Header().Get("Content-Type") != "video/x-matroska" {
		t.Fatalf("range of the film = %q %v", original.Body, original.Header())
	}
	poster := f.owner.do(http.MethodGet, mediaapi.PathPrefix+"/artwork/"+f.film+"/poster", "", nil, http.StatusOK)
	if poster.Header().Get("Content-Type") != "image/jpeg" || poster.Header().Get("Cache-Control") != "private, max-age=86400" {
		t.Fatalf("poster = %v", poster.Header())
	}
	if subtitle := f.owner.do(http.MethodGet, video+"/subtitles/x0", "", nil, http.StatusOK); !strings.Contains(subtitle.Body.String(), "你好") {
		t.Fatalf("subtitle = %s", subtitle.Body)
	}

	// A name the file manager refuses is refused here with its answer (#222);
	// the media center's own refusals have codes of their own.
	f.owner.refused(http.MethodPatch, video, `{"fileName":"Heat: Part 2.mkv"}`, http.StatusUnprocessableEntity, "name_not_portable")
	f.owner.refused(http.MethodPatch, video, `{"fileName":"Heat.txt"}`, http.StatusBadRequest, "video_extension_required")
}

// The media center follows what the Web desktop does with files, without a
// scan anyone asks for.
func TestTheMediaCenterFollowsWebFileChanges(t *testing.T) {
	f := newMediaFixture(t)
	folder, err := f.files.CreateDirectory(t.Context(), f.admin, f.private.ID, "", "我的电影")
	if err != nil {
		t.Fatal(err)
	}
	private, err := f.media.CreateLibrary(t.Context(), f.admin, media.LibraryInput{Name: "我的电影", Kind: media.LibraryMovies, SpaceID: f.private.ID, FolderIDs: []string{folder.ID}})
	if err != nil {
		t.Fatal(err)
	}
	inOnly := func(library string) func() bool {
		return func() bool {
			var page struct {
				Items []media.Title `json:"items"`
			}
			decode(t, f.owner.do(http.MethodGet, mediaapi.PathPrefix+"/titles?category=all", "", nil, http.StatusOK).Body, &page)
			var libraries []string
			for _, title := range page.Items {
				if title.Title == "Up" {
					libraries = append(libraries, title.LibraryID)
				}
			}
			return slices.Equal(libraries, []string{library})
		}
	}
	form, headers := contentForm(t, map[string]string{"parentId": folder.ID}, "Up (2009).mp4", "video/mp4", []byte("video"))
	var film files.Entry
	decode(t, f.owner.do(http.MethodPost, "/api/v1/spaces/"+f.private.ID+"/uploads", form, headers, http.StatusCreated).Body, &film)
	waitForContent(t, "the uploaded film in the private library", inOnly(private.ID))

	// Both spaces change: the film leaves one library and joins the other.
	decode(t, f.owner.do(http.MethodPatch, "/api/v1/files/"+film.ID,
		`{"spaceId":"`+f.shared.ID+`","parentId":"`+f.folder+`","name":"Up (2009).mp4"}`, nil, http.StatusOK).Body, &film)
	if film.SpaceID != f.shared.ID || film.ParentID != f.folder {
		t.Fatalf("moved film = %+v", film)
	}
	waitForContent(t, "the moved film in the shared library alone", inOnly(f.library))

	// Asking for a scan answers with the library, which the window shows at once.
	var library media.Library
	decode(t, f.owner.do(http.MethodPost, mediaapi.PathPrefix+"/libraries/"+f.library+"/scan", "", nil, http.StatusAccepted).Body, &library)
	if library.ID != f.library {
		t.Fatalf("scanned library = %+v", library)
	}
}
