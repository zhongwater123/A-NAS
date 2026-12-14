package photosapi

import (
	"net/http"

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
}

func (h *handler) listMemories(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	memories, err := h.service.Memories(r.Context(), principal, r.URL.Query().Get("viewing"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, itemsResponse[photos.Memory]{Items: memories})
}

func (h *handler) getMemory(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	memory, err := h.service.Memory(r.Context(), principal, r.PathValue("libraryID"), r.PathValue("storyKey"))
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
