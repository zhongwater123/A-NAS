package cloakapi_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/assistantapi"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/cloakapi"
)

func newAPI(t *testing.T) *cloakapi.API {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cloak.New(cloak.Options{Dir: t.TempDir(), Logger: logger})
	if err != nil {
		t.Fatal(err)
	}
	return cloakapi.New(service, logger)
}

// call is one call of the member's assistant on the companion socket.
func call(t *testing.T, api *cloakapi.API, account, path, body string) map[string]any {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	api.ServeAssistant(recorder, request, account)
	if recorder.Code != http.StatusOK {
		t.Fatalf("%s = %d %s", path, recorder.Code, recorder.Body.String())
	}
	var answer map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func TestConfirmedTools(t *testing.T) {
	api := newAPI(t)
	for tool, want := range map[string]bool{
		"mcp__anas__cloak_send_letters": true, "mcp__anas__cloak_save_profile": true, "mcp__anas__cloak_record_drop": true,
		"mcp__anas__cloak_review_reply": true, "mcp__anas__cloak_withdraw_consent": true, "mcp__anas__cloak_send_appeal": true,
		"mcp__anas__cloak_status": false, "mcp__anas__submit_changes": false, "cloak_send_letters": false, "mcp__other__cloak_send_letters": false,
	} {
		if api.Confirmed(tool) != want {
			t.Errorf("Confirmed(%s) = %v", tool, !want)
		}
	}
}

func TestACardRunsOnceThroughTheTool(t *testing.T) {
	api := newAPI(t)
	ctx := context.Background()
	args := `{"name":"Ben Sample","state":"TX"}`
	apply := `{"tool":"mcp__anas__cloak_save_profile","args":` + args + `}`

	if got := call(t, api, "ben", "/cloak/apply", apply)["result"]; !strings.HasPrefix(got.(string), "没有执行") {
		t.Fatalf("applied without a card: %v", got)
	}
	change, err := api.Prepare(ctx, "ben", assistantapi.Submission{Tool: "mcp__anas__cloak_save_profile", Args: json.RawMessage(args)})
	if err != nil || change.Status != "awaiting" || !strings.Contains(string(change.Raw), "Ben Sample") {
		t.Fatalf("prepared %+v %s, %v", change, change.Raw, err)
	}
	if _, err := api.Get(ctx, "ava", change.ID); !errors.Is(err, assistantapi.ErrChangeNotFound) {
		t.Fatalf("another member read the card: %v", err)
	}
	if _, err := api.Decide(ctx, "ben", change.ID, assistantapi.Approve); err != nil {
		t.Fatal(err)
	}
	if _, err := api.Decide(ctx, "ben", change.ID, assistantapi.Reject); !errors.Is(err, assistantapi.ErrChangeDecided) {
		t.Fatalf("decided twice: %v", err)
	}
	if got := call(t, api, "ben", "/cloak/apply", apply)["result"]; !strings.Contains(got.(string), "档案已建立") {
		t.Fatalf("approved call: %v", got)
	}
	if got, _ := api.Get(ctx, "ben", change.ID); got.Status != "applied" {
		t.Fatalf("card after the tool ran: %+v", got)
	}

	// A call that cannot be carried out gets no card, and its tool says why.
	letters := `{"profile":"self","brokers":["truthfinder"]}`
	if _, err := api.Prepare(ctx, "ben", assistantapi.Submission{Tool: "mcp__anas__cloak_send_letters", Args: json.RawMessage(letters)}); !errors.Is(err, assistantapi.ErrInvalidSubmission) {
		t.Fatalf("letters without a mailbox: %v", err)
	}
	if got := call(t, api, "ben", "/cloak/apply", `{"tool":"mcp__anas__cloak_send_letters","args":`+letters+`}`)["result"]; !strings.Contains(got.(string), "邮箱") {
		t.Fatalf("the tool does not say why: %v", got)
	}
	if got := call(t, api, "ben", "/cloak/apply", `{"tool":"mcp__anas__cloak_record_drop","args":{},"attachment":"%%%"}`); got["error"] == nil {
		t.Fatalf("a broken attachment was taken: %v", got)
	}
}

func TestReadOnlyCalls(t *testing.T) {
	api := newAPI(t)
	ctx := context.Background()
	change, err := api.Prepare(ctx, "ben", assistantapi.Submission{Tool: "mcp__anas__cloak_save_profile", Args: json.RawMessage(`{"name":"Ben Sample","state":"TX"}`)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := api.Decide(ctx, "ben", change.ID, assistantapi.Approve); err != nil {
		t.Fatal(err)
	}
	call(t, api, "ben", "/cloak/apply", `{"tool":"mcp__anas__cloak_save_profile","args":{"name":"Ben Sample","state":"TX"}}`)

	status := call(t, api, "ben", "/cloak/status", `{}`)
	if profiles := status["profiles"].([]any); len(profiles) != 1 || profiles[0].(map[string]any)["name"] != "Ben Sample" {
		t.Fatalf("status = %v", status)
	}
	if others := call(t, api, "ava", "/cloak/status", `{}`)["profiles"].([]any); len(others) != 0 {
		t.Fatalf("Ava sees %v", others)
	}
	if got := call(t, api, "ava", "/cloak/status", `{"profile":"Ben Sample"}`); got["error"] == nil {
		t.Fatalf("Ava reached Ben by name: %v", got)
	}
	// The mailbox to fill in, then the brokers that take no email, each with
	// its page.
	if items := call(t, api, "ben", "/cloak/todo", `{}`)["items"].([]any); len(items) < 2 || items[0].(map[string]any)["url"] != nil ||
		items[1].(map[string]any)["url"] == nil {
		t.Fatalf("Ben's todo = %v", items)
	}
	if steps := call(t, api, "ben", "/cloak/guide", `{"topic":"drop"}`)["drop"].([]any); len(steps) != 6 {
		t.Fatalf("DROP guide = %v", steps)
	}
	if channel := call(t, api, "ben", "/cloak/guide", `{"topic":"channel","state":"TX"}`)["channel"].(map[string]any); channel["pack"] != "us-tx" {
		t.Fatalf("TX channel = %v", channel)
	}
	if got := call(t, api, "ben", "/cloak/guide", `{"topic":"channel","state":"ZZ"}`); got["error"] == nil {
		t.Fatalf("ZZ channel = %v", got)
	}
	brokers := call(t, api, "ben", "/cloak/brokers", `{}`)
	if list := brokers["brokers"].([]any); len(list) != 12 || brokers["source"].(map[string]any)["sha256"] == "" {
		t.Fatalf("brokers = %v", brokers)
	}
}
