package protocol

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

func newAssistantAPI(t *testing.T) (*app.Store, http.Handler, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "videocut")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	store, err := app.Open(context.Background(), root, app.Options{Grants: noGrants{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, New(store, testLogger()), root
}

func sendAs(t *testing.T, api http.Handler, user, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request = request.WithContext(accounts.WithUser(request.Context(), accounts.User{ID: user, Username: strings.TrimPrefix(user, "user:")}))
	recorder := httptest.NewRecorder()
	api.ServeHTTP(recorder, request)
	return recorder
}

func errorCode(t *testing.T, recorder *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(recorder.Body.Bytes(), &body)
	return body.Error.Code
}

func readAssistantSample(t *testing.T, name string, into any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "domain", "testdata", "assistant", name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// replace puts the round's token and message id in place of the samples'
// placeholders, anywhere in a JSON value.
func replace(value any, token, messageID string) any {
	switch v := value.(type) {
	case string:
		return strings.NewReplacer("$token", token, "$messageId", messageID).Replace(v)
	case map[string]any:
		out := map[string]any{}
		for key, inner := range v {
			out[key] = replace(inner, token, messageID)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, inner := range v {
			out[i] = replace(inner, token, messageID)
		}
		return out
	}
	return value
}

func encode(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

// The rounds' operations are anas-api's alone: on VideoCut's socket, never
// among the operations the Product Service forwards from a browser.
func TestTheRoundsAreNoOperationTheBrowserReaches(t *testing.T) {
	for _, endpoint := range Endpoints() {
		if strings.HasPrefix(endpoint.Pattern, InternalPrefix) {
			t.Fatalf("%v is among the endpoints", endpoint)
		}
	}
	_, api, _ := newAssistantAPI(t)
	for pattern := range (&handler{}).internalRoutes() {
		method, path, _ := strings.Cut(pattern, " ")
		if slices.Contains(ProductEndpoints(), apiroute.Endpoint{Method: method, Pattern: PathPrefix + path}) {
			t.Fatalf("%s is forwarded", pattern)
		}
		// Served on VideoCut's socket: a body it cannot take is refused, not
		// unknown.
		if got := sendAs(t, api, "user:alice", method, InternalPrefix+path, `{"unknown":1}`); got.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d %s", pattern, got.Code, got.Body)
		}
	}
	if got := sendAs(t, api, "user:alice", http.MethodPost, InternalPrefix+"/assistant/nothing", `{}`); got.Code != http.StatusNotFound {
		t.Fatalf("an internal path that is not one = %d", got.Code)
	}
}

// Registering a round answers as the sample anas-api's tests read says
// (domain/testdata/assistant/register-round.json).
func TestRegisteringARoundAnswersAsTheSharedSampleSays(t *testing.T) {
	var sample struct {
		Path     string            `json:"path"`
		Formats  map[string]string `json:"formats"`
		Request  map[string]any    `json:"request"`
		Response struct {
			Status int            `json:"status"`
			Body   map[string]any `json:"body"`
		} `json:"response"`
		Refusals []struct {
			Why     string         `json:"why"`
			Request map[string]any `json:"request"`
			Status  int            `json:"status"`
			Code    string         `json:"code"`
		} `json:"refusals"`
	}
	readAssistantSample(t, "register-round.json", &sample)
	_, api, root := newAssistantAPI(t)
	// The sample's slot is checked against its installed timeline (#852 G7).
	if err := app.WriteDemoSample(filepath.Join(root, app.SampleDir)); err != nil {
		t.Fatal(err)
	}
	method, path, _ := strings.Cut(sample.Path, " ")
	got := sendAs(t, api, "user:alice", method, path, encode(t, sample.Request))
	var body map[string]any
	if got.Code != sample.Response.Status || json.Unmarshal(got.Body.Bytes(), &body) != nil {
		t.Fatalf("%s = %d %s", sample.Path, got.Code, got.Body)
	}
	if !slices.Equal(slices.Sorted(maps.Keys(body)), slices.Sorted(maps.Keys(sample.Response.Body))) {
		t.Fatalf("answered %v, the sample says %v", body, sample.Response.Body)
	}
	for field, pattern := range map[string]string{"token": sample.Formats["token"], "messageId": sample.Formats["messageId"]} {
		for _, value := range []any{body[field], sample.Response.Body[field]} {
			if text, _ := value.(string); !regexp.MustCompile(pattern).MatchString(text) {
				t.Errorf("%s %q is not %s", field, text, pattern)
			}
		}
	}
	versions, _ := sample.Request["versions"].(map[string]any)
	for key := range versions {
		if !regexp.MustCompile(sample.Formats["versionKey"]).MatchString(key) {
			t.Errorf("version key %q", key)
		}
	}
	for _, refusal := range sample.Refusals {
		got := sendAs(t, api, "user:alice", method, path, encode(t, refusal.Request))
		if got.Code != refusal.Status || errorCode(t, got) != refusal.Code {
			t.Errorf("%s: %d %s, want %d %s", refusal.Why, got.Code, got.Body, refusal.Status, refusal.Code)
		}
	}
}

// Ending a round answers, and keeps, what the sample anas-api's tests read
// says (domain/testdata/assistant/end-round.json, A13).
func TestEndingARoundAnswersAsTheSharedSampleSays(t *testing.T) {
	var sample struct {
		Path    string   `json:"path"`
		Reasons []string `json:"reasons"`
		Cases   []struct {
			Why   string `json:"why"`
			Calls []struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"calls"`
			Request  map[string]any `json:"request"`
			Response struct {
				Status int `json:"status"`
				Body   any `json:"body"`
			} `json:"response"`
			Archive struct {
				Intent      string           `json:"intent"`
				Error       string           `json:"error"`
				Unavailable string           `json:"unavailable"`
				Timings     map[string]int64 `json:"timings"`
			} `json:"archive"`
		} `json:"cases"`
		Refusals []struct {
			Why     string         `json:"why"`
			Request map[string]any `json:"request"`
			Status  int            `json:"status"`
			Code    string         `json:"code"`
		} `json:"refusals"`
	}
	readAssistantSample(t, "end-round.json", &sample)
	store, api, root := newAssistantAPI(t)
	database, err := sqlitedb.Open(filepath.Join(root, db.DatabaseName), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	method, path, _ := strings.Cut(sample.Path, " ")
	register := func() app.AssistantRound {
		got := sendAs(t, api, "user:alice", http.MethodPost, InternalPrefix+"/assistant/rounds", `{"projectId":"sample","text":"撤销"}`)
		var round app.AssistantRound
		if got.Code != http.StatusCreated || json.Unmarshal(got.Body.Bytes(), &round) != nil {
			t.Fatalf("registering = %d %s", got.Code, got.Body)
		}
		return round
	}
	for _, c := range sample.Cases {
		round := register()
		for _, call := range c.Calls {
			arguments := encode(t, replace(call.Arguments, round.Token, round.MessageID))
			if _, err := store.CallAssistantTool(t.Context(), "user:alice", call.Name, json.RawMessage(arguments)); err != nil {
				t.Fatal(err)
			}
		}
		request := atRegistration(t, database, round.MessageID, replace(c.Request, round.Token, round.MessageID))
		got := sendAs(t, api, "user:alice", method, path, encode(t, request))
		var body any
		if got.Code != c.Response.Status || json.Unmarshal(got.Body.Bytes(), &body) != nil ||
			encode(t, body) != encode(t, replace(c.Response.Body, round.Token, round.MessageID)) {
			t.Errorf("%s: %d %s, want %d %v", c.Why, got.Code, got.Body, c.Response.Status, c.Response.Body)
			continue
		}
		var intent, problem, unavailable, timings string
		if err := database.QueryRowContext(t.Context(), "SELECT intent, error, unavailable_reason, timings_json FROM assistant_messages WHERE id = ?", round.MessageID).
			Scan(&intent, &problem, &unavailable, &timings); err != nil {
			t.Fatal(err)
		}
		if intent != c.Archive.Intent || problem != c.Archive.Error || unavailable != c.Archive.Unavailable {
			t.Errorf("%s: kept %q %q %q, want %+v", c.Why, intent, problem, unavailable, c.Archive)
		}
		var kept map[string]int64
		if err := json.Unmarshal([]byte(timings), &kept); err != nil {
			t.Fatal(err)
		}
		if _, ended := kept["ended"]; !ended {
			t.Errorf("%s: timings %s without the end", c.Why, timings)
		}
		for key, want := range c.Archive.Timings {
			if got, ok := kept[key]; !ok || got != want {
				t.Errorf("%s: timings %s, want %s %d", c.Why, timings, key, want)
			}
		}
	}
	for _, reason := range sample.Reasons {
		round := register()
		if got := sendAs(t, api, "user:alice", method, path, encode(t, map[string]any{"token": round.Token, "outcome": "unavailable", "reason": reason})); got.Code != http.StatusOK {
			t.Errorf("reason %s: %d %s", reason, got.Code, got.Body)
		}
	}
	round := register()
	for _, refusal := range sample.Refusals {
		request := atRegistration(t, database, round.MessageID, replace(refusal.Request, round.Token, round.MessageID))
		got := sendAs(t, api, "user:alice", method, path, encode(t, request))
		if got.Code != refusal.Status || errorCode(t, got) != refusal.Code {
			t.Errorf("%s: %d %s, want %d %s", refusal.Why, got.Code, got.Body, refusal.Status, refusal.Code)
		}
	}
	// Another member's round is not theirs to end.
	if got := sendAs(t, api, "user:bob", method, path, encode(t, map[string]any{"token": round.Token, "outcome": "finished"})); got.Code != http.StatusNotFound {
		t.Fatalf("bob ending alice's round = %d", got.Code)
	}
}

// atRegistration puts, for the samples' "$registered+<duration>", the
// moment round messageID was registered plus that long, RFC 3339.
func atRegistration(t *testing.T, database *sql.DB, messageID string, value any) any {
	t.Helper()
	switch v := value.(type) {
	case string:
		after, ok := strings.CutPrefix(v, "$registered+")
		if !ok {
			return v
		}
		var created string
		if err := database.QueryRowContext(t.Context(), "SELECT created_at FROM assistant_messages WHERE id = ?", messageID).Scan(&created); err != nil {
			t.Fatal(err)
		}
		at, err := time.Parse(time.RFC3339Nano, created)
		if err != nil {
			t.Fatal(err)
		}
		d, err := time.ParseDuration(after)
		if err != nil {
			t.Fatal(err)
		}
		return at.Add(d).Format(time.RFC3339Nano)
	case map[string]any:
		out := map[string]any{}
		for key, inner := range v {
			out[key] = atRegistration(t, database, messageID, inner)
		}
		return out
	}
	return value
}

// Reading a round as it stands answers as the sample anas-api's tests read
// says (domain/testdata/assistant/round-reply.json), and changes nothing.
func TestReadingARoundAnswersAsTheSharedSampleSays(t *testing.T) {
	var sample struct {
		Path  string `json:"path"`
		Cases []struct {
			Why   string `json:"why"`
			Calls []struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"calls"`
			Request  map[string]any `json:"request"`
			Response struct {
				Status int `json:"status"`
				Body   any `json:"body"`
			} `json:"response"`
		} `json:"cases"`
		Refusals []struct {
			Why     string         `json:"why"`
			Request map[string]any `json:"request"`
			Status  int            `json:"status"`
			Code    string         `json:"code"`
		} `json:"refusals"`
	}
	readAssistantSample(t, "round-reply.json", &sample)
	store, api, _ := newAssistantAPI(t)
	method, path, _ := strings.Cut(sample.Path, " ")
	for _, c := range sample.Cases {
		got := sendAs(t, api, "user:alice", http.MethodPost, InternalPrefix+"/assistant/rounds", `{"projectId":"sample","text":"撤销"}`)
		var round app.AssistantRound
		if got.Code != http.StatusCreated || json.Unmarshal(got.Body.Bytes(), &round) != nil {
			t.Fatalf("registering = %d %s", got.Code, got.Body)
		}
		for _, call := range c.Calls {
			arguments := encode(t, replace(call.Arguments, round.Token, round.MessageID))
			if _, err := store.CallAssistantTool(t.Context(), "user:alice", call.Name, json.RawMessage(arguments)); err != nil {
				t.Fatal(err)
			}
		}
		want := encode(t, replace(c.Response.Body, round.Token, round.MessageID))
		for range 2 {
			got := sendAs(t, api, "user:alice", method, path, encode(t, replace(c.Request, round.Token, round.MessageID)))
			var body any
			if got.Code != c.Response.Status || json.Unmarshal(got.Body.Bytes(), &body) != nil || encode(t, body) != want {
				t.Errorf("%s: %d %s, want %d %s", c.Why, got.Code, got.Body, c.Response.Status, want)
			}
		}
		// Another member's round is not theirs to read.
		if got := sendAs(t, api, "user:bob", method, path, encode(t, map[string]any{"token": round.Token})); got.Code != http.StatusNotFound {
			t.Errorf("%s: bob reading alice's round = %d", c.Why, got.Code)
		}
	}
	for _, refusal := range sample.Refusals {
		got := sendAs(t, api, "user:alice", method, path, encode(t, refusal.Request))
		if got.Code != refusal.Status || errorCode(t, got) != refusal.Code {
			t.Errorf("%s: %d %s, want %d %s", refusal.Why, got.Code, got.Body, refusal.Status, refusal.Code)
		}
	}
}

// Until the model is connected (12e) the page's sentence answers 503
// assistant_unavailable, which the page already says as 这次没查到; searching
// does not work yet.
func TestThePagesSentenceIsUnavailableUntilTheModelIsConnected(t *testing.T) {
	_, api, _ := newAssistantAPI(t)
	got := sendAs(t, api, "user:alice", http.MethodPost, PathPrefix+"/projects/sample/assistant", `{"text":"找一段有鲸鱼的"}`)
	if got.Code != http.StatusServiceUnavailable || errorCode(t, got) != AssistantUnavailable {
		t.Fatalf("a sentence = %d %s", got.Code, got.Body)
	}
	status := sendAs(t, api, "user:alice", http.MethodGet, PathPrefix+"/assistant", "")
	if body, _ := io.ReadAll(status.Body); status.Code != http.StatusOK || strings.TrimSpace(string(body)) != `{"search":false}` {
		t.Fatalf("status = %d %s", status.Code, body)
	}
	if got := sendAs(t, api, "user:alice", http.MethodPost, PathPrefix+"/projects/sample/assistant/message:none/rating", `{"rating":"up"}`); got.Code != http.StatusNotFound {
		t.Fatalf("rating no reply = %d %s", got.Code, got.Body)
	}
	if got := sendAs(t, api, "user:alice", http.MethodPost, PathPrefix+"/projects/sample/assistant", `{"text":"撤销","slot":0}`); got.Code != http.StatusBadRequest {
		t.Fatalf("slot 0 = %d %s", got.Code, got.Body)
	}
}
