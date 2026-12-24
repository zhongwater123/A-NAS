package httpapi

import (
	"net/http"
	"strconv"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/familyapi"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/webentry"
)

// guardDevice lets an e-ink screen read its picture with its device token
// (docs/specs/eink-screens.md). A screen sends no cookie and no Origin; a
// request with an Origin header came from a browser and is refused. The
// token travels to the family service as an internal header, and the family
// service, which keeps the screens, decides whether it belongs to one. A
// client that keeps presenting tokens the family service refuses waits as one
// that keeps failing to sign in does, in the account service's count. When
// the NAS needs an administrator, the family service is told so too, and
// writes it on every picture (docs/specs/eink-screens-second-batch.md, “NAS
// 健康一行”).
func (h *productHandler) guardDevice(route apiroute.Route) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" {
			httpjson.WriteError(w, http.StatusForbidden, "forbidden", "e-ink screens are not called from a browser")
			return
		}
		// Screens hang in the home; the internet entry never serves them (ADR 0042).
		if _, internet := webentry.Internet(r); internet {
			httpjson.WriteError(w, http.StatusForbidden, "forbidden", "e-ink screens are served on the home network only")
			return
		}
		if h.Accounts == nil {
			httpjson.WriteError(w, http.StatusServiceUnavailable, "accounts_unavailable", "account service is unavailable")
			return
		}
		origin := withClientOrigin(r)
		if wait := h.Accounts.DeviceTokenWait(origin); wait > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int((wait+time.Second-1)/time.Second)))
			httpjson.WriteError(w, http.StatusTooManyRequests, "too_many_attempts", "too many invalid device tokens from this client; try again later")
			return
		}
		token, ok := bearerToken(r)
		if !ok {
			httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "a device token is required")
			return
		}
		recorder := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		ctx := serviceproxy.WithInternalHeader(r.Context(), serviceproxy.DeviceTokenHeader, token)
		// The offline bar says nothing of the NAS, so its fetch skips the read.
		if h.attention != nil && route.Pattern != familyapi.BarPath && h.attention(r.Context()) {
			ctx = serviceproxy.WithInternalHeader(ctx, serviceproxy.HostAttentionHeader, "1")
		}
		route.Handler(recorder, r.WithContext(ctx), accounts.Session{})
		switch {
		case recorder.status == http.StatusUnauthorized:
			h.Accounts.DeviceTokenRefused(origin)
		case recorder.status < http.StatusBadRequest:
			h.Accounts.DeviceTokenAccepted(origin)
		}
	}
}

// statusRecorder remembers the status a handler answered with.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(status int) {
	s.status = status
	s.ResponseWriter.WriteHeader(status)
}

func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }
