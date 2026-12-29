package httpapi_test

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/sessiondir"
	"github.com/zhongwater123/A-NAS/internal/workspace"
	"github.com/zhongwater123/A-NAS/internal/workspaceapi"
	"github.com/zhongwater123/A-NAS/internal/workspaceservice"
)

const (
	workspacePath  = "/api/v1/workspace"
	workspacePages = workspacePath + "/pages"
	workspaceTrash = workspacePath + "/trash"
)

// openWorkspace is a household with the workspace in this process, as
// development serves it: the service's own authentication over control.db
// read-only. Alice may use it, bob not yet.
func openWorkspace(t *testing.T) (h household, bob resident) {
	t.Helper()
	h = openHousehold(t, httpapi.ProductDependencies{})
	if _, err := h.accounts.CreateMember(t.Context(), h.admin, "bob", alicePassword); err != nil {
		t.Fatal(err)
	}
	pages, err := workspace.Open(t.TempDir(), workspace.Options{Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pages.Close() })
	directory := sessiondir.New(h.database)
	t.Cleanup(func() { _ = directory.Close() })
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	api := workspaceapi.New(pages, workspaceapi.Options{Logger: logger, Directory: directory})
	h = h.with(t, httpapi.ProductDependencies{Workspace: serviceproxy.Local(workspaceservice.Authenticate(directory, logger, api))})
	h.owner.do(http.MethodPut, workspacePath+"/admin/members/"+h.member.ID, "", nil, http.StatusNoContent)
	return h, h.visitor.signIn("bob", alicePassword, "192.0.2.30")
}

// openedPage is a page as reading it alone answers.
type openedPage struct {
	workspace.Page
	HistoryKey string
	Presence   workspace.Presence
}

var asHTML = map[string]string{"Content-Type": "text/html"}

func (r resident) uploadPage(html string) workspace.Page {
	r.t.Helper()
	var page workspace.Page
	decode(r.t, r.do(http.MethodPost, workspacePages+"?name=prd.html", html, asHTML, http.StatusCreated).Body, &page)
	return page
}

func samplePage(t *testing.T) string {
	t.Helper()
	page, err := os.ReadFile(filepath.Join("..", "workspace", "testdata", "prd.html"))
	if err != nil {
		t.Fatal(err)
	}
	return string(page)
}

func TestTheWorkspaceKeepsToTheContract(t *testing.T) {
	h, bob := openWorkspace(t)
	// Whoever no administrator added does not learn that it is there.
	bob.refused(http.MethodGet, workspacePath, "", http.StatusNotFound, "not_found")
	bob.refused(http.MethodGet, workspacePages, "", http.StatusForbidden, "workspace_forbidden")
	var self struct{ Admin bool }
	if h.owner.read(workspacePath, &self); !self.Admin {
		t.Fatal("the administrator is no administrator of the workspace")
	}
	h.alice.refused(http.MethodGet, workspacePath+"/admin/members", "", http.StatusForbidden, "forbidden")
	var members struct {
		Items []struct {
			Username string
			Member   bool
		}
	}
	h.owner.read(workspacePath+"/admin/members", &members)
	admitted := map[string]bool{}
	for _, item := range members.Items {
		admitted[item.Username] = item.Member
	}
	if !admitted["alice"] || admitted["bob"] || len(admitted) < 2 {
		t.Fatalf("members = %+v", members.Items)
	}

	page := h.alice.uploadPage(samplePage(t))
	path := workspacePages + "/" + page.ID
	if page.Title != "家庭相册分享 PRD" || page.Latest.Version != 1 {
		t.Fatalf("page = %+v", page)
	}
	h.owner.do(http.MethodPatch, path, `{"title":"相册分享"}`, nil, http.StatusOK)
	var pages struct{ Items []workspace.Page }
	if h.alice.read(workspacePages, &pages); len(pages.Items) != 1 || pages.Items[0].ID != page.ID || pages.Items[0].Title != "相册分享" {
		t.Fatalf("pages = %+v", pages.Items)
	}

	// A page is somebody's HTML: it runs apart from the desktop's origin and
	// reaches nothing, and the file of a version is downloaded, never opened.
	view := h.alice.do(http.MethodGet, path+"/versions/latest/view?highlight=12,40&scroll=300", "", nil, http.StatusOK)
	policy := view.Header().Get("Content-Security-Policy")
	if !strings.HasPrefix(policy, "sandbox allow-scripts;") || !strings.Contains(policy, "connect-src data: blob:") || strings.Contains(policy, "allow-same-origin") ||
		view.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("view with policy %q", policy)
	}
	if !strings.Contains(view.Body.String(), `<script src="/assets/workspace-frame.js" data-page="`+page.ID+`" data-highlight="12,40" data-scroll="300"></script>`) {
		t.Fatalf("the view has no helper: %.300s", view.Body.String())
	}

	h.alice.do(http.MethodPost, path+"/versions?baseVersion=1", "<title>v2</title>", asHTML, http.StatusCreated)
	stale := h.alice.do(http.MethodPost, path+"/versions?baseVersion=1", "<title>v3</title>", asHTML, http.StatusConflict)
	if answerCode(stale) != "page_changed" || !strings.Contains(stale.Body.String(), `"version":2`) {
		t.Fatalf("a version over an old one = %s", stale.Body.String())
	}
	file := h.alice.do(http.MethodGet, path+"/versions/1/file", "", nil, http.StatusOK)
	if file.Body.String() != samplePage(t) || !strings.HasPrefix(file.Header().Get("Content-Disposition"), "attachment;") ||
		!strings.HasPrefix(file.Header().Get("Content-Security-Policy"), "sandbox;") {
		t.Fatalf("export of %d bytes with %v", file.Body.Len(), file.Header())
	}
	if latest := h.alice.do(http.MethodGet, path+"/versions/latest/file", "", nil, http.StatusOK).Body.String(); latest != "<title>v2</title>" {
		t.Fatalf("latest version = %q", latest)
	}
	if actions := strings.Join(h.alice.activity("?category=workspace").actions(), ","); actions != "workspace.page_saved,workspace.page_created" {
		t.Fatalf("activity = %s", actions)
	}
	h.owner.do(http.MethodDelete, workspacePath+"/admin/members/"+h.member.ID, "", nil, http.StatusNoContent)
	h.alice.refused(http.MethodGet, path, "", http.StatusForbidden, "workspace_forbidden")
}

// Everyone who may use the workspace sees who has a page open: a tab counts
// its reports, and one that arrives late changes nothing.
func TestTheWorkspaceShowsWhoHasAPageOpen(t *testing.T) {
	h, _ := openWorkspace(t)
	page := h.alice.uploadPage("<title>v1</title>")
	const viewing, selection = workspacePath + "/viewing", workspacePath + "/selection"
	viewers := func(want int) {
		t.Helper()
		var alone openedPage
		var pages struct{ Items []openedPage }
		h.owner.read(workspacePages+"/"+page.ID, &alone)
		h.owner.read(workspacePages, &pages)
		for _, presence := range []workspace.Presence{alone.Presence, pages.Items[0].Presence} {
			if len(presence.Viewers) != want || want == 1 && presence.Viewers[0].Member.ID != h.member.ID {
				t.Fatalf("presence = %+v, want alice %d times", presence, want)
			}
		}
	}
	report := func(rest string) string { return `{"pageId":"` + page.ID + `","version":1` + rest + `}` }
	h.alice.refused(http.MethodPut, viewing, report(``), http.StatusBadRequest, "invalid_request")
	h.alice.refused(http.MethodPut, viewing, report(`,"tab":"tab-1","focused":true`), http.StatusBadRequest, "invalid_request")
	viewers(0)
	h.alice.do(http.MethodPut, viewing, report(`,"tab":"tab-1","focused":true,"seq":2`), nil, http.StatusNoContent)
	viewers(1)
	h.alice.refused(http.MethodDelete, viewing+"/tab-1", "", http.StatusBadRequest, "invalid_request")
	h.alice.do(http.MethodDelete, viewing+"/tab-1?seq=1", "", nil, http.StatusNoContent)
	viewers(1)

	var picture strings.Builder
	if err := jpeg.Encode(&picture, image.NewGray(image.Rect(0, 0, 8, 8)), nil); err != nil {
		t.Fatal(err)
	}
	picked := func(picture string) string {
		return report(`,"at":0,"generated":false,"tag":"title","text":"v1","dom":"","rect":{"x":0,"y":0,"w":1,"h":1},"style":{},"rules":[],"image":"` + picture + `"`)
	}
	h.alice.do(http.MethodPut, selection, picked("data:image/jpeg;base64,"+base64.StdEncoding.EncodeToString([]byte(picture.String()))), nil, http.StatusNoContent)
	h.alice.refused(http.MethodPut, selection, picked("data:image/png;base64,iVBORw0KGgo="), http.StatusUnprocessableEntity, "validation_failed")
	h.alice.do(http.MethodDelete, selection, "", nil, http.StatusNoContent)

	h.alice.do(http.MethodDelete, viewing+"/tab-1?seq=3", "", nil, http.StatusNoContent)
	viewers(0)
}

// A deleted page waits in the trash, which everyone sees; its uploader
// brings it back or removes it for good, and only the deletion the trash
// showed.
func TestTheWorkspaceTrash(t *testing.T) {
	h, bob := openWorkspace(t)
	id, err := h.accounts.UserIDForUsername(t.Context(), "bob")
	if err != nil {
		t.Fatal(err)
	}
	h.owner.do(http.MethodPut, workspacePath+"/admin/members/"+id, "", nil, http.StatusNoContent)
	page := h.alice.uploadPage("<title>v1</title>")
	path, trashed := workspacePages+"/"+page.ID, workspaceTrash+"/"+page.ID
	listed := func(reader resident) []workspace.TrashedPage {
		t.Helper()
		var trash struct{ Items []workspace.TrashedPage }
		reader.read(workspaceTrash, &trash)
		return trash.Items
	}
	bob.refused(http.MethodDelete, path, "", http.StatusForbidden, "forbidden")
	h.alice.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	h.alice.refused(http.MethodGet, path, "", http.StatusNotFound, "not_found")
	if items := listed(bob); len(items) != 1 || items[0].ID != page.ID || items[0].Versions != 1 {
		t.Fatalf("trash = %+v", items)
	}
	bob.refused(http.MethodPost, trashed+"/restore", "", http.StatusForbidden, "forbidden")
	h.alice.do(http.MethodPost, trashed+"/restore", "", nil, http.StatusOK)
	h.alice.do(http.MethodGet, path, "", nil, http.StatusOK)
	const another = "?deletedAt=2026-10-08T09:00:00Z"
	h.alice.refused(http.MethodDelete, trashed+another, "", http.StatusNotFound, "not_found")

	h.alice.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	h.alice.refused(http.MethodDelete, trashed, "", http.StatusBadRequest, "invalid_request")
	h.alice.refused(http.MethodDelete, trashed+another, "", http.StatusConflict, "deleted_again")
	items := listed(h.alice)
	if len(items) != 1 {
		t.Fatalf("refused purges left %+v", items)
	}
	h.alice.do(http.MethodDelete, trashed+"?deletedAt="+items[0].DeletedAt.Format(time.RFC3339Nano), "", nil, http.StatusNoContent)
	h.alice.refused(http.MethodPost, trashed+"/restore", "", http.StatusNotFound, "not_found")
}

// Malformed JSON and an over-limit body are refused before the workspace
// looks up a page or writes.
func TestWorkspaceJSONErrorsKeepToTheContract(t *testing.T) {
	h, _ := openWorkspace(t)
	for _, operation := range []struct {
		method, path string
		limit        int
	}{
		{http.MethodPatch, workspacePages + "/test-page", 4 << 10},
		{http.MethodPut, workspacePath + "/viewing", 4 << 10},
		{http.MethodPut, workspacePath + "/selection", 1 << 20},
	} {
		h.owner.refused(operation.method, operation.path, "{", http.StatusBadRequest, "invalid_request")
		h.owner.refused(operation.method, operation.path, strings.Repeat(" ", operation.limit)+"{}", http.StatusRequestEntityTooLarge, "request_too_large")
	}
}

func TestOnlyAnAgentTokenReachesTheMCPEndpoint(t *testing.T) {
	h, _ := openWorkspace(t)
	_, token, err := h.accounts.CreateAgentToken(t.Context(), h.member, "laptop", accounts.AgentCodex)
	if err != nil {
		t.Fatal(err)
	}
	const endpoint = "http://127.0.0.1:8080/api/v1/workspace/mcp"
	ping := func(target, token string, change func(*http.Request)) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, target, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json, text/event-stream")
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		change(request)
		response := httptest.NewRecorder()
		h.handler.ServeHTTP(response, request)
		return response
	}
	asIs := func(*http.Request) {}
	if got := ping(endpoint, token, func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:8080") }); got.Code != http.StatusForbidden {
		t.Errorf("a browser's request = %d %s", got.Code, got.Body.String())
	}
	if got := ping("http://evil.example/api/v1/workspace/mcp", token, asIs); got.Code != http.StatusForbidden {
		t.Errorf("a request for another host = %d %s", got.Code, got.Body.String())
	}
	withSession := ping(endpoint, "", func(r *http.Request) {
		r.AddCookie(h.alice.cookie)
		r.Header.Set("X-CSRF-Token", h.alice.csrf)
		r.Header.Set("X-Forwarded-For", h.alice.forwardedFor)
	})
	if withSession.Code != http.StatusUnauthorized || withSession.Header().Get("WWW-Authenticate") == "" {
		t.Errorf("a session cookie instead of a token = %d %v", withSession.Code, withSession.Header())
	}
	if got := ping(endpoint, token, asIs); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"result"`) {
		t.Errorf("an agent's ping = %d %s", got.Code, got.Body.String())
	}

	// A client on the LAN that keeps presenting bad tokens waits.
	forged := accountid.AgentTokenPrefix + strings.Repeat("0", 64)
	for _, want := range []int{401, 401, 401, 401, 401, http.StatusTooManyRequests} {
		got := ping(endpoint, forged, func(r *http.Request) { r.Header.Set("X-Forwarded-For", "192.168.1.77") })
		if got.Code != want || (want == http.StatusTooManyRequests) != (got.Header().Get("Retry-After") != "") {
			t.Fatalf("a bad token = %d %s, want %d", got.Code, got.Body.String(), want)
		}
	}
}

var curlLink = regexp.MustCompile(`"(http://[^"]+)(/api/v1/workspace/transfers/[^"]+)"`)

type bearerTransport struct{ token string }

func (b bearerTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	request = request.Clone(request.Context())
	request.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(request)
}

// An agent rewrites a whole page through one-time links: it downloads the
// page, uploads its rewrite, and neither link works twice.
func TestAnAgentMovesWholePagesThroughOneTimeLinks(t *testing.T) {
	h, _ := openWorkspace(t)
	server := httptest.NewServer(h.handler)
	t.Cleanup(server.Close)
	page := h.alice.uploadPage(samplePage(t))
	issued, token, err := h.accounts.CreateAgentToken(t.Context(), h.member, "laptop", accounts.AgentClaudeCode)
	if err != nil {
		t.Fatal(err)
	}
	session, err := mcp.NewClient(&mcp.Implementation{Name: "test-agent", Version: "1"}, nil).Connect(t.Context(), &mcp.StreamableClientTransport{
		Endpoint: server.URL + "/api/v1/workspace/mcp", HTTPClient: &http.Client{Transport: bearerTransport{token}}, DisableStandaloneSSE: true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	// link is the path of the link a tool gives, and what it says with it.
	link := func(tool string, arguments map[string]any) (path, said string) {
		t.Helper()
		result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: tool, Arguments: arguments})
		if err != nil {
			t.Fatal(err)
		}
		said = result.Content[0].(*mcp.TextContent).Text
		match := curlLink.FindStringSubmatch(said)
		if match == nil || match[1] != server.URL {
			t.Fatalf("%s gave no link at the agent's address: %s", tool, said)
		}
		return match[2], said
	}
	curl := h.visitor

	download, _ := link("workspace_checkout", map[string]any{"page": page.ID})
	curl.refused(http.MethodHead, download, "", http.StatusMethodNotAllowed, "method_not_allowed")
	if got := curl.do(http.MethodGet, download, "", nil, http.StatusOK); got.Body.String() != samplePage(t) {
		t.Fatalf("download of %d bytes is not the page", got.Body.Len())
	}
	curl.refused(http.MethodGet, download, "", http.StatusNotFound, "not_found")

	// The agent is told where the new version will open and to check what was
	// stored against its file. A whole page records nothing of what changed,
	// so the answer promises no marks.
	upload, said := link("workspace_upload", map[string]any{"page": page.ID, "base_version": 1, "note": "整页换成新版式"})
	if want := server.URL + workspace.PageTabPath + page.ID + "?version=2"; !strings.Contains(said, want) || !strings.Contains(said, "sha256") || strings.Contains(said, "change marked") {
		t.Fatalf("the upload's answer lacks %s or the check, or promises marks: %s", want, said)
	}
	const rewrite = "<title>新版式</title>"
	sum := sha256.Sum256([]byte(rewrite))
	answer := curl.do(http.MethodPut, upload, rewrite, asHTML, http.StatusCreated).Body.String()
	for _, want := range []string{`"version":2`, `"sha256":"` + hex.EncodeToString(sum[:]) + `"`, fmt.Sprintf(`"size":%d`, len(rewrite)), `"savedAt":"`} {
		if !strings.Contains(answer, want) {
			t.Fatalf("upload = %s, lacking %s", answer, want)
		}
	}
	curl.refused(http.MethodPut, upload, rewrite, http.StatusNotFound, "not_found")
	stale, _ := link("workspace_upload", map[string]any{"page": page.ID, "base_version": 1, "note": "又一版"})
	curl.refused(http.MethodPut, stale, "<title>又一版</title>", http.StatusConflict, "page_changed")
	fresh, _ := link("workspace_upload", map[string]any{"note": "新页面"})
	if answer := curl.do(http.MethodPut, fresh, "<title>新页面</title>", asHTML, http.StatusCreated).Body.String(); !strings.Contains(answer, `"title":"新页面"`) {
		t.Fatalf("a new page = %s", answer)
	}

	// Once the token is revoked, its links are refused too.
	last, _ := link("workspace_checkout", map[string]any{"page": page.ID})
	if err := h.accounts.RevokeAgentToken(t.Context(), h.member, issued.ID); err != nil {
		t.Fatal(err)
	}
	curl.refused(http.MethodGet, last, "", http.StatusUnauthorized, "authentication_required")
}

// The open page asks again and again: it is sent the versions only when they
// changed since the key it holds, and the title and who is there each time.
func TestWorkspacePollKeepsTheSummaryFreshWithoutResendingUnchangedHistory(t *testing.T) {
	h, bob := openWorkspace(t)
	page := h.alice.uploadPage("<title>Initial title</title>")
	path := workspacePages + "/" + page.ID
	poll := func(query string) (read openedPage) {
		t.Helper()
		h.alice.read(path+query, &read)
		return read
	}
	full := poll("?historyKey=")
	if full.HistoryKey == "" || len(full.Versions) != 1 || full.Latest.Version != 1 {
		t.Fatalf("first read = %+v", full)
	}
	known := "?historyKey=" + url.QueryEscape(full.HistoryKey)
	bob.refused(http.MethodGet, path+known, "", http.StatusForbidden, "workspace_forbidden")
	h.alice.do(http.MethodPut, workspacePath+"/viewing", `{"pageId":"`+page.ID+`","version":1,"tab":"tab-1","focused":true,"seq":1}`, nil, http.StatusNoContent)
	h.alice.do(http.MethodPatch, path, `{"title":"Renamed"}`, nil, http.StatusOK)
	if again := poll(known); again.HistoryKey != full.HistoryKey || again.Versions == nil || len(again.Versions) != 0 || again.Title != "Renamed" ||
		again.Latest.Version != 1 || len(again.Presence.Viewers) != 1 {
		t.Fatalf("with unchanged versions = %+v", again)
	}
	h.alice.do(http.MethodPost, path+"/versions?baseVersion=1", "<p>Version 2", asHTML, http.StatusCreated)
	if updated := poll(known); updated.HistoryKey == full.HistoryKey || updated.HistoryKey == "" || updated.Latest.Version != 2 ||
		len(updated.Versions) != 2 || updated.Versions[0].Version != 2 || updated.Versions[1].Version != 1 {
		t.Fatalf("with a new version = %+v", updated)
	}
	if legacy := poll(""); legacy.HistoryKey != "" || len(legacy.Versions) != 2 {
		t.Fatalf("without a key = %+v", legacy)
	}
}
