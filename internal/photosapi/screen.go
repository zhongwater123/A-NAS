package photosapi

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// ScreenMemoryPath answers what the e-ink screens show of the memories
// (docs/architecture/photo-memories.md#出口). Only the family service asks,
// for a screen, without a session: the photo service lets the question
// through by the asking process alone (photoservice), and answers by its
// own Policy for the public screens. Like LookupPath it lies outside
// PathPrefix, so browsers never reach it.
const ScreenMemoryPath = "/internal/photos/screen-memory"

// ScreenMemoryResponse is the screens' memory, null when there is none.
type ScreenMemoryResponse struct {
	Memory *photos.ScreenMemory `json:"memory"`
}

// ScreenMemory answers ScreenMemoryPath with the store open now; with none,
// the photo library is unavailable.
func ScreenMemory(service func() *photos.Service, logger *slog.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			httpjson.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET is served here")
			return
		}
		current := service()
		if current == nil {
			httpjson.WriteError(w, http.StatusServiceUnavailable, "photos_unavailable", "the photo library is not available on this device")
			return
		}
		memory, err := current.ScreenMemory(r.Context())
		if err != nil {
			logger.ErrorContext(r.Context(), "the screens' memory failed", "error", err)
			httpjson.WriteError(w, http.StatusInternalServerError, "internal_error", "the screens' memory could not be read")
			return
		}
		httpjson.Write(w, http.StatusOK, ScreenMemoryResponse{Memory: memory})
	})
}

// DecodeScreenMemory reads a ScreenMemoryPath response.
func DecodeScreenMemory(body io.Reader) (*photos.ScreenMemory, error) {
	var response ScreenMemoryResponse
	if err := json.NewDecoder(io.LimitReader(body, 8<<20)).Decode(&response); err != nil {
		return nil, err
	}
	return response.Memory, nil
}
