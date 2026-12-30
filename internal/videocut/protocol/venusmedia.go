package protocol

import (
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's media of a project's videos (#885). The sample's are made
// with it (#852, G7) and not served yet: they answer 501, so the Fake
// preview's stand-ins are not taken for videos the sample does not have.

// venusFrame is a frame of one of the project's videos (getVideoCutFrame).
func (h *handler) venusFrame(w http.ResponseWriter, r *http.Request, user accounts.User) {
	id := r.PathValue("projectID")
	if id == app.VenusSampleID {
		notImplemented(w, r, user)
		return
	}
	ms, err := strconv.ParseInt(r.URL.Query().Get("t"), 10, 64)
	if err != nil {
		h.fail(w, r, domain.ErrInvalid)
		return
	}
	jpeg, err := h.store.VenusFrame(r.Context(), user.ID, id, r.PathValue("assetID"), ms)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	// A video given to a project keeps its content (another is another
	// video, not found here): the same instant is the same frame.
	if domain.NASAssetID.MatchString(r.PathValue("assetID")) {
		w.Header().Set("Cache-Control", "private, no-store")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	_, _ = w.Write(jpeg)
}

// venusProxy is the preview proxy of one of the project's videos
// (getVideoCutProxy), with Range. Until proxies are made (step 10a) it is
// proxy_not_ready for every video: the page shows the shot as 加载中.
func (h *handler) venusProxy(w http.ResponseWriter, r *http.Request, user accounts.User) {
	id := r.PathValue("projectID")
	if id == app.VenusSampleID {
		notImplemented(w, r, user)
		return
	}
	// The next shot's, fetched ahead, moves its project alone (#936).
	prefetch := r.URL.Query().Get("prefetch") == "1"
	file, err := h.store.VenusProxy(r.Context(), user.ID, id, r.PathValue("assetID"), prefetch)
	switch {
	case errors.Is(err, domain.ErrProxyNotReady):
		httpjson.WriteError(w, http.StatusConflict, "proxy_not_ready", "the video's proxy is not made yet")
		return
	case errors.Is(err, domain.ErrProxyFailed):
		httpjson.WriteError(w, http.StatusConflict, "proxy_failed", "the video's proxy could not be made")
		return
	case err != nil:
		h.fail(w, r, err)
		return
	}
	defer func() { _ = file.Close() }()
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// No modification time: the contract declares no 304 for it, and a proxy
	// made again, as after one failed, keeps its address.
	http.ServeContent(w, inPieces(r), "", time.Time{}, file)
}

// proxyPiece is the most of a proxy one open range is answered with: about
// four seconds of the video, no more than a browser reads ahead.
const proxyPiece = 2 << 20

// inPieces ends a range with no end ("bytes=N-", what Chromium asks for a
// <video>) after proxyPiece. Answered to the end of the file, a long video
// kept its connection for as long as the browser had read enough of it, and
// the film page's pictures and song took all six a browser opens to one
// host over HTTP/1.1: a cut's video, and every other request, waited for
// seconds. A 206 says what it holds, and the browser asks for the rest when
// it needs it.
func inPieces(r *http.Request) *http.Request {
	from, isOpen := strings.CutSuffix(strings.TrimPrefix(r.Header.Get("Range"), "bytes="), "-")
	start, err := strconv.ParseInt(from, 10, 64)
	if !isOpen || err != nil || start < 0 || start > math.MaxInt64-proxyPiece {
		return r
	}
	piece := r.Clone(r.Context())
	piece.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, start+proxyPiece-1))
	return piece
}
