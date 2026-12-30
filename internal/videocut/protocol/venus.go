package protocol

import (
	"mime"
	"net/http"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Venus's projects (api/paths/videocut.yaml): the start and prepare pages'
// operations (docs/architecture/venus-start-prepare.md).

// Request bodies: a list of 200 files, each with a name of 255 characters,
// fits maxVenusListBytes; the other requests are small.
const (
	maxVenusListBytes = 256 << 10
	maxVenusBytes     = 64 << 10
)

type venusList struct {
	Items []domain.VenusSummary `json:"items"`
}

func (h *handler) venusProjects(w http.ResponseWriter, r *http.Request, user accounts.User) {
	items, err := h.store.VenusProjects(r.Context(), user.ID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, venusList{Items: items})
}

func (h *handler) createVenusProject(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		RequestKey    string                  `json:"requestKey"`
		ImportDraftID string                  `json:"importDraftId,omitempty"`
		FolderName    string                  `json:"folderName,omitempty"`
		TimeZone      string                  `json:"timeZone,omitempty"`
		Files         []domain.VenusLocalFile `json:"files"`
	}
	if !httpjson.Read(w, r, maxVenusListBytes, &request) {
		return
	}
	project, created, err := h.store.CreateVenusWithSources(r.Context(), user.ID, accounts.SessionToken(r.Context()), request.RequestKey, request.ImportDraftID, request.FolderName, request.TimeZone, request.Files)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	httpjson.Write(w, status, project)
}

func (h *handler) venusProject(w http.ResponseWriter, r *http.Request, user accounts.User) {
	project, err := h.store.VenusProject(r.Context(), user.ID, r.PathValue("projectID"))
	h.answerVenus(w, r, project, err)
}

func (h *handler) deleteVenusProject(w http.ResponseWriter, r *http.Request, user accounts.User) {
	if err := h.store.DeleteVenusProject(r.Context(), user.ID, r.PathValue("projectID")); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) addVenusFiles(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		Files []domain.VenusLocalFile `json:"files"`
	}
	if !httpjson.Read(w, r, maxVenusListBytes, &request) {
		return
	}
	project, err := h.store.AddVenusSources(r.Context(), user.ID, accounts.SessionToken(r.Context()), r.PathValue("projectID"), request.Files)
	h.answerVenus(w, r, project, err)
}

func (h *handler) cancelVenusImport(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		FileIDs []string `json:"fileIds"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	project, dropped, err := h.store.CancelVenusImport(r.Context(), user.ID, r.PathValue("projectID"), request.FileIDs)
	if err == nil && dropped {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	h.answerVenus(w, r, project, err)
}

// removeVenusFile answers 204 only when 跳过 deleted the project.
// Ignoring failed reads returns the remaining project, even when empty.
func (h *handler) removeVenusFile(w http.ResponseWriter, r *http.Request, user accounts.User) {
	id, fileID := r.PathValue("projectID"), r.PathValue("fileID")
	if values, present := r.URL.Query()["ignoreAllFailed"]; present {
		if len(values) != 1 || (values[0] != "true" && values[0] != "false") {
			h.fail(w, r, domain.ErrInvalid)
			return
		}
		if values[0] == "true" {
			project, err := h.store.IgnoreVenusReadFailures(r.Context(), user.ID, id, fileID)
			h.answerVenus(w, r, project, err)
			return
		}
	}
	project, dropped, err := h.store.RemoveVenusFile(r.Context(), user.ID, id, fileID)
	if err == nil && dropped {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	h.answerVenus(w, r, project, err)
}

func (h *handler) selectVenusFiles(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		Files []app.VenusSelection `json:"files"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	project, err := h.store.SelectVenusFiles(r.Context(), user.ID, r.PathValue("projectID"), request.Files)
	h.answerVenus(w, r, project, err)
}

func (h *handler) reportVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	query := r.URL.Query()
	id := r.PathValue("projectID")
	var progress struct {
		Sent *int64 `json:"sent"`
	}
	if r.Body != nil && r.Body != http.NoBody && r.ContentLength != 0 {
		if !httpjson.Read(w, r, maxVenusBytes, &progress) {
			return
		}
	}
	var err error
	if query.Has("uploadAttempt") || query.Has("leaving") || progress.Sent != nil {
		attempt, parseErr := strconv.ParseInt(query.Get("uploadAttempt"), 10, 64)
		leaving := query.Get("leaving")
		if parseErr != nil || attempt < 1 || (leaving != "" && leaving != "true" && leaving != "false") {
			h.fail(w, r, domain.ErrInvalid)
			return
		}
		err = h.store.ReportVenusUploadProgress(r.Context(), user.ID, id, attempt, leaving == "true", progress.Sent)
	} else {
		err = h.store.ReportVenus(r.Context(), user.ID, id)
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// generateVenus is 开始生成. A keyed lookup can recover the original
// admission. A new request needs the planning grant registered for it.
func (h *handler) generateVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		RequestKey string `json:"requestKey"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	id := r.PathValue("projectID")
	if r.Header.Get(AssistantHeader) == assistantReplayOnly {
		project, replay, err := h.store.ReplayVenusGenerate(r.Context(), user.ID, id, request.RequestKey)
		if err != nil || replay {
			h.answerVenus(w, r, project, err)
		} else {
			w.WriteHeader(http.StatusPreconditionRequired)
		}
		return
	}
	if !h.notePlanGrant(w, r, user) {
		return
	}
	project, err := h.store.GenerateVenus(r.Context(), user.ID, id, request.RequestKey)
	h.answerVenus(w, r, project, err)
}

func (h *handler) answerVenus(w http.ResponseWriter, r *http.Request, project domain.VenusProject, err error) {
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, project)
}

// addVenusAsset gives a project a video the browser uploaded. Without
// fileId it is the film page's 添加素材 · 本机文件 (M7-4, #880).
func (h *handler) addVenusAsset(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		RequestKey     string `json:"requestKey"`
		AssetID        string `json:"assetId"`
		FileID         string `json:"fileId"`
		TransferSource string `json:"transferSource"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	asset, err := h.store.AddVenusAssetWithTransfer(r.Context(), user.ID, accounts.SessionToken(r.Context()), r.PathValue("projectID"),
		request.RequestKey, request.AssetID, request.FileID, request.TransferSource)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, asset)
}

// venusSongStructure is the film's parts and slots as the song makes them
// (#852): 生成中 draws its empty parts from them.
func (h *handler) venusSongStructure(w http.ResponseWriter, r *http.Request, user accounts.User) {
	structure, err := h.store.VenusSongStructure(r.Context(), user.ID, r.PathValue("projectID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, structure)
}

// venusTimeline is the film as it is (#883); the sample's, the one installed
// (#852 G7).
func (h *handler) venusTimeline(w http.ResponseWriter, r *http.Request, user accounts.User) {
	timeline, err := h.store.VenusTimeline(r.Context(), user.ID, r.PathValue("projectID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, timeline)
}

// exportVenus is 导出 (#886). The sample's film is rendered in advance
// (#852 G7): its export answers the sample, and the page downloads it.
func (h *handler) exportVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	id := r.PathValue("projectID")
	var request struct {
		BaseRevision *int   `json:"baseRevision,omitempty"`
		RequestKey   string `json:"requestKey"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	project, err := h.store.ExportVenusAtRevision(r.Context(), user.ID, id, request.RequestKey, request.BaseRevision)
	if err != nil {
		h.failEdit(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, project)
}

// Only the response header changes. Never use a download name as a path.
func filmDownloadName(requested, fallback string) string {
	name := strings.TrimSpace(requested)
	if name == "" || utf8.RuneCountInString(name) > 128 || !utf8.ValidString(name) || strings.ContainsAny(name, "/\\:*?\"<>|") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		name = fallback
	}
	return name + ".mp4"
}

// venusFilm is the film the last export made, to download as 作品名.mp4
// (#886, M9-1), with Range support; the sample's, the one installed (#852
// G7), as 示例.mp4.
func (h *handler) venusFilm(w http.ResponseWriter, r *http.Request, user accounts.User) {
	film, err := h.store.OpenVenusFilm(r.Context(), user.ID, r.PathValue("projectID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	defer func() { _ = film.File.Close() }()
	info, err := film.File.Stat()
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "video/mp4")
	// The name may be Chinese: FormatMediaType gives it as filename* (RFC
	// 2231), which browsers read.
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filmDownloadName(r.URL.Query().Get("filename"), film.Name)}))
	// Another export puts another film under the same address.
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, "", info.ModTime(), film.File)
}

// retryVenus is 重试 for a failed project (#852): the planning grant the
// Product Service registered is noted first, as generating will need it.
func (h *handler) retryVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	if !h.notePlanGrant(w, r, user) {
		return
	}
	project, err := h.store.RetryVenus(r.Context(), user.ID, r.PathValue("projectID"))
	h.answerVenus(w, r, project, err)
}

func (h *handler) prepareFailedVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	project, err := h.store.PrepareVenus(r.Context(), user.ID, r.PathValue("projectID"))
	h.answerVenus(w, r, project, err)
}

func (h *handler) resumeVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var selection *domain.VenusResumeFiles
	if r.Body != nil && r.Body != http.NoBody && r.ContentLength != 0 {
		selection = new(domain.VenusResumeFiles)
		if !httpjson.Read(w, r, maxVenusListBytes, selection) {
			return
		}
	}
	values := r.URL.Query()
	command := app.VenusResumeRequest{Key: values.Get("requestKey"), Selection: selection}
	if values.Has("uploadAttempt") {
		attempt, err := strconv.ParseInt(values.Get("uploadAttempt"), 10, 64)
		if err != nil || attempt < 0 {
			h.fail(w, r, domain.ErrInvalid)
			return
		}
		command.ExpectedAttempt = &attempt
	}
	if values.Has("sent") {
		sent, err := strconv.ParseInt(values.Get("sent"), 10, 64)
		if err != nil || sent < 0 || command.ExpectedAttempt == nil {
			h.fail(w, r, domain.ErrInvalid)
			return
		}
		command.Sent = &sent
	}
	id := r.PathValue("projectID")
	if project, replay, err := h.store.ReplayVenusResume(r.Context(), user.ID, id, command); err != nil || replay {
		h.answerVenus(w, r, project, err)
		return
	}
	if r.Header.Get(AssistantHeader) == assistantReplayOnly {
		w.WriteHeader(http.StatusPreconditionRequired)
		return
	}
	if !h.notePlanGrant(w, r, user) {
		return
	}
	project, err := h.store.ResumeVenusRequest(r.Context(), user.ID, id, command)
	h.answerVenus(w, r, project, err)
}
