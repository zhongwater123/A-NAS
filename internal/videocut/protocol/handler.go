// Package protocol exposes 剪辑中心 under /api/v1/videocut. It does not
// authenticate: the VideoCut service, or the Product Service in development,
// wraps it so that every request carries the signed-in user and the session
// token (accounts.WithUser, accounts.WithSessionToken), and writes have
// passed the Product Service's CSRF check.
package protocol

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

const PathPrefix = "/api/v1/videocut"

// Unavailable is the error code while the VideoCut store cannot be used, as
// when the data volume is offline or read-only.
const Unavailable = "videocut_unavailable"

type handler struct {
	store  *app.Store
	logger *slog.Logger
	mux    *apiroute.Mux
	// events is each member's pace of event batches (venusevents.go).
	events *ownerLimits
}

type route func(http.ResponseWriter, *http.Request, accounts.User)

// New returns the VideoCut API. A nil store answers 503 videocut_unavailable.
func New(store *app.Store, logger *slog.Logger) http.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	h := &handler{store: store, logger: logger, mux: apiroute.NewMux(), events: newOwnerLimits(eventBatchRate, eventBatchBurst)}
	// Venus's operations (#694): the contract came first, and VideoCut
	// serves an operation as it is built; until then it answers 501.
	routes := map[string]route{
		"GET /catalog":                                                          h.catalog,
		"GET /songs/{songID}/audio":                                             h.catalogSong,
		"GET /projects":                                                         h.venusProjects,
		"POST /projects":                                                        h.createVenusProject,
		"GET /projects/{projectID}":                                             h.venusProject,
		"DELETE /projects/{projectID}":                                          h.deleteVenusProject,
		"POST /projects/{projectID}/files":                                      h.addVenusFiles,
		"POST /projects/{projectID}/cancel-import":                              h.cancelVenusImport,
		"DELETE /projects/{projectID}/files/{fileID}":                           h.removeVenusFile,
		"GET /projects/{projectID}/files/{fileID}/thumbnail":                    h.venusThumbnail,
		"PUT /projects/{projectID}/files/{fileID}/thumbnail":                    h.putVenusThumbnail,
		"PATCH /projects/{projectID}/selection":                                 h.selectVenusFiles,
		"PATCH /projects/{projectID}/settings":                                  h.setVenusSettings,
		"GET /projects/{projectID}/song":                                        h.venusSongStructure,
		"POST /projects/{projectID}/song/import":                                h.importVenusSong,
		"GET /projects/{projectID}/song/audio":                                  h.venusSong,
		"POST /projects/{projectID}/heartbeat":                                  h.reportVenus,
		"POST /projects/{projectID}/generate":                                   h.generateVenus,
		"POST /projects/{projectID}/resume":                                     h.resumeVenus,
		"POST /projects/{projectID}/retry":                                      h.retryVenus,
		"POST /projects/{projectID}/prepare":                                    h.prepareFailedVenus,
		"GET /projects/{projectID}/assets":                                      h.venusProjectAssets,
		"POST /projects/{projectID}/assets":                                     h.addVenusAsset,
		"GET /projects/{projectID}/assets/{assetID}/proxy":                      h.venusProxy,
		"GET /projects/{projectID}/assets/{assetID}/frame":                      h.venusFrame,
		"GET /projects/{projectID}/timeline":                                    h.venusTimeline,
		"POST /projects/{projectID}/timeline/edits":                             h.editVenusTimeline,
		"POST /projects/{projectID}/timeline/redo":                              h.redoVenusTimeline,
		"POST /projects/{projectID}/events":                                     h.reportVenusEvents,
		"POST /projects/{projectID}/timeline/undo":                              h.undoVenusTimeline,
		"GET /projects/{projectID}/slots/{slot}/candidates":                     h.venusCandidates,
		"GET /projects/{projectID}/tags":                                        h.venusTags,
		"GET /assistant":                                                        h.assistantStatus,
		"POST /projects/{projectID}/assistant":                                  h.askAssistant,
		"POST /projects/{projectID}/assistant/{messageID}/rating":               h.rateAssistantReply,
		"DELETE /projects/{projectID}/assistant/conversations/{conversationID}": h.leaveAssistant,
		"PUT /projects/{projectID}/assistant/conversations/{conversationID}":    h.leaveAssistant,
		"POST /projects/{projectID}/export":                                     h.exportVenus,
		"GET /projects/{projectID}/film":                                        h.venusFilm,
		"GET /notices":                                                          h.notices,
	}
	for pattern, serve := range routes {
		method, path, _ := strings.Cut(pattern, " ")
		h.mux.HandleFunc(method+" "+PathPrefix+path, h.withUser(serve))
	}
	h.mux.HandleFunc(PathPrefix+"/", func(w http.ResponseWriter, _ *http.Request) {
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
	})
	h.serveInternal(h.mux)
	return h
}

// Endpoints are the operations the VideoCut API serves under PathPrefix.
func Endpoints() []apiroute.Endpoint {
	return New(nil, nil).(*handler).mux.Endpoints()
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		httpjson.WriteError(w, http.StatusServiceUnavailable, Unavailable, "VideoCut is not available")
		return
	}
	h.mux.ServeHTTP(w, r)
}

func (h *handler) withUser(next route) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, ok := accounts.UserFrom(r.Context())
		if !ok || user.ID == "" {
			httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "authentication is required")
			return
		}
		next(w, r, user)
	}
}

func (h *handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, domain.ErrNotFound):
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
	case errors.Is(err, domain.ErrVenusUploadBusy):
		httpjson.WriteError(w, http.StatusConflict, "upload_busy", "another project is uploading")
	case errors.Is(err, domain.ErrVenusUploadInactive):
		httpjson.WriteError(w, http.StatusConflict, "upload_inactive", "the upload attempt is no longer active")
	case errors.Is(err, domain.ErrVenusUploadStalled):
		httpjson.WriteError(w, http.StatusConflict, "upload_stalled", "the upload stalled and gave up its slot")
	case errors.Is(err, domain.ErrProjectState):
		httpjson.WriteError(w, http.StatusConflict, "project_state", "the project's state does not allow this")
	case errors.Is(err, domain.ErrSampleReadOnly):
		httpjson.WriteError(w, http.StatusForbidden, "sample_read_only", "the sample project cannot be changed")
	case errors.Is(err, domain.ErrTooManyFiles):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "too_many_files", "a project has at most 200 files")
	case errors.Is(err, domain.ErrFileTooLarge):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "file_too_large", "a file is larger than 4 GiB")
	case errors.Is(err, domain.ErrTooManyStars):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "too_many_stars", "at most 5 files are starred")
	case errors.Is(err, domain.ErrFilesUnread):
		httpjson.WriteError(w, http.StatusConflict, "files_unread", "a file of the list is not read yet")
	case errors.Is(err, domain.ErrTooManyProjects):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "too_many_projects", "a member has at most 999 projects")
	case errors.Is(err, domain.ErrNothingSelected):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "nothing_selected", "no file is selected")
	case errors.Is(err, domain.ErrTooManyAssets):
		httpjson.WriteError(w, http.StatusBadRequest, "too_many_assets", "at most 500 videos at once")
	case errors.Is(err, domain.ErrInvalid):
		httpjson.WriteError(w, http.StatusBadRequest, "validation_failed", "the request is not valid")
	case errors.Is(err, domain.ErrAssetsRefused):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "assets_unavailable", "a video is not one you can add")
	case errors.Is(err, domain.ErrConflict):
		httpjson.WriteError(w, http.StatusConflict, "conflict", "the request conflicts with one made before")
	case errors.Is(err, domain.ErrGrantRevoked):
		httpjson.WriteError(w, http.StatusConflict, "grant_revoked", "the project can no longer reach its videos")
	case errors.Is(err, domain.ErrSessionEnded):
		httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "authentication is required")
	case errors.Is(err, domain.ErrJobActive):
		httpjson.WriteError(w, http.StatusConflict, "job_in_progress", "the project already has a job in progress")
	case errors.Is(err, domain.ErrJobState):
		httpjson.WriteError(w, http.StatusConflict, "job_state", "the job cannot do this now")
	case errors.Is(err, domain.ErrJobsUnavailable):
		httpjson.WriteError(w, http.StatusServiceUnavailable, Unavailable, "VideoCut cannot make films here")
	case errors.Is(err, domain.ErrSongTooLarge):
		httpjson.WriteError(w, http.StatusRequestEntityTooLarge, "song_too_large", "the song is larger than 100 MiB")
	case errors.Is(err, domain.ErrSongLength):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "song_length", "the song is shorter than 30 seconds or longer than 8 minutes")
	case errors.Is(err, domain.ErrNotAudio):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "not_audio", "the file is not audio VideoCut can read")
	case errors.Is(err, domain.ErrNoSong):
		httpjson.WriteError(w, http.StatusNotFound, "no_song", "the project has no song yet")
	case errors.Is(err, domain.ErrSongNotReady):
		httpjson.WriteError(w, http.StatusConflict, "song_not_ready", "the song is not analysed yet, or cannot be used")
	case errors.Is(err, domain.ErrSongStart):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "song_start_unusable", "no usable excerpt starts there")
	case errors.Is(err, domain.ErrVenusSongUnusable):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "song_unusable", "the song cannot be used: choose another")
	case errors.Is(err, domain.ErrCatalogUnavailable):
		httpjson.WriteError(w, http.StatusServiceUnavailable, "catalog_unavailable", "no song catalog is installed")
	case errors.Is(err, domain.ErrMediaUnavailable):
		h.logger.WarnContext(r.Context(), "media worker unavailable", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "media_unavailable", "the media worker is not available")
	case errors.Is(err, videocutcompute.ErrWorkerUnavailable), errors.Is(err, videocutcompute.ErrWorkerFailed), errors.Is(err, videocutcompute.ErrWorkerRefused):
		h.logger.WarnContext(r.Context(), "compute worker unavailable", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "compute_unavailable", "the VideoCut compute worker is not available")
	case errors.Is(err, domain.ErrAssistantUnavailable):
		httpjson.WriteError(w, http.StatusServiceUnavailable, AssistantUnavailable, "the assistant cannot answer now; try again later")
	case errors.Is(err, domain.ErrPhotosUnavailable):
		h.logger.WarnContext(r.Context(), "photo library unavailable", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "photos_unavailable", "the photo library is not available")
	default:
		httpjson.WriteInternal(w, r, h.logger, err)
	}
}

// notImplemented answers an operation of the contract VideoCut does not
// serve yet; the Web answers it from its MSW stand-ins meanwhile.
func notImplemented(w http.ResponseWriter, _ *http.Request, _ accounts.User) {
	httpjson.WriteError(w, http.StatusNotImplemented, "not_implemented", "VideoCut does not serve this yet")
}
