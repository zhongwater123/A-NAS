package photosapi

import (
	"net/http"
	"slices"
	"strconv"

	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// The memories (docs/architecture/photo-memories.md#接口): today's memories
// of the libraries a member reads, one memory's photos, what the member does
// with them, and undoing the member's decisions. Each is filtered for the
// caller on every read; scores and vectors never leave the photo service.

type memoryActionRequest struct {
	Kind    string `json:"kind"`
	AssetID string `json:"assetId"`
}

type memoryActionResponse struct {
	Preference *photos.MemoryPreference `json:"preference,omitempty"`
}

type memoryAlbumRequest struct {
	Name string `json:"name"`
}

func (h *handler) memoryRoutes() {
	p := PathPrefix
	h.mux.HandleFunc("GET "+p+"/memories", h.listMemories)
	h.mux.HandleFunc("GET "+p+"/libraries/{libraryID}/memories/{storyKey}", h.getMemory)
	h.mux.HandleFunc("POST "+p+"/libraries/{libraryID}/memories/{storyKey}/actions", h.memoryAction)
	h.mux.HandleFunc("POST "+p+"/libraries/{libraryID}/memories/{storyKey}/album", h.memoryAlbum)
	h.mux.HandleFunc("DELETE "+p+"/memory-preferences/{preferenceID}", h.deleteMemoryPreference)
	h.mux.HandleFunc("GET "+p+"/memories/reminder", h.memoryReminder)
	h.mux.HandleFunc("GET "+p+"/memories/years/{year}", h.yearMemories)
	h.mux.HandleFunc("GET "+p+"/memory-settings", h.memorySettings)
	h.mux.HandleFunc("PUT "+p+"/memory-settings", h.setMemorySettings)
}

// listSurfaces and detailSurfaces are the surfaces a member's browser asks
// for: the app and the companion lists, and one memory for the app, the
// companion or a film. The reminder and the year have their own routes;
// the e-ink screens have no member's session.
var (
	listSurfaces   = []photos.MemorySurface{photos.SurfaceApp, photos.SurfaceCompanion}
	detailSurfaces = []photos.MemorySurface{photos.SurfaceApp, photos.SurfaceCompanion, photos.SurfaceVideo}
)

// surfaceOf is the surface a request asks for, the app without one.
func surfaceOf(r *http.Request, allowed []photos.MemorySurface) (photos.MemorySurface, error) {
	surface := photos.MemorySurface(r.URL.Query().Get("surface"))
	if surface == "" {
		return photos.SurfaceApp, nil
	}
	if !slices.Contains(allowed, surface) {
		return "", photos.ErrInvalidMemorySurface
	}
	return surface, nil
}

type memoryReminderResponse struct {
	Memory *photos.Memory `json:"memory"`
}

func (h *handler) memoryReminder(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	memory, err := h.service.MemoryReminder(r.Context(), principal)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, memoryReminderResponse{Memory: memory})
}

func (h *handler) yearMemories(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	year, err := strconv.Atoi(r.PathValue("year"))
	if err != nil || year < 1970 || year > 9999 {
		httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", "year is a year, such as 2026")
		return
	}
	memories, err := h.service.YearMemories(r.Context(), principal, year)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, itemsResponse[photos.Memory]{Items: memories})
}

func (h *handler) memorySettings(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	settings, err := h.service.MemorySettingsOf(r.Context(), principal)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, settings)
}

type memorySettingsRequest struct {
	Reminders *bool `json:"reminders"`
}

func (h *handler) setMemorySettings(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	var request memorySettingsRequest
	if !decodeJSON(w, r, &request) {
		return
	}
	if request.Reminders == nil {
		httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", "say whether you get the memories' reminder")
		return
	}
	settings, err := h.service.SetMemorySettings(r.Context(), principal, photos.MemorySettings{Reminders: *request.Reminders})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, settings)
}

func (h *handler) listMemories(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	surface, err := surfaceOf(r, listSurfaces)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	memories, err := h.service.SurfaceMemories(r.Context(), principal, r.URL.Query().Get("viewing"), surface)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, itemsResponse[photos.Memory]{Items: memories})
}

func (h *handler) getMemory(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	surface, err := surfaceOf(r, detailSurfaces)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	memory, err := h.service.SurfaceMemory(r.Context(), principal, r.PathValue("libraryID"), r.PathValue("storyKey"), surface)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, memory)
}

func (h *handler) memoryAction(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	var request memoryActionRequest
	if !decodeJSON(w, r, &request) {
		return
	}
	preference, err := h.service.RecordMemoryAction(r.Context(), principal, r.PathValue("libraryID"), r.PathValue("storyKey"),
		photos.MemoryAction{Kind: request.Kind, AssetID: request.AssetID})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, memoryActionResponse{Preference: preference})
}

func (h *handler) memoryAlbum(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	var request memoryAlbumRequest
	if !decodeJSON(w, r, &request) {
		return
	}
	album, err := h.service.SaveMemoryAsAlbum(r.Context(), principal, r.PathValue("libraryID"), r.PathValue("storyKey"),
		request.Name)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusCreated, album)
}

func (h *handler) deleteMemoryPreference(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	if err := h.service.DeleteMemoryPreference(r.Context(), principal, r.PathValue("preferenceID")); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
