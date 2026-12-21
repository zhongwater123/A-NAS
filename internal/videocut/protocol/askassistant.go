package protocol

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"regexp"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The page's sentence where anas-api has the member's planning instance to
// ask it (#887 12e, docs/architecture/venus-assistant.md 决策 2): anas-api
// registers the round with VideoCut, hands the sentence to the member's
// model with the round's token, reads the round after each tool call, and
// ends it with what the model did and when, which gives the reply. VideoCut
// itself never reaches a member's instance.

// AskRoute is the page's sentence (askVideoCutAssistant), which anas-api
// answers itself when it can ask the member's planning instance.
var AskRoute = apiroute.Endpoint{Method: http.MethodPost, Pattern: PathPrefix + "/projects/{projectID}/assistant"}

// AssistantTurn is how the member's model took a sentence: when the
// instance was reached and the prompt handed to it, and whether the model
// finished or why it could not be used (a reason of end-round.json).
type AssistantTurn struct {
	Connected, Submitted *time.Time
	Finished             bool
	Reason               string
}

// AssistantAsker hands a sentence, text, to the planning instance of
// account, the member signed in on the context's session, in the prompt of
// the round of token (domain.FillAssistantPrompt), as a turn of the
// conversation of project's film page opening conversation (决策 9; none: a
// conversation of its own), and waits for its model: until its turn ends or
// settled reports the round has its reply.
//
// Warm connects to the member's instance ahead, in the background, for the
// opening's sentences to come; Leave removes the conversation of the
// opening, when the page leaves the film page.
type AssistantAsker interface {
	Ask(ctx context.Context, account, project, conversation, token, text string, settled func(context.Context) (bool, error)) AssistantTurn
	Warm(ctx context.Context, account, project, conversation string)
	Leave(ctx context.Context, account, project, conversation string)
}

// WarmRoute is the page opening the film page, or about to ask
// (warmVideoCutAssistantConversation), which anas-api answers itself when it
// keeps the openings' conversations.
var WarmRoute = apiroute.Endpoint{Method: http.MethodPut, Pattern: PathPrefix + "/projects/{projectID}/assistant/conversations/{conversationID}"}

// WarmAssistant connects to the member's planning instance ahead for the
// opening, once VideoCut, on next, has checked the name: answered at once,
// the connecting going on in the background.
func WarmAssistant(asker AssistantAsker, next http.Handler) apiroute.Handler {
	return afterConversationChecked(next, asker.Warm)
}

// LeaveRoute is the page leaving the film page
// (deleteVideoCutAssistantConversation), which anas-api answers itself when
// it keeps the openings' conversations.
var LeaveRoute = apiroute.Endpoint{Method: http.MethodDelete, Pattern: PathPrefix + "/projects/{projectID}/assistant/conversations/{conversationID}"}

// LeaveAssistant removes the conversation of the opening the page left,
// once VideoCut, on next, has checked the project and the name.
func LeaveAssistant(asker AssistantAsker, next http.Handler) apiroute.Handler {
	return afterConversationChecked(next, asker.Leave)
}

// afterConversationChecked answers what VideoCut, on next, answers of an
// opening's conversation, and does then to it once VideoCut took it (204).
func afterConversationChecked(next http.Handler, then func(ctx context.Context, account, project, conversation string)) apiroute.Handler {
	return func(w http.ResponseWriter, r *http.Request, session accounts.Session) {
		ctx := accounts.WithUser(r.Context(), session.User)
		answer := &bufferedResponse{header: http.Header{}, status: http.StatusOK}
		next.ServeHTTP(answer, r.WithContext(ctx))
		if answer.status == http.StatusNoContent {
			then(ctx, session.User.Username, r.PathValue("projectID"), r.PathValue("conversationID"))
		}
		answer.writeTo(w)
	}
}

// conversationPattern is what an opening's conversation, which the page
// names, looks like.
var conversationPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// AssistantVersions are what a round is asked with, as its record keeps it.
var AssistantVersions = map[string]string{"prompt": domain.AssistantPromptVersion, "instance": "plan"}

// AskAssistant answers the page's sentence by asking the member's model
// through asker, with VideoCut's internal operations on next (the VideoCut
// API). The round is ended whatever happens, so that it is kept; a round
// without a reply answers 503 assistant_unavailable.
func AskAssistant(asker AssistantAsker, next http.Handler, logger *slog.Logger) apiroute.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	return func(w http.ResponseWriter, r *http.Request, session accounts.Session) {
		ctx := accounts.WithUser(r.Context(), session.User)
		var request askRequest
		if !httpjson.Read(w, r, maxAssistantRequest, &request) {
			return
		}
		if request.Conversation != "" && !conversationPattern.MatchString(request.Conversation) {
			httpjson.WriteError(w, http.StatusBadRequest, "validation_failed", "the request is not valid")
			return
		}
		// A keyword search belongs to VideoCut. Pass on only the validated
		// body and the signed-in user, as when no model is attached.
		if request.DistinctAssets {
			body, err := json.Marshal(request)
			if err != nil {
				httpjson.WriteError(w, http.StatusInternalServerError, "internal", "cannot encode search")
				return
			}
			forward := r.WithContext(ctx)
			forward.Body = io.NopCloser(bytes.NewReader(body))
			forward.ContentLength = int64(len(body))
			next.ServeHTTP(w, forward)
			return
		}
		status, body := internalCall(ctx, next, "/assistant/rounds",
			RegisterRoundRequest{ProjectID: r.PathValue("projectID"), Text: request.Text, Slot: request.Slot, Versions: AssistantVersions})
		if status != http.StatusCreated {
			relay(w, status, body)
			return
		}
		var round app.AssistantRound
		if err := json.Unmarshal(body, &round); err != nil || round.Token == "" {
			logger.ErrorContext(ctx, "VideoCut registered a round it did not describe", "error", err)
			httpjson.WriteError(w, http.StatusBadGateway, Unavailable, "VideoCut answered unexpectedly")
			return
		}
		settled := func(ctx context.Context) (bool, error) {
			status, body := internalCall(ctx, next, "/assistant/rounds/reply", RoundReplyRequest{Token: round.Token})
			if status != http.StatusOK {
				return false, fmt.Errorf("reading the round answered %d", status)
			}
			var state app.AssistantRoundState
			if err := json.Unmarshal(body, &state); err != nil {
				return false, err
			}
			return state.Ended && state.Reply != nil, nil
		}
		turn := asker.Ask(ctx, session.User.Username, r.PathValue("projectID"), request.Conversation, round.Token, request.Text, settled)
		end := EndRoundRequest{Token: round.Token, Outcome: "finished", Timings: app.AssistantClientTimes{Connected: turn.Connected, Submitted: turn.Submitted}}
		if !turn.Finished {
			end.Outcome, end.Reason = "unavailable", turn.Reason
		}
		// The page may have given up; the round is kept all the same.
		status, body = internalCall(context.WithoutCancel(ctx), next, "/assistant/rounds/end", end)
		if status != http.StatusOK {
			logger.ErrorContext(ctx, "VideoCut did not end the round", "status", status)
			relay(w, status, body)
			return
		}
		var ended app.AssistantEnded
		if err := json.Unmarshal(body, &ended); err != nil {
			logger.ErrorContext(ctx, "VideoCut ended the round undescribed", "error", err)
			httpjson.WriteError(w, http.StatusBadGateway, Unavailable, "VideoCut answered unexpectedly")
			return
		}
		if ended.Reply == nil {
			httpjson.WriteError(w, http.StatusServiceUnavailable, AssistantUnavailable, "the assistant's model is not available right now")
			return
		}
		httpjson.Write(w, http.StatusOK, ended.Reply)
	}
}

// ConversationRecords keeps in VideoCut which conversation of the member's
// instance each opening of theirs has (决策 9), through VideoCut's internal
// operations on VideoCut, for the member on the context.
type ConversationRecords struct{ VideoCut http.Handler }

// Keep notes that the opening conversation of project has the stored
// conversation, used now.
func (r ConversationRecords) Keep(ctx context.Context, project, conversation, stored string) error {
	status, _ := internalCall(ctx, r.VideoCut, "/assistant/conversations",
		KeepConversationRequest{ProjectID: project, ConversationID: conversation, StoredSessionID: stored})
	if status != http.StatusNoContent {
		return fmt.Errorf("keeping an opening's conversation answered %d", status)
	}
	return nil
}

// List lists the member's openings' conversations, least recently used first.
func (r ConversationRecords) List(ctx context.Context) ([]app.AssistantConversation, error) {
	status, body := internalCall(ctx, r.VideoCut, "/assistant/conversations/list", struct{}{})
	if status != http.StatusOK {
		return nil, fmt.Errorf("listing the openings' conversations answered %d", status)
	}
	var list ConversationList
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, err
	}
	return list.Items, nil
}

// Forget forgets the opening whose stored conversation was removed.
func (r ConversationRecords) Forget(ctx context.Context, stored string) error {
	status, _ := internalCall(ctx, r.VideoCut, "/assistant/conversations/forget", ForgetConversationRequest{StoredSessionID: stored})
	if status != http.StatusNoContent {
		return fmt.Errorf("forgetting an opening's conversation answered %d", status)
	}
	return nil
}

// Left notes that the page left the opening whose stored conversation could
// not be removed then.
func (r ConversationRecords) Left(ctx context.Context, stored string) error {
	status, _ := internalCall(ctx, r.VideoCut, "/assistant/conversations/left", ForgetConversationRequest{StoredSessionID: stored})
	if status != http.StatusNoContent {
		return fmt.Errorf("noting an opening left answered %d", status)
	}
	return nil
}

// internalCall makes one of VideoCut's internal operations on next, as the
// member on ctx, and returns its status and body.
func internalCall(ctx context.Context, next http.Handler, path string, request any) (int, []byte) {
	encoded, err := json.Marshal(request)
	if err != nil {
		return http.StatusInternalServerError, nil
	}
	call, err := http.NewRequestWithContext(ctx, http.MethodPost, InternalPrefix+path, bytes.NewReader(encoded))
	if err != nil {
		return http.StatusInternalServerError, nil
	}
	call.Header.Set("Content-Type", "application/json")
	answer := &bufferedResponse{header: http.Header{}, status: http.StatusOK}
	next.ServeHTTP(answer, call)
	return answer.status, answer.body.Bytes()
}

// relay writes VideoCut's answer as it was.
func relay(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// bufferedResponse keeps an internal operation's answer.
type bufferedResponse struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (b *bufferedResponse) Header() http.Header         { return b.header }
func (b *bufferedResponse) WriteHeader(status int)      { b.status = status }
func (b *bufferedResponse) Write(p []byte) (int, error) { return b.body.Write(p) }

// writeTo passes the kept answer on as it was.
func (b *bufferedResponse) writeTo(w http.ResponseWriter) {
	maps.Copy(w.Header(), b.header)
	w.WriteHeader(b.status)
	_, _ = w.Write(b.body.Bytes())
}
