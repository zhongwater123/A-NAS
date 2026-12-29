package transfers

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/filesystem"
)

// fixture is a transfer service over real files and databases. Tests that
// wait use it in a synctest bubble, where time passes at once.
type fixture struct {
	accounts   *accounts.Service
	files      *files.Service
	service    *Service
	disk       *disk
	path       string // of transfers.db
	root       string // of the shared space
	alice, bob accounts.User
	shared     accounts.Space
	sessions   []accounts.Session
	changed    []string
}

// disk is a fixture's file system, as a File Broker offers it.
type disk struct {
	files.FileSystem
	// rename, when set, answers instead of the rename that gives an upload its
	// name, which it may do itself.
	rename func(ctx context.Context, rename func() error) error
	// closed is the name of the folders that the user may not list.
	closed string
}

func (d *disk) Rename(ctx context.Context, from, to string) error {
	rename := func() error { return d.FileSystem.Rename(ctx, from, to) }
	if d.rename == nil || !strings.Contains(from, ".a-nas-upload-") {
		return rename()
	}
	return d.rename(ctx, rename)
}

func (d *disk) Scan(ctx context.Context, path string, skip filesystem.ScanSkip) ([]filesystem.ScanEntry, error) {
	entries, err := d.FileSystem.Scan(ctx, path, skip)
	for index := range entries {
		entries[index].Unlisted = entries[index].Info.Name == d.closed
	}
	return entries, err
}

type credentials struct{}

func (credentials) SetCredential(context.Context, accounts.CredentialRequest) error { return nil }
func (credentials) DisableCredential(context.Context, string) error                 { return nil }

func newFixture(t *testing.T) *fixture {
	t.Helper()
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = accountStore.Close() })
	f := &fixture{path: filepath.Join(t.TempDir(), "transfers.db")}
	f.accounts = accounts.NewService(accountStore, credentials{}, accounts.Options{
		PasswordCost: accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1},
	})
	admin, err := f.accounts.SetupAdministrator(t.Context(), "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if f.alice, err = f.accounts.CreateMember(t.Context(), admin, "alice", "alice password for testing"); err != nil {
		t.Fatal(err)
	}
	if f.bob, err = f.accounts.CreateMember(t.Context(), admin, "bob", "bob password for testing"); err != nil {
		t.Fatal(err)
	}
	spaces, err := f.accounts.ListSpaces(t.Context(), f.alice)
	if err != nil {
		t.Fatal(err)
	}
	for _, space := range spaces {
		if space.Kind == accounts.SpaceKindShared {
			f.shared = space
		}
	}
	catalog, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	volume := filepath.Join(t.TempDir(), "volume")
	f.root = filepath.Join(volume, "spaces", "shared")
	f.disk = &disk{FileSystem: files.NewRootFileSystem(volume, true)}
	f.files = files.NewService(catalog, volume, f.accounts, f.disk, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	f.open(t)
	return f
}

// inBubble runs a test with a fixture where time passes at once.
func inBubble(t *testing.T, name string, test func(t *testing.T, f *fixture)) {
	t.Run(name, func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) { test(t, newFixture(t)) })
	})
}

func (f *fixture) open(t *testing.T) {
	t.Helper()
	service, err := Open(f.path, f.files, f.accounts, Options{
		Logger:   slog.New(slog.DiscardHandler),
		Sessions: func(context.Context) []accounts.Session { return f.sessions },
		FilesChanged: func(_ context.Context, user accounts.User, spaceID string) {
			f.changed = append(f.changed, user.Username+" "+spaceID)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	f.service = service
}

// start begins the service's maintenance, which stop ends.
func (f *fixture) start(t *testing.T) (stop func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.service.Run(ctx)
	}()
	return func() {
		cancel()
		<-done
	}
}

// run lets the service maintain itself for a while and finish what it began.
func (f *fixture) run(t *testing.T, while time.Duration) {
	t.Helper()
	stop := f.start(t)
	time.Sleep(while)
	synctest.Wait()
	stop()
	f.service.saves.Wait()
}

func (f *fixture) reopen(t *testing.T) {
	t.Helper()
	must(t, f.service.Close())
	f.open(t)
}

func (f *fixture) execute(t *testing.T, statement string) {
	t.Helper()
	must(t, errorOf(f.service.store.db.ExecContext(t.Context(), statement)))
}

// refuse makes the database refuse to update a transfer when a condition
// holds, until accept is called.
func (f *fixture) refuse(t *testing.T, condition string) (accept func()) {
	t.Helper()
	f.execute(t, "CREATE TRIGGER refused BEFORE UPDATE ON transfers WHEN "+condition+" BEGIN SELECT RAISE(ABORT, 'refused'); END")
	return func() { f.execute(t, "DROP TRIGGER refused") }
}

// put saves a file in the shared space without a transfer.
func (f *fixture) put(t *testing.T, folderID, name, content string) files.Entry {
	t.Helper()
	entry, err := f.files.Upload(t.Context(), f.alice, f.shared.ID, folderID, name, strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	return entry
}

func (f *fixture) folder(t *testing.T, parentID, name string) files.Entry {
	t.Helper()
	entry, err := f.files.CreateDirectory(t.Context(), f.alice, f.shared.ID, parentID, name)
	if err != nil {
		t.Fatal(err)
	}
	return entry
}

// begin opens an upload of alice's to the shared space.
func (f *fixture) begin(t *testing.T, name string, size int, conflict files.ConflictPolicy) Transfer {
	t.Helper()
	upload, err := f.service.BeginUpload(t.Context(), f.alice, UploadRequest{
		SpaceID: f.shared.ID, Name: name, Size: int64(size), Conflict: conflict,
	})
	if err != nil {
		t.Fatal(err)
	}
	return upload
}

func (f *fixture) write(t *testing.T, id string, offset int64, part string) {
	t.Helper()
	if count, err := f.service.WriteUpload(t.Context(), f.alice, id, offset, strings.NewReader(part)); err != nil || count != int64(len(part)) {
		t.Fatalf("WriteUpload(%d) = %d, %v", offset, count, err)
	}
}

// receive sends a whole upload, which is not saved yet.
func (f *fixture) receive(t *testing.T, name, content string, conflict files.ConflictPolicy) Transfer {
	t.Helper()
	upload := f.begin(t, name, len(content), conflict)
	f.write(t, upload.ID, 0, content)
	upload.TransferredBytes = int64(len(content))
	return upload
}

func (f *fixture) finish(t *testing.T, id string) error {
	t.Helper()
	return errorOf(f.service.FinishUpload(t.Context(), f.alice, id))
}

// listed is one of alice's transfers as every browser of hers sees it.
func (f *fixture) listed(t *testing.T, id string) Transfer {
	t.Helper()
	transfers, err := f.service.List(t.Context(), f.alice)
	if err != nil {
		t.Fatal(err)
	}
	for _, transfer := range transfers {
		if transfer.ID == id {
			return transfer
		}
	}
	t.Fatalf("%s is not listed", id)
	return Transfer{}
}

// wantList checks which transfers a user sees, the newest first, and returns
// what they see of them.
func (f *fixture) wantList(t *testing.T, user accounts.User, ids ...string) string {
	t.Helper()
	transfers, err := f.service.List(t.Context(), user)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, transfer := range transfers {
		got = append(got, transfer.ID)
	}
	if !slices.Equal(got, ids) {
		t.Fatalf("%s sees %v, want %v", user.Username, got, ids)
	}
	return described(t, transfers...)
}

// wantRows checks which transfers of all users are stored, the newest first.
func (f *fixture) wantRows(t *testing.T, ids ...string) {
	t.Helper()
	var got string
	must(t, f.service.store.db.QueryRowContext(t.Context(),
		"SELECT group_concat(id, ' ') FROM (SELECT id FROM transfers ORDER BY created_at DESC)").Scan(&got))
	if want := strings.Join(ids, " "); got != want {
		t.Fatalf("stored are %s\nwant       %s", got, want)
	}
}

// wantListed checks what every browser of alice's sees of a transfer.
func (f *fixture) wantListed(t *testing.T, id string, state State, code string) {
	t.Helper()
	got := f.listed(t, id)
	if got.Error == nil {
		got.Error = &Failure{}
	}
	if got.State != state || got.Error.Code != code {
		t.Fatalf("listed as %s %q, want %s %q", got.State, got.Error.Code, state, code)
	}
}

// wantStored compares a whole transfer of alice's in the database, which is
// what a restart finds. A transfer that ended may have done so at any time
// when want does not say when.
func (f *fixture) wantStored(t *testing.T, want Transfer) {
	t.Helper()
	got, err := f.service.store.get(t.Context(), f.alice.ID, want.ID)
	if err != nil {
		t.Fatal(err)
	}
	if want.State.finished() && want.FinishedAt == nil && got.FinishedAt != nil {
		want.FinishedAt, want.UpdatedAt = got.FinishedAt, *got.FinishedAt
	}
	got.decorate()
	wantSame(t, got, want)
}

func wantSame(t *testing.T, got, want Transfer) {
	t.Helper()
	if got, want := described(t, got), described(t, want); got != want {
		t.Fatalf("transfer = %s\nwant       %s", got, want)
	}
}

// described is what clients read of transfers, but for the wording of errors.
func described(t *testing.T, transfers ...Transfer) string {
	t.Helper()
	var texts []string
	for _, transfer := range transfers {
		transfer.CreatedAt, transfer.UpdatedAt = transfer.CreatedAt.UTC(), transfer.UpdatedAt.UTC()
		if transfer.FinishedAt != nil {
			at := transfer.FinishedAt.UTC()
			transfer.FinishedAt = &at
		}
		if transfer.Error != nil {
			transfer.Error = &Failure{Code: transfer.Error.Code}
		}
		text, err := json.Marshal(transfer)
		if err != nil {
			t.Fatal(err)
		}
		texts = append(texts, string(text))
	}
	return strings.Join(texts, "\n")
}

// onlyEntry is the one entry of the shared space.
func (f *fixture) onlyEntry(t *testing.T) files.Entry {
	t.Helper()
	entries, err := f.files.List(t.Context(), f.alice, f.shared.ID, "")
	if err != nil || len(entries) != 1 {
		t.Fatalf("the space holds %v, %v; want one entry", entries, err)
	}
	return entries[0]
}

// wantFolder checks every file in the shared space's folder, and how many temporaries
// uploads have left there.
func (f *fixture) wantFolder(t *testing.T, temporaries int, want map[string]string) {
	t.Helper()
	entries, err := os.ReadDir(f.root)
	if err != nil {
		t.Fatal(err)
	}
	got, left := map[string]string{}, 0
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".a-nas-upload-") {
			left++
			continue
		}
		if entry.Name() == ".a-nas-trash" {
			continue
		}
		content, err := os.ReadFile(filepath.Join(f.root, entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		got[entry.Name()] = string(content)
	}
	if !maps.Equal(got, want) || left != temporaries {
		t.Fatalf("the folder holds %q and %d temporaries, want %q and %d", got, left, want, temporaries)
	}
}

// answerLost renames, and goes away before it says so.
func answerLost(_ context.Context, rename func() error) error {
	return errors.Join(rename(), errors.New("the file broker went away"))
}

// refusing never renames.
func refusing(err error) func(context.Context, func() error) error {
	return func(context.Context, func() error) error { return err }
}

// errorOf is the error of a call whose other result does not matter.
func errorOf[T any](_ T, err error) error { return err }

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantError(t *testing.T, what string, got, want error) {
	t.Helper()
	if !errors.Is(got, want) {
		t.Fatalf("%s = %v, want %v", what, got, want)
	}
}

// HTTPFixture is a service with one saved upload of its owner's, for the
// tests of its answers over HTTP in package transfers_test.
type HTTPFixture struct {
	Service *Service
	Owner   accounts.User
	SpaceID string
	SavedID string
	// Execute changes the database, LoseAnswers has the File Broker save
	// uploads and go away before it says so, and WantFolder checks every file.
	Execute     func(statement string)
	LoseAnswers func()
	WantFolder  func(want map[string]string)
}

func NewHTTPFixture(t *testing.T) HTTPFixture {
	t.Helper()
	f := newFixture(t)
	saved := f.receive(t, "a.txt", "abcdef", files.ConflictAsk)
	must(t, f.finish(t, saved.ID))
	return HTTPFixture{
		Service: f.service, Owner: f.alice, SpaceID: f.shared.ID, SavedID: saved.ID,
		Execute:     func(statement string) { f.execute(t, statement) },
		LoseAnswers: func() { f.disk.rename = answerLost },
		WantFolder:  func(want map[string]string) { f.wantFolder(t, 0, want) },
	}
}
