package httpapi_test

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
	"github.com/zhongwater123/A-NAS/internal/personalization"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
)

type activityAccount struct{ ID, Username, Nickname string }

type activityPage struct {
	Items []struct {
		ID, Category, Action, Detail string
		Actor, Subject               *activityAccount
		Space                        *struct {
			Kind  string
			Owner *activityAccount
		}
		Redacted, System bool
	}
	Next, Scope string
	Unavailable []string
}

func (p activityPage) actions() []string {
	var actions []string
	for _, item := range p.Items {
		actions = append(actions, item.Action)
	}
	return actions
}

// lines are the events as a reader of the log sees them.
func (p activityPage) lines() []string {
	var lines []string
	for _, item := range p.Items {
		line := item.Action
		if item.Actor != nil {
			line += " by " + item.Actor.Username
		}
		if item.Subject != nil {
			line += " on " + item.Subject.Username
		}
		if item.Space != nil {
			line += " in " + item.Space.Kind
			if item.Space.Owner != nil {
				line += " of " + item.Space.Owner.Username
			}
		}
		if item.Redacted {
			line += ", redacted"
		}
		if item.Detail != "" {
			line += ": " + item.Detail
		}
		lines = append(lines, line)
	}
	return lines
}

type activityFixture struct {
	t        *testing.T
	handler  http.Handler
	accounts *accounts.Service
	files    *files.Service
	photos   *photos.Service
	client   *contractClient
}

// newActivityFixture serves the product with the photo API that photoAPI
// returns for the photo library and the account service.
func newActivityFixture(t *testing.T, photoAPI func(*photos.Service, *accounts.Service) http.Handler) *activityFixture {
	t.Helper()
	dir := t.TempDir()
	now := steadyClock()
	accountService, _ := householdAccounts(t, accounts.Options{Now: now, PasswordCost: fixturePasswordCost})
	fileStore, err := files.OpenSQLite(filepath.Join(dir, "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fileStore.Close() })
	fileService := files.NewLocalService(fileStore, filepath.Join(dir, "volume"), accountService, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true, Now: now})
	photoService, err := photos.Open(filepath.Join(dir, "photos"), photos.Options{DisableCapacityReserve: true, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	settings, err := personalization.Open(filepath.Join(dir, "personalization.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = settings.Close() })
	photoHandler := photoAPI(photoService, accountService)
	handler := checkedProduct(t, householdDependencies(accountService, httpapi.ProductDependencies{
		Files: fileService, Photos: photoHandler, Family: familyAPI(t, dir, accountService, photoHandler), Personalization: settings,
	}))
	return &activityFixture{t: t, handler: handler, accounts: accountService, files: fileService, photos: photoService,
		client: &contractClient{t: t, handler: handler}}
}

// withPhotos serves the fixture's photo library in this process.
func withPhotos(t *testing.T) func(*photos.Service, *accounts.Service) http.Handler {
	return func(service *photos.Service, accountService *accounts.Service) http.Handler {
		return localPhotos(t, service, serviceSessions{accountService})
	}
}

// signIn signs in from a LAN browser, or sets the device up from its own
// screen, checks the exchange against the contract and returns a client
// acting as that user.
func (f *activityFixture) signIn(path, username, password, address string, want int) *contractClient {
	f.t.Helper()
	newRequest := func() *http.Request {
		request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080"+path, strings.NewReader(`{"username":"`+username+`","password":"`+password+`"}`))
		request.Header.Set("Content-Type", "application/json")
		if path == "/api/v1/setup/admin" {
			fromLocalConsole(request)
		} else {
			request.Header.Set("X-Forwarded-For", address)
		}
		return request
	}
	request := newRequest()
	recorder := httptest.NewRecorder()
	f.handler.ServeHTTP(recorder, request)
	if recorder.Code != want {
		f.t.Fatalf("sign in %s status = %d, want %d; body=%s", username, recorder.Code, want, recorder.Body.String())
	}
	openapitest.Check(f.t, newRequest(), recorder)
	if want >= 300 {
		return nil
	}
	var session struct {
		CSRFToken string `json:"csrfToken"`
	}
	_ = json.Unmarshal(recorder.Body.Bytes(), &session)
	client := *f.client
	client.cookie, client.csrf, client.forwardedFor = recorder.Result().Cookies()[0], session.CSRFToken, request.Header.Get("X-Forwarded-For")
	return &client
}

func (c *contractClient) activity(query string) activityPage {
	c.t.Helper()
	var page activityPage
	decode(c.t, c.do(http.MethodGet, "/api/v1/activity"+query, "", nil, http.StatusOK).Body, &page)
	return page
}

// upload keeps a file named name in the user's own space, or in the shared
// one, and returns its ID.
func (f *activityFixture) upload(user accounts.User, kind accounts.SpaceKind, name string) string {
	f.t.Helper()
	spaces, err := f.accounts.ListSpaces(f.t.Context(), user)
	if err != nil {
		f.t.Fatal(err)
	}
	index := slices.IndexFunc(spaces, func(space accounts.Space) bool {
		return space.Kind == kind && (kind == accounts.SpaceKindShared || space.OwnerUserID == user.ID)
	})
	entry, err := f.files.Upload(f.t.Context(), user, spaces[index].ID, "", name, strings.NewReader("x"))
	if err != nil {
		f.t.Fatal(err)
	}
	return entry.ID
}

func (f *activityFixture) importPhoto(principal photos.Principal, name string) {
	f.t.Helper()
	libraries, err := f.photos.Libraries(f.t.Context(), principal)
	if err != nil {
		f.t.Fatal(err)
	}
	private := slices.IndexFunc(libraries, func(library photos.Library) bool { return library.Kind == photos.LibraryKindPrivate })
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewGray(image.Rect(0, 0, 2, len(name)))); err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.photos.Import(f.t.Context(), principal, photos.ImportRequest{LibraryID: libraries[private].ID, Name: name, Content: &encoded}); err != nil {
		f.t.Fatal(err)
	}
}

// steadyClock is shared by every module of a fixture and moves a second on
// each reading, so the merged log has one order no matter how fast the
// events were made.
func steadyClock() func() time.Time {
	var mu sync.Mutex
	now := time.Date(2026, time.October, 12, 8, 0, 0, 0, time.UTC)
	return func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(time.Second)
		return now
	}
}

// An administrator reads what everyone did, but no name or ID of what
// another member keeps to themselves, and no search finds it; photo and
// family events are shown to whom they are of. A member reads their own
// events, whoever's they ask for.
func TestActivityLogShowsEveryoneToAdministratorsWithoutPrivateNames(t *testing.T) {
	f := newActivityFixture(t, withPhotos(t))
	asAdmin := f.signIn("/api/v1/setup/admin", "owner", ownerPassword, "", http.StatusCreated)
	session, err := f.accounts.ResolveSession(t.Context(), asAdmin.cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	admin := session.User
	alice, err := f.accounts.CreateMember(t.Context(), admin, "alice", alicePassword)
	if err != nil {
		t.Fatal(err)
	}
	f.signIn("/api/v1/session", "alice", "not alice's password", "172.18.45.66", http.StatusUnauthorized)
	asAlice := f.signIn("/api/v1/session", "alice", alicePassword, "172.18.45.20", http.StatusOK)
	report := f.upload(alice, accounts.SpaceKindPrivate, "体检报告.pdf")
	f.upload(alice, accounts.SpaceKindShared, "家庭旅行.pdf")
	f.upload(admin, accounts.SpaceKindPrivate, "体检记录.xlsx")
	f.importPhoto(photos.Principal{UserID: alice.ID}, "海边.png")
	f.importPhoto(photos.Principal{UserID: admin.ID, Admin: true}, "全家福.png")
	asAlice.do(http.MethodPost, "/api/v1/family/join", `{"role":"妈妈"}`, nil, http.StatusOK)

	const (
		signedIn = `session.signed_in by alice on alice: {"via":"lan","address":"172.18.45.20"}`
		failed   = `session.sign_in_failed by alice on alice: {"via":"lan","address":"172.18.45.66","reason":"invalid_password"}`
	)
	all := asAdmin.activity("")
	if want := []string{
		"photo.imported by owner: 全家福.png",
		"file.uploaded by owner in private of owner: 体检记录.xlsx",
		"file.uploaded by alice in shared: 家庭旅行.pdf",
		"file.uploaded by alice in private of alice, redacted",
		signedIn, failed,
		"user.created by owner on alice: member",
		`session.signed_in by owner on owner: {"via":"loopback"}`,
		"user.created on owner: admin",
	}; all.Scope != "all" || !slices.Equal(all.lines(), want) {
		t.Errorf("everyone's activity, scope %s =\n%s", all.Scope, strings.Join(all.lines(), "\n"))
	}
	if body := asAdmin.do(http.MethodGet, "/api/v1/activity", "", nil, http.StatusOK).Body.String(); strings.Contains(body, report) || strings.Contains(body, "海边") {
		t.Errorf("the administrator's activity reveals alice's private file %s or photo: %s", report, body)
	}
	for query, want := range map[string]string{
		"?q=" + url.QueryEscape(report): "",
		"?q=" + url.QueryEscape("体检"):   "file.uploaded by owner in private of owner: 体检记录.xlsx",
		"?category=session&q=alice":     signedIn + "\n" + failed,
		"?category=family":              "",
	} {
		if got := strings.Join(asAdmin.activity(query).lines(), "\n"); got != want {
			t.Errorf("activity%s = %s, want %s", query, got, want)
		}
	}
	mine := asAlice.activity("?actor=" + url.QueryEscape(admin.ID))
	if want := []string{
		"family.joined by alice: 妈妈",
		"photo.imported by alice: 海边.png",
		"file.uploaded by alice in shared: 家庭旅行.pdf",
		"file.uploaded by alice in private of alice: 体检报告.pdf",
		signedIn, failed,
		"user.created by owner on alice: member",
	}; mine.Scope != "self" || !slices.Equal(mine.lines(), want) {
		t.Errorf("alice's activity, scope %s =\n%s", mine.Scope, strings.Join(mine.lines(), "\n"))
	}

	// Pages of two add up to the whole log, in the same order.
	var paged []string
	for query := "?limit=2"; len(paged) < len(all.Items); {
		page := asAdmin.activity(query)
		paged = append(paged, page.lines()...)
		if page.Next == "" {
			break
		}
		query = "?limit=2&before=" + url.QueryEscape(page.Next)
	}
	if !slices.Equal(paged, all.lines()) {
		t.Errorf("paged =\n%s", strings.Join(paged, "\n"))
	}
	for _, bad := range []string{"category=kernel", "actor=user:nobody", "before=forged"} {
		resident{asAdmin}.refused(http.MethodGet, "/api/v1/activity?"+bad, "", http.StatusBadRequest, "invalid_query")
	}
	// The unredacted audit export is gone (#163).
	resident{asAdmin}.refused(http.MethodGet, "/api/v1/audit", "", http.StatusNotFound, "not_found")
}

func TestActivityLogReportsAnUnavailablePhotoLibrary(t *testing.T) {
	f := newActivityFixture(t, func(*photos.Service, *accounts.Service) http.Handler { return photosapi.New(nil, nil) })
	asAdmin := f.signIn("/api/v1/setup/admin", "owner", ownerPassword, "", http.StatusCreated)
	page := asAdmin.activity("")
	if !slices.Equal(page.Unavailable, []string{"photo"}) || !slices.Equal(page.actions(), []string{"session.signed_in", "user.created"}) {
		t.Fatalf("without photos = %+v", page)
	}
	if page := asAdmin.activity("?category=file"); len(page.Unavailable) != 0 {
		t.Fatalf("file activity reports %v unavailable", page.Unavailable)
	}
}
