package files_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/files"
)

// File tests create disposable accounts for ownership and space membership.
// Keep account creation real without paying the production hashing cost.
var fixturePasswordCost = accounts.PasswordCost{MemoryKiB: 64, Iterations: 1, Parallelism: 1}

const sharedSpace = "space:shared"

// errBrokerGone is what a call ends with when the File Broker went away
// during it: nobody knows whether it took place.
var errBrokerGone = errors.New("the file broker went away")

// filesFixture is a file service used by Alice, a member with a private space
// beside the shared one. Its clock stands still until the test moves it.
type filesFixture struct {
	t       *testing.T
	ctx     context.Context
	service *files.Service
	users   *accounts.Service
	owner   accounts.User
	alice   accounts.User
	space   accounts.Space
	// volume is the data volume and root the folder of Alice's space there.
	volume, root string
	fs           *recordingFileSystem
	store        *files.Store
	db           *sql.DB
	clock        *clocktest.Clock
}

func newFilesFixture(t *testing.T) *filesFixture {
	t.Helper()
	return newFilesFixtureOn(t, "sqlite3")
}

// newFilesFixtureOn opens the catalog through a database driver of the test.
func newFilesFixtureOn(t *testing.T, driver string) *filesFixture {
	t.Helper()
	f := &filesFixture{t: t, ctx: t.Context(), clock: clocktest.New(time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC))}
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	f.must(err)
	t.Cleanup(func() { _ = accountStore.Close() })
	f.users = accounts.NewService(accountStore, acceptingCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	f.owner, err = f.users.SetupAdministrator(f.ctx, "owner", "correct horse battery staple")
	f.must(err)
	f.alice = f.member("alice")
	f.space = findPrivateSpace(t, mustSpaces(t, f.users, f.alice))
	catalogPath := filepath.Join(t.TempDir(), "files.db")
	f.store, err = files.OpenSQLiteWithDriver(driver, catalogPath)
	f.must(err)
	t.Cleanup(func() { _ = f.store.Close() })
	f.db = catalogDB(t, catalogPath)
	f.volume = filepath.Join(t.TempDir(), "volume")
	f.root = filepath.Join(f.volume, "spaces", "private", "alice")
	f.fs = &recordingFileSystem{FileSystem: files.NewRootFileSystem(f.volume, true)}
	f.service = f.open(false)
	// The first use of a space makes its folder.
	f.ids("")
	f.must(errOf(f.service.List(f.ctx, f.alice, sharedSpace, "")))
	return f
}

// open returns a service on the fixture's volume and catalog, as after a
// restart. With reserve it keeps room free, as devices do; the disk the tests
// run on may be fuller than that.
func (f *filesFixture) open(reserve bool) *files.Service {
	return files.NewService(f.store, f.volume, f.users, f.fs, files.Options{
		DisableCapacityReserve: !reserve, AllowUnverifiedVolume: true,
		Now: func() time.Time { return f.clock.Now() },
	})
}

// errOf is the error of a call whose result does not matter.
func errOf[T any](_ T, err error) error { return err }

func (f *filesFixture) must(err error) {
	f.t.Helper()
	if err != nil {
		f.t.Fatal(err)
	}
}

func (f *filesFixture) equal(what string, got, want any) {
	f.t.Helper()
	if !reflect.DeepEqual(got, want) {
		f.t.Errorf("%s =\n%v\nwant\n%v", what, got, want)
	}
}

// These run one operation as Alice and return its error.

func (f *filesFixture) tryMkdir(spaceID, parentID, name string) error {
	return errOf(f.service.CreateDirectory(f.ctx, f.alice, spaceID, parentID, name))
}

func (f *filesFixture) tryUpload(spaceID, parentID, name string, body io.Reader) error {
	return errOf(f.service.Upload(f.ctx, f.alice, spaceID, parentID, name, body))
}

func (f *filesFixture) tryBegin(request files.UploadRequest) error {
	return errOf(f.service.BeginUpload(f.ctx, f.alice, request))
}

func (f *filesFixture) tryMove(entryID, spaceID, parentID, name string) error {
	return errOf(f.service.Move(f.ctx, f.alice, entryID, spaceID, parentID, name))
}

func (f *filesFixture) tryCopy(entryID, spaceID, parentID, name string) error {
	return errOf(f.service.Copy(f.ctx, f.alice, entryID, spaceID, parentID, name))
}

func (f *filesFixture) tryRestore(trashID, parentID, name string, conflict files.ConflictPolicy) error {
	return errOf(f.service.Restore(f.ctx, f.alice, trashID, parentID, name, conflict))
}

func (f *filesFixture) member(name string) accounts.User {
	f.t.Helper()
	user, err := f.users.CreateMember(f.ctx, f.owner, name, name+" password for testing")
	f.must(err)
	return user
}

func (f *filesFixture) mkdir(parentID, name string) files.Entry {
	f.t.Helper()
	entry, err := f.service.CreateDirectory(f.ctx, f.alice, f.space.ID, parentID, name)
	f.must(err)
	return entry
}

func (f *filesFixture) upload(parentID, name, content string) files.Entry {
	f.t.Helper()
	return f.uploadTo(f.space.ID, parentID, name, content)
}

func (f *filesFixture) uploadTo(spaceID, parentID, name, content string) files.Entry {
	f.t.Helper()
	entry, err := f.service.Upload(f.ctx, f.alice, spaceID, parentID, name, strings.NewReader(content))
	f.must(err)
	return entry
}

// project makes 项目 with two files and a folder, and returns the IDs by path.
func (f *filesFixture) project() map[string]string {
	f.t.Helper()
	folder := f.mkdir("", "项目")
	f.upload(folder.ID, "计划.txt", "plan")
	f.upload(f.mkdir(folder.ID, "资料").ID, "预算.txt", "budget")
	return f.catalog()
}

// begin starts a resumable upload to Alice's space and sends all its bytes,
// in two parts. It asks about a taken name unless the request says otherwise.
func (f *filesFixture) begin(request files.UploadRequest, content string) *files.PendingUpload {
	f.t.Helper()
	request.SpaceID, request.Size = f.space.ID, int64(len(content))
	if request.Conflict == "" {
		request.Conflict = files.ConflictAsk
	}
	upload, err := f.service.BeginUpload(f.ctx, f.alice, request)
	f.must(err)
	for _, part := range []string{content[:len(content)/2], content[len(content)/2:]} {
		f.must(errOf(f.service.WriteUpload(f.ctx, upload, upload.Offset(), strings.NewReader(part))))
	}
	return upload
}

func (f *filesFixture) commit(upload *files.PendingUpload) files.CommittedUpload {
	f.t.Helper()
	saved, err := f.service.CommitUpload(f.ctx, f.alice, upload)
	f.must(err)
	return saved
}

func (f *filesFixture) send(request files.UploadRequest, content string) files.CommittedUpload {
	f.t.Helper()
	return f.commit(f.begin(request, content))
}

func (f *filesFixture) remove(entryID string) files.TrashItem {
	f.t.Helper()
	item, err := f.service.DeleteByID(f.ctx, f.alice, entryID)
	f.must(err)
	return item
}

func (f *filesFixture) restore(item files.TrashItem, conflict files.ConflictPolicy) files.Restored {
	f.t.Helper()
	restored, err := f.service.Restore(f.ctx, f.alice, item.ID, "", "", conflict)
	f.must(err)
	return restored
}

func (f *filesFixture) trash() []files.TrashItem {
	f.t.Helper()
	items, err := f.service.ListTrash(f.ctx, f.alice)
	f.must(err)
	return items
}

// ids lists a folder of Alice's space as name → ID.
func (f *filesFixture) ids(parentID string) map[string]string {
	f.t.Helper()
	entries, err := f.service.List(f.ctx, f.alice, f.space.ID, parentID)
	f.must(err)
	ids := map[string]string{}
	for _, entry := range entries {
		ids[entry.Name] = entry.ID
	}
	return ids
}

// tree reads what is below a folder of Alice's space as path → ID.
func (f *filesFixture) tree(directoryID string) map[string]string {
	f.t.Helper()
	entries, err := f.service.Tree(f.ctx, f.alice, f.space.ID, directoryID)
	f.must(err)
	ids := map[string]string{}
	for _, entry := range entries {
		ids[entry.Path] = entry.ID
	}
	return ids
}

// catalog is Alice's space as path → ID, as the catalog has it now.
func (f *filesFixture) catalog() map[string]string {
	f.t.Helper()
	ids := map[string]string{}
	for _, row := range f.rows("SELECT id, relative_path FROM entries WHERE space_id = ? AND trashed = 0", f.space.ID) {
		id, path, _ := strings.Cut(row, "|")
		ids[path] = id
	}
	return ids
}

func (f *filesFixture) content(entryID string) string {
	f.t.Helper()
	content, err := f.service.OpenContent(f.ctx, f.alice, entryID)
	f.must(err)
	defer func() { _ = content.Reader.Close() }()
	data, err := io.ReadAll(content.Reader)
	f.must(err)
	return string(data)
}

// smb writes a file the way an SMB client does, without A-NAS.
func (f *filesFixture) smb(relative, content string) {
	f.t.Helper()
	full := filepath.Join(f.root, relative)
	f.must(os.MkdirAll(filepath.Dir(full), 0o700))
	f.must(os.WriteFile(full, []byte(content), 0o600))
}

func (f *filesFixture) smbRename(from, to string) {
	f.t.Helper()
	f.must(os.MkdirAll(filepath.Dir(filepath.Join(f.root, to)), 0o700))
	f.must(os.Rename(filepath.Join(f.root, from), filepath.Join(f.root, to)))
}

// onDisk is what a folder holds, as path → content and "/" for folders. It
// leaves the recycle bin out, but not what an operation forgot to clean up.
func (f *filesFixture) onDisk(root string) map[string]string {
	f.t.Helper()
	return filesBelow(f.t, root, ".a-nas-trash")
}

func filesBelow(t *testing.T, root, skip string) map[string]string {
	t.Helper()
	found := map[string]string{}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || path == root {
			return err
		}
		if entry.Name() == skip {
			return filepath.SkipDir
		}
		relative, err := filepath.Rel(root, path)
		if err != nil || entry.IsDir() {
			found[relative] = "/"
			return err
		}
		content, err := os.ReadFile(path)
		found[relative] = string(content)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// holds checks that Alice's space holds exactly these files and folders, on
// the disk and in the catalog, which is not reconciled for it.
func (f *filesFixture) holds(want map[string]string) {
	f.t.Helper()
	f.equal("the space", f.onDisk(f.root), want)
	catalogued := map[string]string{}
	for path := range f.catalog() {
		catalogued[path] = want[path]
	}
	f.equal("the catalog", catalogued, want)
}

// refused checks that an operation ends with the error want and changes
// neither a file nor a row.
func (f *filesFixture) refused(what string, want error, run func() error) {
	f.t.Helper()
	state := func() []string {
		var state []string
		for path, content := range filesBelow(f.t, f.volume, "") {
			state = append(state, path+" = "+content)
		}
		slices.Sort(state)
		for _, table := range []string{"entries", "trash", "audit_events"} {
			state = append(state, f.rows("SELECT * FROM "+table+" ORDER BY id")...)
		}
		return state
	}
	before := state()
	if err := run(); !errors.Is(err, want) {
		f.t.Errorf("%s: error = %v, want %v", what, err, want)
	}
	f.equal(what+": the volume and the catalog", state(), before)
}

func (f *filesFixture) rows(query string, args ...any) []string {
	f.t.Helper()
	return catalogRows(f.t, f.db, query, args...)
}

// catalogRows returns each row of a query as its columns joined by "|".
func catalogRows(t *testing.T, db *sql.DB, query string, args ...any) []string {
	t.Helper()
	rows, err := db.Query(query, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	columns, err := rows.Columns()
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	for rows.Next() {
		values, targets := make([]any, len(columns)), make([]any, len(columns))
		for index := range values {
			targets[index] = &values[index]
		}
		if err := rows.Scan(targets...); err != nil {
			t.Fatal(err)
		}
		texts := make([]string, len(values))
		for index, value := range values {
			texts[index] = fmt.Sprint(value)
		}
		found = append(found, strings.Join(texts, "|"))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return found
}

func catalogDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func mustSpaces(t *testing.T, service *accounts.Service, user accounts.User) []accounts.Space {
	t.Helper()
	spaces, err := service.ListSpaces(context.Background(), user)
	if err != nil {
		t.Fatal(err)
	}
	return spaces
}

func inodeOf(t *testing.T, path string) uint64 {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Sys().(*syscall.Stat_t).Ino
}

// countEntryWrites counts every row inserted, updated or deleted in
// entries, through triggers that the service's own connection runs too.
func countEntryWrites(t *testing.T, db *sql.DB) func() int {
	t.Helper()
	if _, err := db.Exec(`CREATE TABLE test_writes(n INTEGER NOT NULL);
INSERT INTO test_writes VALUES(0);
CREATE TRIGGER test_entries_inserted AFTER INSERT ON entries BEGIN UPDATE test_writes SET n = n + 1; END;
CREATE TRIGGER test_entries_updated AFTER UPDATE ON entries BEGIN UPDATE test_writes SET n = n + 1; END;
CREATE TRIGGER test_entries_deleted AFTER DELETE ON entries BEGIN UPDATE test_writes SET n = n + 1; END;`); err != nil {
		t.Fatal(err)
	}
	return func() int {
		t.Helper()
		var n int
		if err := db.QueryRow("SELECT n FROM test_writes").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
}

// recordingFileSystem records the scans a service makes, each of which is in
// production a File Broker round trip that carries every entry it found, and
// lets a test act in the middle of one operation.
type recordingFileSystem struct {
	files.FileSystem
	mu    sync.Mutex
	scans []recordedScan
	// What the test does next, once: see onScan, onCreate and onRename.
	scanPath   string
	scanned    func([]files.ScanEntry) []files.ScanEntry
	created    func(path string)
	renamePart string
	rename     func(to string, move func() error) error
}

type recordedScan struct {
	path    string
	shallow bool
	entries int
}

// onScan runs step when the folder at path has next been read, before the
// service gets the entries step returns.
func (r *recordingFileSystem) onScan(path string, step func([]files.ScanEntry) []files.ScanEntry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.scanPath, r.scanned = path, step
}

// onCreate runs step when the service has next made a folder, a temporary
// file or a copy.
func (r *recordingFileSystem) onCreate(step func(path string)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.created = step
}

// onRename runs step instead of the next rename to a path that contains part.
func (r *recordingFileSystem) onRename(part string, step func(to string, move func() error) error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.renamePart, r.rename = part, step
}

func (r *recordingFileSystem) Scan(ctx context.Context, path string, skip files.ScanSkip) ([]files.ScanEntry, error) {
	entries, err := r.FileSystem.Scan(ctx, path, skip)
	r.mu.Lock()
	r.scans = append(r.scans, recordedScan{path: path, shallow: skip.Shallow, entries: len(entries)})
	step := r.scanned
	if path != r.scanPath {
		step = nil
	}
	if step != nil {
		r.scanned = nil
	}
	r.mu.Unlock()
	if step != nil {
		entries = step(entries)
	}
	return entries, err
}

func (r *recordingFileSystem) Rename(ctx context.Context, from, to string) error {
	move := func() error { return r.FileSystem.Rename(ctx, from, to) }
	r.mu.Lock()
	step := r.rename
	if step == nil || !strings.Contains(to, r.renamePart) {
		r.mu.Unlock()
		return move()
	}
	r.rename = nil
	r.mu.Unlock()
	return step(to, move)
}

func (r *recordingFileSystem) Mkdir(ctx context.Context, path string) error {
	return r.made(path, r.FileSystem.Mkdir(ctx, path))
}

func (r *recordingFileSystem) Copy(ctx context.Context, from, to string) error {
	return r.made(to, r.FileSystem.Copy(ctx, from, to))
}

func (r *recordingFileSystem) CreateTemp(ctx context.Context, dir, prefix string) (*os.File, string, error) {
	file, path, err := r.FileSystem.CreateTemp(ctx, dir, prefix)
	return file, path, r.made(path, err)
}

func (r *recordingFileSystem) made(path string, err error) error {
	r.mu.Lock()
	step := r.created
	r.created = nil
	r.mu.Unlock()
	if step != nil && err == nil {
		step(path)
	}
	return err
}

// take returns the scans recorded since the last call.
func (r *recordingFileSystem) take() []recordedScan {
	r.mu.Lock()
	defer r.mu.Unlock()
	scans := r.scans
	r.scans = nil
	return scans
}
