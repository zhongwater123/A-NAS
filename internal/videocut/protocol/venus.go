package protocol

import (
	"net/http"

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
		RequestKey string                  `json:"requestKey"`
		Files      []domain.VenusLocalFile `json:"files"`
	}
	if !httpjson.Read(w, r, maxVenusListBytes, &request) {
		return
	}
	project, created, err := h.store.CreateVenusProject(r.Context(), user.ID, request.RequestKey, request.Files)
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
	project, err := h.store.AddVenusFiles(r.Context(), user.ID, r.PathValue("projectID"), request.Files)
	h.answerVenus(w, r, project, err)
}

// removeVenusFile is 跳过; taking out the last file deletes the project,
// answered 204.
func (h *handler) removeVenusFile(w http.ResponseWriter, r *http.Request, user accounts.User) {
	project, dropped, err := h.store.RemoveVenusFile(r.Context(), user.ID, r.PathValue("projectID"), r.PathValue("fileID"))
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
	if err := h.store.ReportVenus(r.Context(), user.ID, r.PathValue("projectID")); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// generateVenus is 开始生成: the planning grant the Product Service
// registered is noted first, as generating will need it.
func (h *handler) generateVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		RequestKey string `json:"requestKey"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	if !h.notePlanGrant(w, r, user) {
		return
	}
	project, err := h.store.GenerateVenus(r.Context(), user.ID, r.PathValue("projectID"), request.RequestKey)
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
// fileId it is the film page's 添加素材 (M7-4), not served yet.
func (h *handler) addVenusAsset(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		RequestKey string `json:"requestKey"`
		AssetID    string `json:"assetId"`
		FileID     string `json:"fileId"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	if request.FileID == "" {
		notImplemented(w, r, user)
		return
	}
	asset, err := h.store.AddVenusAsset(r.Context(), user.ID, accounts.SessionToken(r.Context()), r.PathValue("projectID"),
		request.RequestKey, request.AssetID, request.FileID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, asset)
}

func (h *handler) resumeVenus(w http.ResponseWriter, r *http.Request, user accounts.User) {
	if !h.notePlanGrant(w, r, user) {
		return
	}
	project, err := h.store.ResumeVenus(r.Context(), user.ID, r.PathValue("projectID"))
	h.answerVenus(w, r, project, err)
}
