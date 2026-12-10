package protocol

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// A planning grant (docs/architecture/videocut-center.md, 规划授权): the
// requests that may lead to planning register one for the member, behind
// their session, before the Product Service forwards them; VideoCut
// is told by AssistantHeader whether VNAS can plan.

// AssistantHeader tells VideoCut that the Product Service
// registered a planning grant for the member behind this request ("on"), or
// that they have no VNAS to plan with ("off"). Only RegisterPlan sets it: the
// proxy to the VideoCut service drops every X-A-NAS- header a browser sent
// and adds this one from the request's context (serviceproxy).
const AssistantHeader = "X-A-NAS-Assistant"

// A keyed request can look up an admission without registering a grant.
const assistantReplayOnly = "upload-replay"

// PlanningRoutes are the requests that register a planning grant.
var PlanningRoutes = []apiroute.Endpoint{
	{Method: http.MethodPost, Pattern: PathPrefix + "/projects/{projectID}/generate"},
	// Going on with an interrupted upload leads to generating, maybe after
	// the grant generating registered has run out.
	{Method: http.MethodPost, Pattern: PathPrefix + "/projects/{projectID}/resume"},
	{Method: http.MethodPost, Pattern: PathPrefix + "/projects/{projectID}/retry"},
}

// ProductEndpoints are the endpoints the Product Service forwards as they
// are: all but the planning routes.
func ProductEndpoints() []apiroute.Endpoint {
	return slices.DeleteFunc(Endpoints(), func(e apiroute.Endpoint) bool { return slices.Contains(PlanningRoutes, e) })
}

// PlanRegistrar registers a planning grant for the member signed in on the
// context's session: the File Broker's assistant_plan.
type PlanRegistrar interface {
	RegisterAssistantPlan(ctx context.Context) (string, error)
}

// RegisterPlan registers a planning grant before forwarding to next, and
// says so with AssistantHeader. A device or member without VNAS goes on
// without one; a broker that cannot register answers 503, forwarding
// nothing.
func RegisterPlan(registrar PlanRegistrar, next http.Handler, logger *slog.Logger) apiroute.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	return func(w http.ResponseWriter, r *http.Request, session accounts.Session) {
		ctx := accounts.WithUser(r.Context(), session.User)
		r = r.WithContext(ctx)
		mayReplay := strings.HasSuffix(r.URL.Path, "/generate") ||
			strings.HasSuffix(r.URL.Path, "/resume") && r.URL.Query().Get("requestKey") != ""
		if mayReplay && serveUploadReplay(w, r, next) {
			return
		}
		on := "off"
		if registrar != nil {
			// The route puts the session's token on the request's context;
			// a resolved Session does not carry it.
			plan, err := registrar.RegisterAssistantPlan(r.Context())
			if err != nil {
				logger.WarnContext(r.Context(), "planning grant not registered", "error", err)
				writePlanUnavailable(w)
				return
			}
			if plan == wire.PlanRegistered {
				on = "on"
			}
		}
		next.ServeHTTP(w, r.WithContext(serviceproxy.WithInternalHeader(ctx, AssistantHeader, on)))
	}
}

// Serve an admitted key without consulting the broker. VideoCut signals an
// unrecorded key with an internal precondition response, allowing the same
// request to proceed through the normal planning grant registration.
func serveUploadReplay(w http.ResponseWriter, r *http.Request, next http.Handler) bool {
	probe := r.WithContext(serviceproxy.WithInternalHeader(r.Context(), AssistantHeader, assistantReplayOnly))
	if r.Body != nil && r.Body != http.NoBody {
		defer r.Body.Close()
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxVenusListBytes))
		if err != nil {
			httpjson.WriteDecodeError(w, httpjson.BodyError(err), "invalid_request", "request body is invalid")
			return true
		}
		probe.Body = io.NopCloser(bytes.NewReader(body))
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	answer := &bufferedResponse{header: http.Header{}, status: http.StatusOK}
	next.ServeHTTP(answer, probe)
	if answer.status == http.StatusPreconditionRequired {
		return false
	}
	maps.Copy(w.Header(), answer.header)
	w.WriteHeader(answer.status)
	_, _ = w.Write(answer.body.Bytes())
	return true
}

func writePlanUnavailable(w http.ResponseWriter) {
	httpjson.WriteError(w, http.StatusServiceUnavailable, "assistant_unavailable", "VNAS cannot take the plan right now; try again later")
}
