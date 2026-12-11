// Package tusupload serves tus 1.0 uploads (ADR 0019) the same way for every
// API that takes them: the transfer center's /api/v1/uploads and the photo
// library's /api/v1/photos/uploads. Each API brings its own tusd data store;
// this package holds what they share: the protocol settings, the error shape
// and how the upload's address is written.
package tusupload

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	tusd "github.com/tus/tusd/v2/pkg/handler"
	"github.com/tus/tusd/v2/pkg/memorylocker"
	xslog "golang.org/x/exp/slog"

	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// NetworkTimeout closes an upload connection that sent nothing for this
// long, so a vanished browser frees its upload for another to resume.
const NetworkTimeout = 60 * time.Second

// Store is what an API brings: tusd's core data store, which can also
// cancel an upload.
type Store interface {
	tusd.DataStore
	tusd.TerminaterDataStore
}

// Config says where uploads are served and how.
type Config struct {
	// Path is the creation address, such as /api/v1/uploads; an upload is
	// served at Path/<id>.
	Path  string
	Store Store
	// RelativeLocation answers the upload's address as a path, for a service
	// behind the Product Service's socket proxy, which sees neither the host
	// nor the scheme the browser used. tus clients resolve it against the
	// creation address.
	RelativeLocation bool
}

// New returns the tus handler for requests to Path and Path/<id>: creation,
// HEAD, PATCH and termination, without tus's download and concatenation
// extensions. The caller routes only those requests to it and attaches the
// user to their contexts; the store reads the user from there.
func New(config Config) (http.Handler, error) {
	composer := tusd.NewStoreComposer()
	composer.UseCore(config.Store)
	composer.UseTerminater(config.Store)
	composer.UseLocker(memorylocker.New())
	tus, err := tusd.NewHandler(tusd.Config{
		BasePath: config.Path + "/", StoreComposer: composer,
		DisableDownload: true, DisableConcatenation: true,
		// The desktop is same-origin; cross-origin requests never reach here.
		Cors:           &tusd.CorsConfig{Disable: true},
		NetworkTimeout: NetworkTimeout,
		// Upload addresses follow the scheme and host the browser used,
		// which Caddy forwards (ADR 0012); they only go back to that browser.
		RespectForwardedHeaders: true,
		// tusd reports every request; the stores log what fails.
		Logger: xslog.New(xslog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return nil, err
	}
	handler := http.StripPrefix(config.Path, tus)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answer := &answer{ResponseWriter: w, relative: config.RelativeLocation}
		handler.ServeHTTP(answer, r)
		answer.finish()
	}), nil
}

// answer adjusts what tusd writes. The errors tusd answers itself, such as
// a missing Upload-Length or an upload it does not know, come as plain text
// "ERR_CODE: message"; answer writes them in the product API's JSON error
// shape, as the stores' errors (Error) and the contract have it, with the
// code in lower case without ERR_ (upload_not_found), so clients still tell
// them from the product's own codes. With relative, it drops the scheme and
// host from the Location tusd writes.
type answer struct {
	http.ResponseWriter
	relative bool
	wrote    bool
	// status and text hold a plain-text error until finish rewrites it.
	status int
	text   []byte
}

func (w *answer) WriteHeader(status int) {
	if w.wrote {
		return
	}
	w.wrote = true
	header := w.Header()
	if location := header.Get("Location"); w.relative && location != "" {
		if parsed, err := url.Parse(location); err == nil && parsed.IsAbs() {
			header.Set("Location", parsed.EscapedPath())
		}
	}
	if status >= http.StatusBadRequest && strings.HasPrefix(header.Get("Content-Type"), "text/plain") {
		w.status = status
		return
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *answer) Write(body []byte) (int, error) {
	if !w.wrote {
		w.WriteHeader(http.StatusOK)
	}
	if w.status != 0 {
		w.text = append(w.text, body...)
		return len(body), nil
	}
	return w.ResponseWriter.Write(body)
}

// finish writes a plain-text error held back, as JSON.
func (w *answer) finish() {
	if w.status == 0 {
		return
	}
	text := strings.TrimSpace(string(w.text))
	code, message, found := strings.Cut(text, ": ")
	if !found || !strings.HasPrefix(code, "ERR_") {
		code, message = "", text
	}
	code = strings.ToLower(strings.TrimPrefix(code, "ERR_"))
	switch {
	case code != "":
	case w.status >= http.StatusInternalServerError:
		code = "internal_error"
	default:
		code = "invalid_request"
	}
	if message == "" {
		message = http.StatusText(w.status)
	}
	header := w.Header()
	header.Set("Content-Type", "application/json")
	header.Del("Content-Length")
	w.ResponseWriter.WriteHeader(w.status)
	// A HEAD answer has no body; tusd wrote none.
	if len(w.text) > 0 {
		_ = json.NewEncoder(w.ResponseWriter).Encode(httpjson.Error{Error: httpjson.ErrorDetail{Code: code, Message: message}})
	}
}

// Unwrap lets tusd set read deadlines through http.ResponseController.
func (w *answer) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Error answers a tus request in the product API's JSON error shape, which
// clients read the same way on every endpoint.
func Error(status int, code, message string) tusd.Error {
	body, _ := json.Marshal(httpjson.Error{Error: httpjson.ErrorDetail{Code: code, Message: message}})
	return tusd.Error{
		ErrorCode: code, Message: message,
		HTTPResponse: tusd.HTTPResponse{StatusCode: status, Body: string(body), Header: tusd.HTTPHeader{"Content-Type": "application/json"}},
	}
}
