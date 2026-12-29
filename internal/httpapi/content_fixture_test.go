package httpapi_test

import (
	"bytes"
	"context"
	"log/slog"
	"maps"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

const contentPassword = "correct horse battery staple"

// contentProduct is the product API of one device with the content service a
// test adds to it, and two browsers signed in: the administrator owner's and
// the member alice's. Every exchange is checked against the contract
// (checkedProduct); that each operation wants a session, a CSRF token and
// the right role is what routes_test.go checks, for all of them.
type contentProduct struct {
	dir      string // holds the databases and stores of the services
	volume   string // holds the files
	users    *accounts.Store
	accounts *accounts.Service
	files    *files.Service
	handler  http.Handler

	owner, alice         contentClient
	ownerUser, aliceUser accounts.User
	// private is the owner's own space.
	shared, private, alicePrivate accounts.Space
}

// newContentProduct makes the device. add, if any, opens services in p.dir
// and gives them to the product, before anyone signs in.
func newContentProduct(t *testing.T, options files.Options, add func(p *contentProduct, to *httpapi.ProductDependencies)) *contentProduct {
	t.Helper()
	ctx := context.Background()
	p := &contentProduct{dir: t.TempDir()}
	p.volume = filepath.Join(p.dir, "volume")
	var err error
	if p.users, err = accounts.OpenSQLite(filepath.Join(p.dir, "control.db")); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.users.Close() })
	p.accounts = accounts.NewService(p.users, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	catalog, err := files.OpenSQLite(filepath.Join(p.dir, "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	options.DisableCapacityReserve, options.AllowUnverifiedVolume = true, true
	p.files = files.NewLocalService(catalog, p.volume, p.accounts, options)

	if p.ownerUser, err = p.accounts.SetupAdministrator(ctx, "owner", contentPassword); err != nil {
		t.Fatal(err)
	}
	if p.aliceUser, err = p.accounts.CreateMember(ctx, p.ownerUser, "alice", contentPassword); err != nil {
		t.Fatal(err)
	}
	p.shared, p.private = p.spacesOf(t, p.ownerUser)
	_, p.alicePrivate = p.spacesOf(t, p.aliceUser)

	dependencies := httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated,
		Accounts: p.accounts, Files: p.files, Logger: slog.New(slog.DiscardHandler),
	}
	if add != nil {
		add(p, &dependencies)
	}
	p.handler = checkedProduct(t, dependencies)
	p.owner, p.alice = p.browser(t, "owner", contentPassword), p.browser(t, "alice", contentPassword)
	return p
}

// spacesOf returns the shared space and the user's own.
func (p *contentProduct) spacesOf(t *testing.T, user accounts.User) (shared, private accounts.Space) {
	t.Helper()
	spaces, err := p.accounts.ListSpaces(context.Background(), user)
	if err != nil {
		t.Fatal(err)
	}
	for _, space := range spaces {
		if space.Kind == accounts.SpaceKindShared {
			shared = space
		} else {
			private = space
		}
	}
	return shared, private
}

// browser signs in.
func (p *contentProduct) browser(t *testing.T, username, password string) contentClient {
	t.Helper()
	account := signIn(t, p.handler, username, password)
	return contentClient{&contractClient{t: t, handler: p.handler, cookie: account.cookie, csrf: account.csrf}}
}

// join gives username an account and signs in with it.
func (p *contentProduct) join(t *testing.T, username string) contentClient {
	t.Helper()
	if _, err := p.accounts.CreateMember(context.Background(), p.ownerUser, username, contentPassword); err != nil {
		t.Fatal(err)
	}
	return p.browser(t, username, contentPassword)
}

// write puts a file into a space as SMB does. The name starts with the
// space's folder on the volume: "shared" or "private/<username>".
func (p *contentProduct) write(t *testing.T, name string, content []byte) {
	t.Helper()
	target := filepath.Join(p.volume, "spaces", filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, content, 0o644); err != nil {
		t.Fatal(err)
	}
}

// openPhotos opens a photo library in p.dir and returns it with its API as
// development serves it, confirming each session itself.
func (p *contentProduct) openPhotos(t *testing.T, media photos.MediaDecoder) (*photos.Service, http.Handler) {
	t.Helper()
	service, err := photos.Open(filepath.Join(p.dir, "photos"), photos.Options{DisableCapacityReserve: true, Media: media})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service, localPhotos(t, service, p.sessions(t))
}

// sessions reads the device's sessions as development does.
func (p *contentProduct) sessions(t *testing.T) *accounts.SessionDirectory {
	t.Helper()
	return sessionDirectory(t, filepath.Join(p.dir, "control.db"))
}

// sessionDirectory reads the sessions of the account store at controlDB, as
// development does.
func sessionDirectory(t *testing.T, controlDB string) *accounts.SessionDirectory {
	t.Helper()
	sessions := accounts.NewSessionDirectory(controlDB)
	t.Cleanup(func() { _ = sessions.Close() })
	return sessions
}

// contentClient is a browser that may also be refused.
type contentClient struct{ *contractClient }

// send sends a request and returns whatever the answer is. Unlike do, it
// takes a request that the contract rules out.
func (c contentClient) send(method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	recorder := httptest.NewRecorder()
	c.handler.ServeHTTP(recorder, c.request(method, path, body, headers))
	return recorder
}

// refused sends a request that must be answered with an error status and
// its code.
func (c contentClient) refused(method, path, body string, status int, code string) {
	c.t.Helper()
	if answer := c.send(method, path, body, nil); answer.Code != status || answerCode(answer) != code {
		c.t.Errorf("%s %s %s = %d %s, want %d %s", method, path, body, answer.Code, answer.Body, status, code)
	}
}

// contentForm is a form of text fields and one file, with the headers that
// send it.
func contentForm(t *testing.T, fields map[string]string, name, contentType string, content []byte) (string, map[string]string) {
	t.Helper()
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for _, field := range slices.Sorted(maps.Keys(fields)) {
		_ = form.WriteField(field, fields[field])
	}
	part, err := form.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {multipart.FileContentDisposition("file", name)}, "Content-Type": {contentType},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write(content)
	_ = form.Close()
	return body.String(), map[string]string{"Content-Type": form.FormDataContentType()}
}

// waitForContent waits for work that a service does behind its answer.
func waitForContent(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%s did not happen", what)
		}
	}
}
