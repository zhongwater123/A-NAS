package workspaceapi_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/workspace"
	"github.com/zhongwater123/A-NAS/internal/workspaceapi"
)

// The service checks every call itself, whatever the Product Service in front
// of it already checked (ADR 0011, ADR 0040). The Product Service's tests
// (internal/httpapi) never reach these checks: its own guards answer first.
// So these tests call the service's handler directly, with the caller the
// service's authentication would have confirmed, or with none.

type fixture struct {
	store   *workspace.Store
	handler http.Handler
	tokens  directory
	admin   workspace.Caller
	alice   workspace.Caller
	bob     workspace.Caller
}

// directory answers for the agent tokens a test put in it.
type directory map[string]accountid.AgentTokenUser

func (directory) ActiveProfiles(context.Context) ([]accountid.Profile, error) { return nil, nil }

func (d directory) AgentTokenByID(_ context.Context, id, _ string) (accountid.AgentTokenUser, error) {
	token, ok := d[id]
	if !ok {
		return accountid.AgentTokenUser{}, accountid.ErrAgentTokenNotFound
	}
	return token, nil
}

func newFixture(t testing.TB) fixture {
	t.Helper()
	store, err := workspace.Open(t.TempDir(), workspace.Options{Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	f := fixture{
		store: store, tokens: directory{},
		admin: workspace.Caller{Actor: workspace.Actor{AccountID: "user:owner", Name: "owner", Admin: true}, Via: workspace.Web},
		alice: workspace.Caller{Actor: workspace.Actor{AccountID: "user:alice", Name: "Alice"}, Via: workspace.Web},
		bob:   workspace.Caller{Actor: workspace.Actor{AccountID: "user:bob", Name: "bob"}, Via: workspace.Web},
	}
	f.handler = workspaceapi.New(store, workspaceapi.Options{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Directory: f.tokens})
	if err := store.AddMember(context.Background(), f.admin.Actor, f.alice.Actor.AccountID); err != nil {
		t.Fatal(err)
	}
	return f
}

// agent is caller's agent with a token the directory knows.
func (f fixture) agent(caller workspace.Caller, tokenID string) workspace.Caller {
	role := accountid.RoleMember
	if caller.Actor.Admin {
		role = accountid.RoleAdmin
	}
	f.tokens[tokenID] = accountid.AgentTokenUser{UserID: caller.Actor.AccountID, Username: caller.Actor.Name, Role: role, TokenID: tokenID, TokenName: "办公电脑"}
	caller.Via = workspace.Via{Kind: workspace.ViaClaudeCode, Name: "办公电脑", TokenID: tokenID}
	caller.Origin = "http://nas.test"
	return caller
}

// call serves one request as caller; a nil caller is a request the service's
// authentication confirmed nobody for. The body is a page.
func (f fixture) call(caller *workspace.Caller, method, path string, body []byte) *httptest.ResponseRecorder {
	return f.send(caller, method, path, "text/html", body)
}

// report serves a request whose body is value as JSON.
func (f fixture) report(caller *workspace.Caller, method, path string, value any) *httptest.ResponseRecorder {
	body, _ := json.Marshal(value)
	return f.send(caller, method, path, "application/json", body)
}

func (f fixture) send(caller *workspace.Caller, method, path, contentType string, body []byte) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, bytes.NewReader(body))
	request.Header.Set("Content-Type", contentType)
	if caller != nil {
		request = request.WithContext(workspace.WithCaller(request.Context(), *caller))
	}
	response := httptest.NewRecorder()
	f.handler.ServeHTTP(response, request)
	return response
}

// code and message are the error an answer carries.
func code(response *httptest.ResponseRecorder) string {
	code, _ := problem(response)
	return code
}

func message(response *httptest.ResponseRecorder) string {
	_, message := problem(response)
	return message
}

func problem(response *httptest.ResponseRecorder) (code, message string) {
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(response.Body.Bytes(), &body)
	return body.Error.Code, body.Error.Message
}

func (f fixture) page(t *testing.T) workspace.Page {
	t.Helper()
	page, err := f.store.CreatePage(context.Background(), f.alice.Actor, "a.html", []byte("<title>A</title><p>a</p>"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	return page
}

func TestPurgePageRequiresOneDeletionTimeAndVersionCount(t *testing.T) {
	f := newFixture(t)
	page := f.page(t)
	if err := f.store.DeletePage(t.Context(), f.alice.Actor, page.ID); err != nil {
		t.Fatal(err)
	}
	const stamp = "deletedAt=2026-12-01T02:03:04.123456789Z"
	for _, query := range []string{
		"", "versions=1", stamp, "deletedAt=bad&versions=1", stamp + "&versions=0",
		stamp + "&versions=-1", stamp + "&versions=1.5", stamp + "&versions=1&versions=2",
		stamp + "&" + stamp + "&versions=1",
	} {
		got := f.call(&f.alice, http.MethodDelete, workspaceapi.PathPrefix+"/trash/"+page.ID+"?"+query, nil)
		if got.Code != http.StatusBadRequest || code(got) != "invalid_request" {
			t.Fatalf("purge with %q = %d %s", query, got.Code, got.Body.String())
		}
	}
	if _, err := f.store.RestorePage(t.Context(), f.alice.Actor, page.ID); err != nil {
		t.Fatalf("restore after invalid requests: %v", err)
	}
}

func TestACallNobodyIsConfirmedForIsRefused(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{
		workspaceapi.PathPrefix, workspaceapi.PathPrefix + "/pages", workspaceapi.AdminPrefix + "/members", workspaceapi.MCPPath, workspaceapi.ActivityPath,
	} {
		if got := f.call(nil, http.MethodGet, path, nil); got.Code != http.StatusUnauthorized || code(got) != "authentication_required" {
			t.Errorf("GET %s for nobody = %d %s", path, got.Code, got.Body.String())
		}
	}
}

func TestOnlyAnAdministratorAtTheDesktopChoosesTheMembers(t *testing.T) {
	f := newFixture(t)
	adminsAgent := f.agent(f.admin, "agent:owner")
	members := workspaceapi.AdminPrefix + "/members"
	for name, caller := range map[string]workspace.Caller{"a member": f.alice, "an administrator's agent": adminsAgent} {
		for _, request := range []struct{ method, path string }{
			{http.MethodGet, members}, {http.MethodPut, members + "/" + f.bob.Actor.AccountID}, {http.MethodDelete, members + "/" + f.alice.Actor.AccountID},
		} {
			if got := f.call(&caller, request.method, request.path, nil); got.Code != http.StatusForbidden || code(got) != "forbidden" {
				t.Errorf("%s: %s %s = %d %s", name, request.method, request.path, got.Code, got.Body.String())
			}
		}
	}
	ids, err := f.store.MemberIDs(context.Background())
	if err != nil || len(ids) != 1 || !ids[f.alice.Actor.AccountID] {
		t.Fatalf("the members after the refused calls = %+v, %v", ids, err)
	}
	if got := f.call(&f.admin, http.MethodPut, members+"/"+f.bob.Actor.AccountID, nil); got.Code != http.StatusNoContent {
		t.Fatalf("an administrator adds a member = %d %s", got.Code, got.Body.String())
	}
}

func TestTheAgentsEndpointTakesNoDesktopSession(t *testing.T) {
	f := newFixture(t)
	got := f.report(&f.alice, http.MethodPost, workspaceapi.MCPPath, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"})
	if got.Code != http.StatusUnauthorized || code(got) != "authentication_required" || !strings.Contains(message(got), "agent token") {
		t.Fatalf("a desktop session at the agents' endpoint = %d %s", got.Code, got.Body.String())
	}
}

func TestAPageOverTheLimitIsRefusedAsTooLarge(t *testing.T) {
	f := newFixture(t)
	page := f.page(t)
	large := bytes.Repeat([]byte("a"), workspace.MaxPageBytes+1)
	for name, got := range map[string]*httptest.ResponseRecorder{
		"a new page":    f.call(&f.alice, http.MethodPost, workspaceapi.PathPrefix+"/pages?name=big.html", large),
		"a new version": f.call(&f.alice, http.MethodPost, workspaceapi.PathPrefix+"/pages/"+page.ID+"/versions?baseVersion=1", large),
	} {
		if got.Code != http.StatusRequestEntityTooLarge || code(got) != "request_too_large" {
			t.Errorf("%s of %d bytes = %d %s", name, len(large), got.Code, got.Body.String())
		}
	}
}

func TestANewVersionNamesTheVersionItReplaces(t *testing.T) {
	f := newFixture(t)
	page := f.page(t)
	for _, query := range []string{"", "?baseVersion=", "?baseVersion=0", "?baseVersion=-1", "?baseVersion=one"} {
		got := f.call(&f.alice, http.MethodPost, workspaceapi.PathPrefix+"/pages/"+page.ID+"/versions"+query, []byte("<p>b"))
		if got.Code != http.StatusBadRequest || code(got) != "invalid_request" {
			t.Errorf("a version with %q = %d %s", query, got.Code, got.Body.String())
		}
	}
	if summary, _, err := f.store.Version(context.Background(), page.ID, 0); err != nil || summary.Latest.Version != 1 {
		t.Fatalf("a refused version was saved as v%d: %v", summary.Latest.Version, err)
	}
}

func TestATabNamesItselfInLettersDigitsDashAndUnderscore(t *testing.T) {
	f := newFixture(t)
	page := f.page(t)
	report := func(tab string) *httptest.ResponseRecorder {
		return f.report(&f.alice, http.MethodPut, workspaceapi.PathPrefix+"/viewing",
			map[string]any{"pageId": page.ID, "version": 1, "tab": tab, "focused": true, "seq": 1})
	}
	for _, tab := range []string{"", "tab one", "tab/1", "标签", strings.Repeat("a", 65)} {
		// The same status and code answer a body that is not JSON; the
		// message tells them apart.
		if got := report(tab); got.Code != http.StatusBadRequest || code(got) != "invalid_request" || !strings.Contains(message(got), "give tab") {
			t.Errorf("a tab named %q = %d %s", tab, got.Code, got.Body.String())
		}
	}
	if presence := f.store.Presence(); len(presence) != 0 {
		t.Fatalf("a refused report opened a tab: %+v", presence)
	}
	if got := report(strings.Repeat("a", 64)); got.Code != http.StatusNoContent {
		t.Fatalf("a tab named in 64 letters = %d %s", got.Code, got.Body.String())
	}
}

// encoded returns picture as the data URL the desktop sends.
func encoded(picture []byte) string {
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(picture)
}

func jpegOf(t *testing.T, width, height int) []byte {
	t.Helper()
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, image.NewGray(image.Rect(0, 0, width, height)), nil); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func TestASelectionCarriesBoundedDetail(t *testing.T) {
	f := newFixture(t)
	page := f.page(t)
	selection := func(change func(map[string]any)) *httptest.ResponseRecorder {
		request := map[string]any{
			"pageId": page.ID, "version": 1, "at": 0, "generated": false, "tag": "p", "text": "a", "dom": "",
			"rect": map[string]int{"x": 0, "y": 0, "w": 1, "h": 1}, "style": map[string]string{}, "rules": []string{}, "image": "",
		}
		change(request)
		return f.report(&f.alice, http.MethodPut, workspaceapi.PathPrefix+"/selection", request)
	}
	rules := func(n int) []string {
		list := make([]string, n)
		for i := range list {
			list[i] = fmt.Sprintf("p.r%d { color: red }", i)
		}
		return list
	}
	style := func(n int) map[string]string {
		properties := map[string]string{}
		for i := range n {
			properties[fmt.Sprintf("--p%d", i)] = "1"
		}
		return properties
	}
	var asPNG bytes.Buffer
	if err := png.Encode(&asPNG, image.NewGray(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	// Only the picture's header is read, so the bytes after it count for its
	// size alone.
	padded := append(jpegOf(t, 8, 8), make([]byte, 512<<10)...)

	for name, change := range map[string]func(map[string]any){
		"21 rules":                     func(r map[string]any) { r["rules"] = rules(21) },
		"21 style properties":          func(r map[string]any) { r["style"] = style(21) },
		"a picture over 512 KB":        func(r map[string]any) { r["image"] = encoded(padded) },
		"a PNG sent as a JPEG":         func(r map[string]any) { r["image"] = encoded(asPNG.Bytes()) },
		"bytes that are no picture":    func(r map[string]any) { r["image"] = encoded([]byte("not a picture")) },
		"a picture 4097 pixels wide":   func(r map[string]any) { r["image"] = encoded(jpegOf(t, 4097, 1)) },
		"a picture 4097 pixels high":   func(r map[string]any) { r["image"] = encoded(jpegOf(t, 1, 4097)) },
		"a picture that is not base64": func(r map[string]any) { r["image"] = "data:image/jpeg;base64,***" },
	} {
		if got := selection(change); got.Code != http.StatusUnprocessableEntity || code(got) != "validation_failed" {
			t.Errorf("a selection with %s = %d %s", name, got.Code, got.Body.String())
		}
		if _, ok := f.store.Selection(f.alice.Actor.AccountID); ok {
			t.Errorf("a selection with %s was kept", name)
		}
	}
	got := selection(func(r map[string]any) {
		r["rules"], r["style"], r["image"] = rules(20), style(20), encoded(jpegOf(t, 4096, 1))
	})
	if got.Code != http.StatusNoContent {
		t.Fatalf("a selection at every limit = %d %s", got.Code, got.Body.String())
	}
	if kept, ok := f.store.Selection(f.alice.Actor.AccountID); !ok || len(kept.Rules) != 20 || len(kept.Style) != 20 || len(kept.Image) == 0 {
		t.Fatalf("the selection kept = %v, %d rules, %d properties, %d bytes", ok, len(kept.Rules), len(kept.Style), len(kept.Image))
	}
}

func TestATransferLinkAnswersForItsMemberEachTime(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	page := f.page(t)
	agent := f.agent(f.alice, "agent:alice")
	link := func() string {
		t.Helper()
		key, _, err := f.store.CreateTransfer(ctx, workspace.Transfer{Direction: workspace.Download, PageID: page.ID, Actor: agent.Actor, Via: agent.Via})
		if err != nil {
			t.Fatal(err)
		}
		return workspaceapi.TransfersPrefix + key
	}

	// The link is the authority: nobody is signed in.
	used := link()
	if got := f.call(nil, http.MethodGet, used, nil); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), "<title>A</title>") {
		t.Fatalf("a download link = %d %s", got.Code, got.Body.String())
	}
	// An agent reads the answer: it has to learn that asking again helps.
	for name, path := range map[string]string{"a link used before": used, "a link nobody made": workspaceapi.TransfersPrefix + "unknown"} {
		got := f.call(nil, http.MethodGet, path, nil)
		if got.Code != http.StatusNotFound || code(got) != "not_found" || !strings.Contains(got.Body.String(), "ask for a new one") {
			t.Errorf("%s = %d %s", name, got.Code, got.Body.String())
		}
	}

	// The member left the workspace after the agent got its link.
	late := link()
	if err := f.store.RemoveMember(ctx, f.admin.Actor, f.alice.Actor.AccountID); err != nil {
		t.Fatal(err)
	}
	if got := f.call(nil, http.MethodGet, late, nil); got.Code != http.StatusForbidden || code(got) != "workspace_forbidden" {
		t.Fatalf("a link of a removed member = %d %s", got.Code, got.Body.String())
	}
}

// Without its store, or without the Host Agent's lookup, the service says
// that it is unavailable: the desktop then shows the window's own notice
// instead of an error it cannot explain.
func TestTheServiceSaysWhenItCannotAnswer(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	page := f.page(t)
	agent := f.agent(f.alice, "agent:alice")
	key, _, err := f.store.CreateTransfer(ctx, workspace.Transfer{Direction: workspace.Download, PageID: page.ID, Actor: agent.Actor, Via: agent.Via})
	if err != nil {
		t.Fatal(err)
	}
	serve := func(handler http.Handler, caller *workspace.Caller, path string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, path, nil)
		if caller != nil {
			request = request.WithContext(workspace.WithCaller(request.Context(), *caller))
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return response
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	withoutStore := workspaceapi.New(nil, workspaceapi.Options{Logger: logger, Directory: f.tokens})
	for _, path := range []string{workspaceapi.PathPrefix, workspaceapi.PathPrefix + "/pages", workspaceapi.AdminPrefix + "/members"} {
		if got := serve(withoutStore, &f.admin, path); got.Code != http.StatusServiceUnavailable || code(got) != workspaceapi.Unavailable {
			t.Errorf("GET %s without the store = %d %s", path, got.Code, got.Body.String())
		}
	}

	withoutLookup := workspaceapi.New(f.store, workspaceapi.Options{Logger: logger})
	if got := serve(withoutLookup, &f.admin, workspaceapi.AdminPrefix+"/members"); got.Code != http.StatusServiceUnavailable || code(got) != workspaceapi.Unavailable {
		t.Errorf("the members without the lookup = %d %s", got.Code, got.Body.String())
	}
	// A link whose token cannot be checked is not served.
	if got := serve(withoutLookup, nil, workspaceapi.TransfersPrefix+key); got.Code != http.StatusServiceUnavailable || code(got) != workspaceapi.Unavailable {
		t.Errorf("a link without the lookup = %d %s", got.Code, got.Body.String())
	}
}
