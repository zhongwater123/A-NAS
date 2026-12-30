// Package files owns Policy-checked access to ordinary A-NAS file spaces.
package files

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/capacity"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

var (
	ErrConflict           = errors.New("file entry already exists")
	ErrDestinationChanged = errors.New("destination changed during copy")
	ErrInvalidQuery       = errors.New("search text must hold 1 to 100 characters")
	ErrInvalidSchedule    = errors.New("invalid snapshot schedule")
)

type Entry struct {
	ID         string    `json:"id"`
	SpaceID    string    `json:"spaceId"`
	ParentID   string    `json:"parentId,omitempty"`
	Name       string    `json:"name"`
	Kind       EntryKind `json:"kind"`
	SizeBytes  int64     `json:"sizeBytes"`
	ModifiedAt time.Time `json:"modifiedAt"`
}

type Content struct {
	Name        string
	SizeBytes   int64
	ModifiedAt  time.Time
	ContentType string
	Reader      *os.File
}

type TrashItem struct {
	ID      string    `json:"id"`
	EntryID string    `json:"entryId"`
	SpaceID string    `json:"spaceId"`
	Name    string    `json:"name"`
	Kind    EntryKind `json:"kind"`
	// SizeBytes totals the files the item holds, as last indexed.
	SizeBytes int64 `json:"sizeBytes"`
	// OriginalPath is the folder the item was deleted from, relative to the
	// space root and empty for the root. Restoring puts it back there, so a
	// folder that has moved since is named where it is now.
	OriginalPath string `json:"originalPath"`
	// OriginalGone says the original folder no longer exists: restoring then
	// puts the item at the space root, and OriginalPath is where the folder
	// was, or empty when that was not recorded.
	OriginalGone bool      `json:"originalGone"`
	DeletedBy    string    `json:"deletedBy"`
	DeletedAt    time.Time `json:"deletedAt"`
	// PurgeAt is when the recycle bin deletes the item for good.
	PurgeAt time.Time `json:"purgeAt"`
}

type Policy interface {
	ListSpaces(context.Context, accounts.User) ([]accounts.Space, error)
	CanAccessSpace(context.Context, accounts.User, string, bool) (bool, error)
}

type Options struct {
	Now                    func() time.Time
	DisableCapacityReserve bool
	AllowUnverifiedVolume  bool
	VolumeGuard            VolumeGuard
	SnapshotBackend        SnapshotBackend
	TrashRetention         time.Duration
	// Location is the time zone snapshot schedules are read in; it defaults
	// to the system's.
	Location *time.Location
}

type Service struct {
	store                  *Store
	volumeRoot             string
	policy                 Policy
	now                    func() time.Time
	disableCapacityReserve bool
	allowUnverifiedVolume  bool
	volumeGuard            VolumeGuard
	snapshots              SnapshotBackend
	fs                     FileSystem
	trashRetention         time.Duration
	location               *time.Location
	spaceRootsMu           sync.RWMutex
	spaceRoots             map[string]string
	// scheduledSpaces lets the development snapshot backend find spaces that
	// scheduled snapshots reach before any request prepared them.
	scheduledSpaces map[string]accounts.Space
	// temporaries holds the temporaries of pending uploads and copies by
	// name; reconciliation removes the ones nobody holds.
	temporariesMu sync.Mutex
	temporaries   map[string]struct{}
	// takingSnapshots holds the snapshots being taken. snapshotsMu also
	// orders sweeps against them (see SweepSnapshots) and guards what the
	// last sweep reported as left alone.
	snapshotsMu        sync.Mutex
	takingSnapshots    map[string]struct{}
	reportedUnrecorded int
	reportedUnfound    int
	ordersMu           sync.Mutex
	orders             map[string]*spaceOrder
	// syncFile writes a file to the disk; tests watch when it happens.
	syncFile func(*os.File) error
	// trashUndoWithin is trashUndoTimeout; tests shorten it.
	trashUndoWithin time.Duration
}

// trashUndoTimeout bounds undoing a move to the recycle bin that failed. It
// goes on when the caller's time ran out, so a File Broker that does not
// answer would otherwise hold the caller for as long as it is stuck.
const trashUndoTimeout = 10 * time.Second

// queryer is the catalog or a transaction on it.
type queryer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// NewService serves the spaces beneath volumeRoot through fsys, which
// production makes the File Broker client so that every operation runs as the
// signed-in user (ADR 0008). Without Options.SnapshotBackend snapshots fail
// as unavailable. NewLocalService is the development and test service.
func NewService(store *Store, volumeRoot string, policy Policy, fsys FileSystem, options Options) *Service {
	if fsys == nil {
		panic("files.NewService needs a FileSystem; development and tests use NewLocalService")
	}
	service := newService(store, volumeRoot, policy, fsys, options)
	if options.SnapshotBackend == nil {
		service.snapshots = unconfiguredSnapshots{}
	}
	return service
}

// NewLocalService opens the files beneath volumeRoot in this process and,
// unless Options.SnapshotBackend names another, keeps snapshots as copies in
// a directory there. Development and tests use it; production never does,
// since files must be opened as the signed-in user (ADR 0008).
func NewLocalService(store *Store, volumeRoot string, policy Policy, options Options) *Service {
	service := newService(store, volumeRoot, policy, NewRootFileSystem(volumeRoot, true), options)
	if options.SnapshotBackend == nil {
		service.snapshots = newDirectorySnapshotBackend(service.volumeRoot, service.snapshotSpaceRoot)
	}
	return service
}

func newService(store *Store, volumeRoot string, policy Policy, fsys FileSystem, options Options) *Service {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	service := &Service{
		store: store, volumeRoot: filepath.Clean(volumeRoot), policy: policy,
		now: now, disableCapacityReserve: options.DisableCapacityReserve,
		allowUnverifiedVolume: options.AllowUnverifiedVolume, volumeGuard: options.VolumeGuard,
		spaceRoots: make(map[string]string), trashRetention: options.TrashRetention, fs: fsys, snapshots: options.SnapshotBackend,
		location: options.Location, scheduledSpaces: make(map[string]accounts.Space),
		temporaries: make(map[string]struct{}), takingSnapshots: make(map[string]struct{}),
		orders: make(map[string]*spaceOrder), syncFile: (*os.File).Sync,
		trashUndoWithin: trashUndoTimeout,
	}
	if service.location == nil {
		service.location = time.Local
	}
	if service.trashRetention <= 0 {
		service.trashRetention = 30 * 24 * time.Hour
	}
	return service
}

func (s *Service) List(ctx context.Context, actor accounts.User, spaceID, parentID string) ([]Entry, error) {
	space, root, err := s.authorizedSpace(ctx, actor, spaceID, false)
	if err != nil {
		return nil, err
	}
	relative := ""
	if parentID != "" {
		if relative, err = s.directoryScope(ctx, space, root, parentID); err != nil {
			return nil, err
		}
	}
	// Only the listed folder's children are reconciled, so listing costs
	// what the folder holds, not what the space holds (#167).
	if _, err := s.reconcile(ctx, spaceID, root, scope{id: parentID, relative: relative, shallow: true}); err != nil {
		return nil, err
	}
	rows, err := s.store.db.QueryContext(ctx, `
SELECT id, space_id, parent_id, name, kind, size_bytes, modified_at
FROM entries WHERE space_id = ? AND parent_id = ? AND trashed = 0 AND `+placed+` ORDER BY kind, name COLLATE NOCASE`, spaceID, parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []Entry
	for rows.Next() {
		entry, err := scanEntry(rows)
		if err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, rows.Err()
}

func (s *Service) ReconcileVisibleSpaces(ctx context.Context, actor accounts.User) error {
	spaces, err := s.policy.ListSpaces(ctx, actor)
	if err != nil {
		return err
	}
	for _, space := range spaces {
		_, root, err := s.authorizedSpace(ctx, actor, space.ID, false)
		if err != nil {
			return err
		}
		if !s.order(space.ID).wholeFresh(s.now()) {
			if err := s.reconcileWhole(ctx, space, root); err != nil {
				return err
			}
		}
		if err := s.purgeExpiredTrash(ctx, actor.ID, space.ID, root); err != nil {
			return err
		}
		if err := s.reconcileSambaTrash(ctx, actor, space, root); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) OpenContent(ctx context.Context, actor accounts.User, entryID string) (Content, error) {
	var spaceID string
	if err := s.store.db.QueryRowContext(ctx, "SELECT space_id FROM entries WHERE id = ? AND trashed = 0", entryID).Scan(&spaceID); errors.Is(err, sql.ErrNoRows) {
		return Content{}, ErrNotFound
	} else if err != nil {
		return Content{}, err
	}
	_, root, err := s.authorizedSpace(ctx, actor, spaceID, false)
	if err != nil {
		return Content{}, err
	}
	entry, path, err := s.entryPath(ctx, root, spaceID, entryID)
	if err != nil {
		return Content{}, err
	}
	if entry.Kind != EntryKindFile {
		return Content{}, ErrUnsupportedType
	}
	reader, err := s.fs.Open(ctx, path)
	if err != nil {
		return Content{}, err
	}
	return Content{Name: entry.Name, SizeBytes: entry.SizeBytes, ModifiedAt: entry.ModifiedAt, Reader: reader}, nil
}

func (s *Service) Delete(ctx context.Context, actor accounts.User, spaceID, entryID string) (TrashItem, error) {
	return s.trashEntry(ctx, actor, spaceID, entryID, true, nil)
}

// trashEntry moves an entry to the actor's recycle bin. Files and rows cannot
// change together, so the item's own row comes first, on the disk: when the
// move is cut short, by a restart, a power cut or a File Broker that does not
// answer, that row stays and settleTrash finds out later what became of it.
// Without it the next look at the recycle bin would take the folder's files
// for ones deleted over SMB.
func (s *Service) trashEntry(ctx context.Context, actor accounts.User, spaceID, entryID string, auditDelete bool, expected *replacedFile) (TrashItem, error) {
	_, root, err := s.authorizedSpace(ctx, actor, spaceID, true)
	if err != nil {
		return TrashItem{}, err
	}
	done, err := s.change(ctx, spaceID)
	if err != nil {
		return TrashItem{}, err
	}
	defer done()
	entry, source, err := s.entryPath(ctx, root, spaceID, entryID)
	if err != nil {
		return TrashItem{}, err
	}
	if isAgentPolicyDirectory(root, spaceID, source) {
		return TrashItem{}, ErrForbidden
	}
	trashID := s.randomID("trash")
	// Web and Samba recycle share .a-nas-trash/<username>; the Host Agent
	// prepares it with the user's ACL. Creating it here only happens on
	// development volumes without a Host Agent.
	userTrash := filepath.Join(root, ".a-nas-trash", safeSegment(actor.Username))
	if err := s.fs.MkdirAll(ctx, userTrash); err != nil {
		return TrashItem{}, err
	}
	if info, err := s.fs.Lstat(ctx, userTrash); err != nil || info.Kind != KindDirectory {
		return TrashItem{}, ErrUnsupportedType
	}
	from, _ := filepath.Rel(root, source)
	move := trashMove{
		id: trashID, relative: path.Join(".a-nas-trash", safeSegment(actor.Username), safeSegment(trashID), "content"),
		entry: entry, from: filepath.ToSlash(from), expected: expected,
	}
	destination := filepath.Join(root, filepath.FromSlash(move.relative))
	container := filepath.Dir(destination)
	if err := sqlitedb.ExecDurable(ctx, s.store.db, `
INSERT INTO trash(id, entry_id, space_id, original_parent_id, original_path, original_name, trash_relative_path, deleted_by, deleted_at)
VALUES(?,?,?,?,?,?,?,?,?)`, trashID, entry.ID, spaceID, entry.ParentID, folderOf(move.from), entry.Name, move.relative,
		actor.ID, formatTime(s.now().UTC())); err != nil {
		return TrashItem{}, err
	}
	// undo ends a deletion that failed with err. back returns the entry to
	// its place, if it moved; when that fails, the row stays.
	undo := func(err error, back func(context.Context) error) (TrashItem, error) {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.trashUndoWithin)
		defer cancel()
		if back != nil && back(cleanup) != nil {
			return TrashItem{}, &unrecordedTrash{move: move, err: err}
		}
		_ = s.dropTrash(cleanup, root, move, s.now())
		return TrashItem{}, err
	}
	if err := s.fs.Mkdir(ctx, container); err != nil {
		return undo(err, nil)
	}
	if err := s.fs.Rename(ctx, source, destination); err != nil {
		if refusedRename(err) {
			return undo(err, nil)
		}
		return undo(err, func(cleanup context.Context) error {
			_ = s.fs.Remove(cleanup, container)
			return err
		})
	}
	back := func(cleanup context.Context) error { return s.fs.Rename(cleanup, destination, source) }
	// A different writer can claim the same name between the replacement
	// check and Rename. Inspect what actually moved before changing any rows.
	if expected != nil {
		back = func(cleanup context.Context) error {
			info, err := s.fs.Lstat(cleanup, destination)
			if err != nil {
				return err
			}
			return s.undoReplacement(cleanup, root, destination, move, info)
		}
		info, err := s.fs.Lstat(ctx, destination)
		if err != nil {
			return undo(err, back)
		}
		if !expected.is(info) {
			return undo(errReplacementChanged, back)
		}
	}
	// End the transaction before undoing looks up the parent and inode.
	if err := sqlitedb.WithTx(ctx, s.store.db, func(tx *sql.Tx) error { return moveRowsToTrash(ctx, tx, move, false) }); err != nil {
		return undo(err, back)
	}
	if auditDelete {
		_ = s.audit(ctx, actor.ID, "file.trashed", spaceID, entry.ID, entry.Name)
	}
	return s.trashItem(ctx, trashID)
}

// trashMove is an entry's move to the recycle bin: the item it becomes, where
// that is, and where in the space the entry was.
type trashMove struct {
	id, relative string
	entry        Entry
	from         string
	deletedAt    string
	// expected is what a replacement may move. The item's row does not have
	// it: whoever finds the move only there goes by the entry's inode.
	expected *replacedFile
}

// unrecordedTrash is the failure of a move to the recycle bin that may have
// taken place all the same. Its item stays unsettled.
type unrecordedTrash struct {
	move trashMove
	err  error
}

func (e *unrecordedTrash) Error() string { return e.err.Error() }
func (e *unrecordedTrash) Unwrap() error { return e.err }

// moveRowsToTrash records that an entry, with everything below it, is now in
// the recycle bin. It reports sql.ErrNoRows when the entry has no row, or only
// one in another item, unless the caller knows that it is not there any more.
func moveRowsToTrash(ctx context.Context, tx *sql.Tx, move trashMove, fromAnother bool) error {
	var relative string
	var another sql.NullString
	if err := tx.QueryRowContext(ctx, "SELECT relative_path, trash_id FROM entries WHERE id = ? AND (trashed = 0 OR ?)",
		move.entry.ID, fromAnother).Scan(&relative, &another); err != nil {
		return err
	}
	from, to := below(relative)
	if _, err := tx.ExecContext(ctx, `
UPDATE entries
SET relative_path = ? || substr(relative_path, length(?) + 1), trashed = 1, trash_id = ?
WHERE space_id = ? AND trash_id IS ? AND (relative_path = ? OR relative_path >= ? AND relative_path < ?)`,
		move.relative, relative, move.id, move.entry.SpaceID, another, relative, from, to); err != nil {
		return err
	}
	// Earlier items deleted from these folders keep where the folders were.
	_, err := tx.ExecContext(ctx, `
UPDATE trash SET original_path = (
    SELECT ? || substr(p.relative_path, length(?) + 1) FROM entries p WHERE p.id = trash.original_parent_id)
WHERE original_parent_id IN (SELECT id FROM entries WHERE trash_id = ? AND kind = 'directory')`, move.from, move.relative, move.id)
	return err
}

// dropTrash forgets an item whose file is not in the recycle bin, unless it
// was deleted after before. The folder made for it goes in any case, so that a
// move still under way fails.
func (s *Service) dropTrash(ctx context.Context, root string, move trashMove, before time.Time) error {
	container := filepath.Join(root, filepath.FromSlash(path.Dir(move.relative)))
	if err := s.fs.Remove(ctx, container); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	_, err := s.store.db.ExecContext(ctx, "DELETE FROM trash WHERE id = ? AND deleted_at <= ?", move.id, formatTime(before))
	return err
}

// movesLast is how long a power cut can undo what was moved or removed on the
// data volume: Btrfs writes it to the disk every 30 seconds.
const movesLast = time.Minute

// endTrash ends an item that was restored or deleted for good. Its rows can
// reach the disk before the change of its file does, and a power cut then puts
// the file back into the recycle bin, where no row would say what it is. So
// the item of a deletion through A-NAS stays, unsettled, until settleTrash
// finds its file gone for longer than movesLast. One deleted over SMB is named
// by its path and goes at once.
func endTrash(ctx context.Context, tx *sql.Tx, trashID string, now time.Time) error {
	if _, err := tx.ExecContext(ctx, "DELETE FROM trash AS t WHERE t.id = ? AND NOT "+deletedHere, trashID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "UPDATE trash SET deleted_at = ? WHERE id = ?", formatTime(now), trashID)
	return err
}

// undoReplacement returns the object caught by a failed replacement
// to its folder. Either the folder or the name may have moved meanwhile; when
// the folder is gone it comes back at the space root, as a restored item does.
func (s *Service) undoReplacement(ctx context.Context, root, destination string, move trashMove, info FileInfo) error {
	parent, err := s.parentPath(ctx, root, move.entry.SpaceID, move.entry.ParentID)
	if errors.Is(err, ErrNotFound) && !IsLocationUnresolved(err) {
		move.entry.ParentID, parent, err = "", root, nil
	}
	if err != nil {
		return err
	}
	for number := range maxNumberedCopies + 1 {
		info.Name = restoredName(move.entry.Name, EntryKind(info.Kind), number)
		if _, taken, err := s.caseTwin(ctx, move.entry.SpaceID, move.entry.ParentID, info.Name, ""); err != nil {
			return err
		} else if taken {
			continue
		}
		target := filepath.Join(parent, info.Name)
		relative, err := filepath.Rel(root, target)
		if err != nil {
			return err
		}
		err = sqlitedb.WithTx(ctx, s.store.db, func(tx *sql.Tx) error {
			if _, err := s.registerInfo(ctx, tx, root, move.entry.SpaceID, move.entry.ParentID, filepath.ToSlash(relative), info); err != nil {
				return err
			}
			return s.fs.Rename(ctx, destination, target)
		})
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err == nil {
			_ = s.fs.Remove(ctx, filepath.Dir(destination))
		}
		return err
	}
	return ErrConflict
}

// deletedHere is the SQL condition for an item (t) of a deletion through
// A-NAS. The folder named after the item, as safeSegment writes it, tells it
// from one deleted over SMB.
const deletedHere = `(instr(t.trash_relative_path, '/' || lower(replace(t.id, ':', '')) || '/content') > 0)`

// unsettledTrash is the SQL condition for an item (t) whose rows do not say
// that it is in the recycle bin, because its entry (e) is not recorded as
// there: the deletion did not say how it ended, or the item was restored or
// deleted for good a moment ago. While a deletion is still under way that is
// no different, so only a caller that holds the space's writes may act on it.
const unsettledTrash = `(e.trash_id IS NOT t.id AND ` + deletedHere + `)`

// unsettledMoves returns the unsettled items of a space, by one account when
// deletedBy names it.
func unsettledMoves(ctx context.Context, q queryer, spaceID, deletedBy string) ([]trashMove, error) {
	rows, err := q.QueryContext(ctx, `
SELECT t.id, t.trash_relative_path, t.entry_id, t.space_id, t.original_parent_id, t.original_name, t.original_path, t.deleted_at
FROM trash t LEFT JOIN entries e ON e.id = t.entry_id
WHERE t.space_id = ?1 AND (?2 = '' OR t.deleted_by = ?2) AND `+unsettledTrash, spaceID, deletedBy)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var moves []trashMove
	for rows.Next() {
		var move trashMove
		if err := rows.Scan(&move.id, &move.relative, &move.entry.ID, &move.entry.SpaceID, &move.entry.ParentID, &move.entry.Name,
			&move.from, &move.deletedAt); err != nil {
			return nil, err
		}
		move.from = path.Join(move.from, move.entry.Name)
		moves = append(moves, move)
	}
	return moves, rows.Err()
}

// settleTrash finds out on the disk what became of an unsettled item, and
// reports whether it is in the recycle bin. What is there but is not what was
// deleted goes back. The caller's change must be in flight, or its write.
func (s *Service) settleTrash(ctx context.Context, actor accounts.User, root string, move trashMove) (bool, error) {
	var settled bool
	err := s.store.db.QueryRowContext(ctx, "SELECT NOT "+unsettledTrash+" FROM trash t LEFT JOIN entries e ON e.id = t.entry_id WHERE t.id = ?",
		move.id).Scan(&settled)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil || settled {
		return settled, err
	}
	destination := filepath.Join(root, filepath.FromSlash(move.relative))
	info, err := s.fs.Lstat(ctx, destination)
	if errors.Is(err, fs.ErrNotExist) {
		return false, s.dropTrash(ctx, root, move, s.now().Add(-movesLast))
	}
	if err != nil {
		return false, err
	}
	// The rows may have put the entry into another item since, with a folder
	// above it for example. It is where its file is.
	var inode uint64
	err = s.store.db.QueryRowContext(ctx, "SELECT inode FROM entries WHERE id = ?", move.entry.ID).Scan(&inode)
	missing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !missing {
		return false, err
	}
	// Another file may have taken the name just before the move.
	if !missing && inode != info.Inode || move.expected != nil && !move.expected.is(info) {
		if err := s.undoReplacement(ctx, root, destination, move, info); err != nil {
			return false, err
		}
		return false, s.dropTrash(ctx, root, move, s.now().Add(-movesLast))
	}
	err = sqlitedb.WithTx(ctx, s.store.db, func(tx *sql.Tx) error {
		if missing {
			if err := newInode(ctx, tx, move.entry.SpaceID, info.Inode); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO entries
(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at)
VALUES(?,?,?,?,?,?,?,?,?)`, move.entry.ID, move.entry.SpaceID, move.entry.ParentID, move.entry.Name, info.Kind, unplacedPath(move.entry.ID),
				info.Inode, info.Size, formatTime(info.ModTime)); err != nil {
				return err
			}
		}
		return moveRowsToTrash(ctx, tx, move, true)
	})
	if err != nil {
		return false, err
	}
	_ = s.audit(ctx, actor.ID, "file.trashed", move.entry.SpaceID, move.entry.ID, move.entry.Name)
	return true, nil
}

// folderOf is the folder of a space-relative path, empty for the root.
func folderOf(relative string) string {
	if folder := path.Dir(relative); folder != "." {
		return folder
	}
	return ""
}

func (s *Service) DeleteByID(ctx context.Context, actor accounts.User, entryID string) (TrashItem, error) {
	spaceID, err := s.spaceOf(ctx, entryID)
	if err != nil {
		return TrashItem{}, err
	}
	return s.Delete(ctx, actor, spaceID, entryID)
}

// spaceOf returns the space of an entry that is not in the recycle bin.
func (s *Service) spaceOf(ctx context.Context, entryID string) (string, error) {
	var spaceID string
	err := s.store.db.QueryRowContext(ctx, "SELECT space_id FROM entries WHERE id = ? AND trashed = 0", entryID).Scan(&spaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return spaceID, err
}

func (s *Service) ListTrash(ctx context.Context, actor accounts.User) ([]TrashItem, error) {
	spaces, err := s.policy.ListSpaces(ctx, actor)
	if err != nil {
		return nil, ErrForbidden
	}
	visible := make(map[string]accounts.Space, len(spaces))
	for _, space := range spaces {
		visible[space.ID] = space
		_, root, authorizeErr := s.authorizedSpace(ctx, actor, space.ID, false)
		if authorizeErr != nil {
			return nil, authorizeErr
		}
		if err := s.purgeExpiredTrash(ctx, actor.ID, space.ID, root); err != nil {
			return nil, err
		}
		if err := s.reconcileSambaTrash(ctx, actor, space, root); err != nil {
			return nil, err
		}
	}
	rows, err := s.store.db.QueryContext(ctx, listedTrashQuery, actor.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []TrashItem
	for rows.Next() {
		item, err := s.scanTrashItem(rows)
		if err != nil {
			return nil, err
		}
		// Deleted files live in the deleter's own trash directory, which no
		// one else can read (ADR 0008), so only the deleter sees them.
		if _, ok := visible[item.SpaceID]; !ok || item.DeletedBy != actor.ID {
			continue
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

// Both listing and single-item lookup read the same metadata and parent
// path, but aggregate the bytes in the item in different ways.
const trashItemFields = `t.id, t.entry_id, t.space_id, t.original_name, IFNULL(e.kind, 'file'),
    t.original_parent_id, t.original_path, p.relative_path, t.deleted_by, t.deleted_at`
const trashItemSource = `
FROM trash t
LEFT JOIN entries e ON e.id = t.entry_id
LEFT JOIN entries p ON t.original_parent_id <> '' AND p.id = t.original_parent_id AND p.trashed = 0`
const trashItemLookup = `SELECT ` + trashItemFields + `,
    (SELECT IFNULL(SUM(f.size_bytes), 0) FROM entries f WHERE f.trash_id = t.id AND f.kind = 'file')` +
	trashItemSource + ` WHERE t.id = ?`

// Listing may size many items. Read descendant bytes in one grouped scan,
// not by scanning the whole catalog separately for each folder or file.
const listedTrashQuery = `WITH sizes AS (
    SELECT f.trash_id, SUM(f.size_bytes) AS total
    FROM entries f
    WHERE f.trash_id IS NOT NULL AND f.kind = 'file'
        AND f.trash_id IN (SELECT id FROM trash WHERE deleted_by = ?1)
    GROUP BY f.trash_id
)
SELECT ` + trashItemFields + `, IFNULL(sizes.total, 0)` + trashItemSource + `
LEFT JOIN sizes ON sizes.trash_id = t.id
WHERE t.deleted_by = ?1 AND NOT ` + unsettledTrash + `
ORDER BY t.deleted_at DESC`

func (s *Service) scanTrashItem(row interface{ Scan(...any) error }) (TrashItem, error) {
	var item TrashItem
	var parentID, recordedPath, deletedAt string
	var livePath sql.NullString
	if err := row.Scan(&item.ID, &item.EntryID, &item.SpaceID, &item.Name, &item.Kind,
		&parentID, &recordedPath, &livePath, &item.DeletedBy, &deletedAt, &item.SizeBytes); err != nil {
		return TrashItem{}, err
	}
	switch {
	case livePath.Valid:
		item.OriginalPath = livePath.String
	case parentID != "" || recordedPath != "":
		// The folder was deleted or purged, or was already gone when SMB
		// recycle reported the file.
		item.OriginalPath, item.OriginalGone = recordedPath, true
	}
	item.DeletedAt, _ = time.Parse(time.RFC3339Nano, deletedAt)
	item.PurgeAt = item.DeletedAt.Add(s.trashRetention)
	return item, nil
}

func (s *Service) trashItem(ctx context.Context, trashID string) (TrashItem, error) {
	item, err := s.scanTrashItem(s.store.db.QueryRowContext(ctx, trashItemLookup, trashID))
	if errors.Is(err, sql.ErrNoRows) {
		return TrashItem{}, ErrNotFound
	}
	return item, err
}

// purgeExpiredTrash removes the actor's own expired trash items. Items in a
// trash directory the actor cannot reach are left for their owner.
func (s *Service) purgeExpiredTrash(ctx context.Context, actorID, spaceID, root string) error {
	cutoff := formatTime(s.now().UTC().Add(-s.trashRetention))
	rows, err := s.store.db.QueryContext(ctx, `SELECT t.id, t.entry_id, t.trash_relative_path, t.original_name
FROM trash t LEFT JOIN entries e ON e.id = t.entry_id
WHERE t.space_id = ? AND t.deleted_by = ? AND t.deleted_at <= ? AND NOT `+unsettledTrash, spaceID, actorID, cutoff)
	if err != nil {
		return err
	}
	defer rows.Close()
	type expiredItem struct{ id, entryID, relative, name string }
	var expired []expiredItem
	for rows.Next() {
		var item expiredItem
		if err := rows.Scan(&item.id, &item.entryID, &item.relative, &item.name); err != nil {
			return err
		}
		expired = append(expired, item)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return err
	}
	for _, item := range expired {
		trashPath := filepath.Join(root, filepath.FromSlash(item.relative))
		if !withinRoot(root, trashPath) {
			return ErrNotFound
		}
		purged, err := s.purgeTrashContent(ctx, spaceID, root, item.id, item.relative)
		if err != nil {
			return err
		}
		if purged {
			_ = s.audit(ctx, "system", "file.purged.retention", spaceID, item.entryID, item.name)
		}
	}
	return nil
}

// purgeTrashContent removes a recycle-bin item's files and then its rows. It
// reports false, leaving both, when the actor may not remove the files.
func (s *Service) purgeTrashContent(ctx context.Context, spaceID, root, trashID, trashRelative string) (bool, error) {
	done, err := s.change(ctx, spaceID)
	if err != nil {
		return false, err
	}
	defer done()
	// The rows can outlive the file: a purge stopped between the two. Samba then
	// puts the next file deleted under that name and folder at the same path. It
	// is not this item: only the rows go, and the next import gives the file its
	// own date. A Web item's path is never used again.
	var inode uint64
	if err := s.store.db.QueryRowContext(ctx, "SELECT e.inode FROM trash t JOIN entries e ON e.id = t.entry_id WHERE t.id = ?",
		trashID).Scan(&inode); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	target := filepath.Join(root, filepath.FromSlash(trashRelative))
	info, err := s.fs.Lstat(ctx, target)
	if err == nil && (info.Inode == inode || path.Base(path.Dir(trashRelative)) == safeSegment(trashID)) {
		err = s.fs.RemoveAll(ctx, target)
	}
	if errors.Is(err, ErrForbidden) || errors.Is(err, fs.ErrPermission) {
		return false, nil
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	s.removeEmptyTrashParents(ctx, root, trashRelative)
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, "DELETE FROM entries WHERE trash_id = ?", trashID); err != nil {
		return false, err
	}
	if err := endTrash(ctx, tx, trashID, s.now()); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

// reconcileSambaTrash imports files that Samba recycle moved into the actor's
// .a-nas-trash/<username>. recycle:keeptree mirrors the deleted path, so every
// file becomes its own trash item and its original directory is restored
// when it still exists. Web trash items in the same directory are skipped.
func (s *Service) reconcileSambaTrash(ctx context.Context, actor accounts.User, space accounts.Space, root string) error {
	// A Web deletion or restore in flight has moved files that its rows do
	// not record yet; importing them would split a deleted folder into
	// items of its files. The next pass sees them settled.
	order := s.order(space.ID)
	generation, ok := order.observe()
	if !ok {
		return nil
	}
	userRelative := path.Join(".a-nas-trash", safeSegment(actor.Username))
	entries, err := s.fs.Scan(ctx, filepath.Join(root, filepath.FromSlash(userRelative)), ScanSkip{})
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) || errors.Is(err, ErrForbidden) {
		return nil
	}
	if err != nil {
		return err
	}
	if !order.beginWrite(generation) {
		return nil
	}
	imported := false
	defer func() { order.endWrite(imported) }()
	known, err := s.trashPaths(ctx, space.ID)
	if err != nil {
		return err
	}
	// The items settled here stay in known, which the scan predates too.
	unsettled, err := unsettledMoves(ctx, s.store.db, space.ID, actor.ID)
	if err != nil {
		return err
	}
	containers := make(map[string]bool)
	if len(unsettled) > 0 {
		for _, item := range entries {
			if !strings.Contains(item.Path, "/") {
				containers[item.Path] = true
			}
		}
	}
	recent := formatTime(s.now().Add(-movesLast))
	var gone []any
	for _, move := range unsettled {
		// The folder made for the item is gone, so its file cannot come any
		// more, except back after a power cut.
		if !containers[path.Base(path.Dir(move.relative))] {
			if move.deletedAt <= recent {
				gone = append(gone, move.id)
			}
			continue
		}
		if _, _, err := s.authorizedSpace(ctx, actor, space.ID, true); err != nil {
			break
		}
		imported = true
		// One that cannot be settled now waits for the next pass.
		_, _ = s.settleTrash(ctx, actor, root, move)
	}
	for ids := range slices.Chunk(gone, 256) {
		if _, err := s.store.db.ExecContext(ctx, "DELETE FROM trash WHERE id IN ("+sqlitedb.Placeholders(len(ids))+")", ids...); err != nil {
			return err
		}
	}
	// A scan normally lists a directory immediately before its children.
	var recentPrefix string
	knownDirectories := make(map[string]bool)
	for _, item := range entries {
		if hasKnownSambaTrashAncestor(knownDirectories, recentPrefix, item.Path) {
			continue
		}
		trashRelative := userRelative + "/" + item.Path
		if known[trashRelative] {
			if item.Info.Kind == KindDirectory {
				knownDirectories[item.Path] = true
				recentPrefix = item.Path + "/"
			}
			continue
		}
		if item.Info.Kind != KindFile {
			continue
		}
		imported = true
		if err := s.importSambaTrashFile(ctx, space.ID, trashRelative, path.Dir(item.Path), actor.ID, item.Info); err != nil {
			return err
		}
	}
	return nil
}

// Check only exact ancestor paths. SMB names are compared byte for byte.
func hasKnownSambaTrashAncestor(directories map[string]bool, recentPrefix, relative string) bool {
	if recentPrefix == "" {
		return false
	}
	if strings.HasPrefix(relative, recentPrefix) {
		return true
	}
	for offset := 0; offset < len(relative); {
		slash := strings.IndexByte(relative[offset:], '/')
		if slash < 0 {
			break
		}
		offset += slash
		if directories[relative[:offset]] {
			return true
		}
		offset++
	}
	return false
}

func (s *Service) trashPaths(ctx context.Context, spaceID string) (map[string]bool, error) {
	rows, err := s.store.db.QueryContext(ctx, "SELECT trash_relative_path FROM trash WHERE space_id = ?", spaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	paths := make(map[string]bool)
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			return nil, err
		}
		paths[path] = true
	}
	return paths, rows.Err()
}

func (s *Service) importSambaTrashFile(ctx context.Context, spaceID, trashRelative, deletedFrom, deletedBy string, info FileInfo) error {
	originalParentID := ""
	if deletedFrom != "." {
		err := s.store.db.QueryRowContext(ctx, `SELECT id FROM entries
WHERE space_id = ? AND relative_path = ? AND kind = ? AND trashed = 0`, spaceID, deletedFrom, EntryKindDirectory).Scan(&originalParentID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	trashID := s.randomID("trash")
	entryID := s.randomID("file")
	queryErr := s.store.db.QueryRowContext(ctx, "SELECT id FROM entries WHERE space_id = ? AND inode = ? AND kind = ?",
		spaceID, info.Inode, EntryKindFile).Scan(&entryID)
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	switch {
	case queryErr == nil:
		_, err = tx.ExecContext(ctx, "UPDATE entries SET relative_path = ?, trashed = 1, trash_id = ? WHERE id = ?",
			trashRelative, trashID, entryID)
	case errors.Is(queryErr, sql.ErrNoRows):
		_, err = tx.ExecContext(ctx, `INSERT INTO entries
(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at, trashed, trash_id)
VALUES(?,?,?,?,?,?,?,?,?,1,?)`, entryID, spaceID, "", info.Name, EntryKindFile, trashRelative, info.Inode, info.Size, formatTime(info.ModTime), trashID)
	default:
		err = queryErr
	}
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO trash
(id, entry_id, space_id, original_parent_id, original_path, original_name, trash_relative_path, deleted_by, deleted_at)
VALUES(?,?,?,?,?,?,?,?,?)`, trashID, entryID, spaceID, originalParentID, folderOf(path.Join(deletedFrom, info.Name)), info.Name, trashRelative, deletedBy, formatTime(s.now().UTC())); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	_ = s.audit(ctx, deletedBy, "file.trashed.smb", spaceID, entryID, info.Name)
	return nil
}

// removeEmptyTrashParents removes directories left empty after a trash item
// is restored or purged, but never .a-nas-trash or a per-user trash
// directory: Samba recycle needs the latter to keep the Host Agent's ACL.
func (s *Service) removeEmptyTrashParents(ctx context.Context, root, trashRelative string) {
	parts := strings.Split(trashRelative, "/")
	if len(parts) < 3 || parts[0] != ".a-nas-trash" {
		return
	}
	keep := 2 // .a-nas-trash/<username>
	if len(parts[1]) > 32 {
		keep = 1 // rc.5 Web layout: .a-nas-trash/<trash-id>/content
	}
	cleanup := context.WithoutCancel(ctx)
	for depth := len(parts) - 1; depth > keep; depth-- {
		if s.fs.Remove(cleanup, filepath.Join(root, filepath.FromSlash(strings.Join(parts[:depth], "/")))) != nil {
			return
		}
	}
}

// Restored is a recycle-bin item back in its space.
type Restored struct {
	Entry
	// Replaced is set when the item took the place of a file of its name,
	// which went to the recycle bin.
	Replaced bool `json:"replaced,omitempty"`
}

// Restore puts a recycle-bin item back, in its original folder when
// targetParentID is empty, under targetName or its own name. conflict says
// what happens when that name is taken there: ConflictAsk fails with
// ErrConflict; ConflictRename keeps both, the item taking the first free
// "name (恢复).ext", "name (恢复 2).ext"…; ConflictReplace, for a file only,
// sends the file of that name to the recycle bin first. A folder in the way
// is never replaced: the file then comes back beside it, as with uploads.
func (s *Service) Restore(ctx context.Context, actor accounts.User, trashID, targetParentID, targetName string, conflict ConflictPolicy) (Restored, error) {
	switch conflict {
	case "":
		conflict = ConflictAsk
	case ConflictAsk, ConflictRename, ConflictReplace:
	default:
		return Restored{}, ErrInvalidName
	}
	var item TrashItem
	var originalParentID, trashRelative, deletedAt string
	err := s.store.db.QueryRowContext(ctx, `
SELECT t.id, t.entry_id, t.space_id, t.original_name, IFNULL(e.kind, 'file'), t.original_parent_id, t.trash_relative_path, t.deleted_by, t.deleted_at
FROM trash t LEFT JOIN entries e ON e.id = t.entry_id WHERE t.id = ? AND NOT `+unsettledTrash, trashID).Scan(
		&item.ID, &item.EntryID, &item.SpaceID, &item.Name, &item.Kind, &originalParentID, &trashRelative, &item.DeletedBy, &deletedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return Restored{}, ErrNotFound
	}
	if err != nil {
		return Restored{}, err
	}
	item.DeletedAt, _ = time.Parse(time.RFC3339Nano, deletedAt)
	if conflict == ConflictReplace && item.Kind != EntryKindFile {
		return Restored{}, ErrUnsupportedType
	}
	_, root, err := s.authorizedSpace(ctx, actor, item.SpaceID, true)
	if err != nil {
		return Restored{}, err
	}
	if item.DeletedBy != actor.ID {
		return Restored{}, ErrForbidden
	}
	done, err := s.change(ctx, item.SpaceID)
	if err != nil {
		return Restored{}, err
	}
	defer done()
	toOriginal := targetParentID == ""
	if toOriginal {
		targetParentID = originalParentID
	}
	if targetName == "" {
		targetName = item.Name
	}
	if err := checkName(targetName, item.Name); err != nil {
		return Restored{}, err
	}
	parent, err := s.parentPath(ctx, root, item.SpaceID, targetParentID)
	if errors.Is(err, ErrNotFound) && toOriginal {
		// The original folder was deleted or purged since: the item comes
		// back at the space root, as the recycle bin says beforehand.
		targetParentID, parent, err = "", root, nil
	}
	if err != nil {
		return Restored{}, err
	}
	source := filepath.Join(root, filepath.FromSlash(trashRelative))
	if !withinRoot(root, source) || !withinRoot(root, filepath.Join(parent, targetName)) {
		return Restored{}, ErrNotFound
	}
	if isAgentPolicyDirectory(root, item.SpaceID, filepath.Join(parent, targetName)) {
		return Restored{}, ErrForbidden
	}
	replaced := false
	if conflict == ConflictReplace {
		replaced, err = s.trashForReplacement(ctx, actor, item.SpaceID, root, targetParentID, parent, targetName, nil)
		if err != nil {
			// Unlike an upload, a restore has no session to retry cleanup.
			if pending, ok := errors.AsType[*unrecordedTrash](err); ok {
				cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.trashUndoWithin)
				defer cancel()
				_, settleErr := s.settleTrash(cleanup, actor, root, pending.move)
				err = errors.Join(err, settleErr)
			}
			return Restored{}, err
		}
		if parent, err = s.parentPath(ctx, root, item.SpaceID, targetParentID); err != nil {
			return Restored{}, err
		}
	}
	// Renames never replace, so a name taken in the meantime keeps both
	// unless the caller asked to be told.
	var target string
	for number := 0; ; number++ {
		if number > maxNumberedCopies || (number > 0 && conflict == ConflictAsk) {
			return Restored{}, ErrConflict
		}
		name := restoredName(targetName, item.Kind, number)
		if _, taken, err := s.caseTwin(ctx, item.SpaceID, targetParentID, name, item.EntryID); err != nil {
			return Restored{}, err
		} else if taken {
			continue
		}
		target = filepath.Join(parent, name)
		err := s.fs.Rename(ctx, source, target)
		if err == nil {
			targetName = name
			break
		}
		if !errors.Is(err, fs.ErrExist) {
			return Restored{}, err
		}
	}
	rollback := func() { _ = s.fs.Rename(context.WithoutCancel(ctx), target, source) }
	newRelative, _ := filepath.Rel(root, target)
	newRelative = filepath.ToSlash(newRelative)
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		rollback()
		return Restored{}, err
	}
	defer func() { _ = tx.Rollback() }()
	// A stale scan of an earlier version could write a row of the item back
	// to its old path in the space (#164), so its path no longer tells where
	// it is in the item. Such rows come back under a placeholder path that
	// the next reconciliation replaces by finding their inode, which keeps
	// their IDs.
	if _, err := tx.ExecContext(ctx, `
UPDATE entries SET relative_path = '.a-nas-stale/' || id, trashed = 0, trash_id = NULL
WHERE trash_id = ?1 AND id <> ?2 AND relative_path <> ?3 AND substr(relative_path, 1, length(?3) + 1) <> ?3 || '/'`,
		trashID, item.EntryID, trashRelative); err != nil {
		rollback()
		return Restored{}, err
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE entries
SET relative_path = ? || substr(relative_path, length(?) + 1), trashed = 0, trash_id = NULL
WHERE trash_id = ? AND id <> ?`, newRelative, trashRelative, trashID, item.EntryID); err != nil {
		rollback()
		return Restored{}, err
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE entries SET relative_path = ?, parent_id = ?, name = ?, trashed = 0, trash_id = NULL
WHERE id = ? AND trash_id = ?`, newRelative, targetParentID, targetName, item.EntryID, trashID); err != nil {
		rollback()
		return Restored{}, err
	}
	if err := endTrash(ctx, tx, trashID, s.now()); err != nil {
		rollback()
		return Restored{}, err
	}
	if err := tx.Commit(); err != nil {
		rollback()
		return Restored{}, err
	}
	s.removeEmptyTrashParents(ctx, root, trashRelative)
	detail := targetName
	if replaced {
		detail += " (replaced)"
	}
	_ = s.audit(ctx, actor.ID, "file.restored", item.SpaceID, item.EntryID, detail)
	entry, _, err := s.entryPath(ctx, root, item.SpaceID, item.EntryID)
	return Restored{Entry: entry, Replaced: replaced}, err
}

// restoredName is the name a restored item takes beside one already there:
// itself for 0, then "计划 (恢复).txt", "计划 (恢复 2).txt"; a folder's name
// keeps any dot it has.
func restoredName(name string, kind EntryKind, number int) string {
	switch number {
	case 0:
		return name
	case 1:
		return withSuffix(name, " (恢复)", kind == EntryKindFile)
	default:
		return withSuffix(name, fmt.Sprintf(" (恢复 %d)", number), kind == EntryKindFile)
	}
}

func (s *Service) Purge(ctx context.Context, actor accounts.User, trashID string) error {
	var item TrashItem
	var trashRelative, deletedAt string
	err := s.store.db.QueryRowContext(ctx, `
SELECT t.id, t.entry_id, t.space_id, t.original_name, t.trash_relative_path, t.deleted_by, t.deleted_at
FROM trash t LEFT JOIN entries e ON e.id = t.entry_id WHERE t.id = ? AND NOT `+unsettledTrash, trashID).Scan(
		&item.ID, &item.EntryID, &item.SpaceID, &item.Name, &trashRelative, &item.DeletedBy, &deletedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	item.DeletedAt, _ = time.Parse(time.RFC3339Nano, deletedAt)
	_, root, err := s.authorizedSpace(ctx, actor, item.SpaceID, true)
	if err != nil {
		return err
	}
	if item.DeletedBy != actor.ID {
		return ErrForbidden
	}
	trashPath := filepath.Join(root, filepath.FromSlash(trashRelative))
	if !withinRoot(root, trashPath) {
		return ErrNotFound
	}
	if purged, err := s.purgeTrashContent(ctx, item.SpaceID, root, trashID, trashRelative); err != nil {
		return err
	} else if !purged {
		return ErrForbidden
	}
	return s.audit(ctx, actor.ID, "file.purged", item.SpaceID, item.EntryID, item.Name)
}

// Move moves an entry to a folder of its own space or, given targetSpaceID,
// of another space. Spaces are separate Btrfs subvolumes with their own root
// ACLs, so a move between spaces copies the entry, letting the copy inherit
// the target's ACL, and then puts the original in the operator's recycle bin.
func (s *Service) Move(ctx context.Context, actor accounts.User, entryID, targetSpaceID, targetParentID, targetName string) (Entry, error) {
	spaceID, err := s.spaceOf(ctx, entryID)
	if err != nil {
		return Entry{}, err
	}
	if targetSpaceID != "" && targetSpaceID != spaceID {
		return s.moveBetweenSpaces(ctx, actor, entryID, spaceID, targetSpaceID, targetParentID, targetName)
	}
	_, root, err := s.authorizedSpace(ctx, actor, spaceID, true)
	if err != nil {
		return Entry{}, err
	}
	done, err := s.change(ctx, spaceID)
	if err != nil {
		return Entry{}, err
	}
	defer done()
	entry, source, err := s.entryPath(ctx, root, spaceID, entryID)
	if err != nil {
		return Entry{}, err
	}
	if isAgentPolicyDirectory(root, spaceID, source) {
		return Entry{}, ErrForbidden
	}
	if targetName == "" {
		targetName = entry.Name
	}
	if err := checkName(targetName, entry.Name); err != nil {
		return Entry{}, err
	}
	parent, err := s.parentPath(ctx, root, spaceID, targetParentID)
	if err != nil {
		return Entry{}, err
	}
	if entry.Kind == EntryKindDirectory {
		relative, relErr := filepath.Rel(source, parent)
		if relErr == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return Entry{}, ErrConflict
		}
	}
	target := filepath.Join(parent, targetName)
	if isAgentPolicyDirectory(root, spaceID, target) {
		return Entry{}, ErrForbidden
	}
	if source == target {
		return entry, nil
	}
	if err := s.refuseCaseTwin(ctx, spaceID, targetParentID, targetName, entryID); err != nil {
		return Entry{}, err
	}
	var oldRelative string
	if err := s.store.db.QueryRowContext(ctx, "SELECT relative_path FROM entries WHERE id = ?", entryID).Scan(&oldRelative); err != nil {
		return Entry{}, err
	}
	newRelative, _ := filepath.Rel(root, target)
	newRelative = filepath.ToSlash(newRelative)
	if err := s.fs.Rename(ctx, source, target); errors.Is(err, fs.ErrExist) {
		return Entry{}, ErrConflict
	} else if err != nil {
		return Entry{}, err
	}
	rollback := func() { _ = s.fs.Rename(context.WithoutCancel(ctx), target, source) }
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		rollback()
		return Entry{}, err
	}
	defer func() { _ = tx.Rollback() }()
	from, to := below(oldRelative)
	if _, err := tx.ExecContext(ctx, `
UPDATE entries SET relative_path = ? || substr(relative_path, length(?) + 1)
WHERE space_id = ? AND trashed = 0 AND (relative_path = ? OR relative_path >= ? AND relative_path < ?)`,
		newRelative, oldRelative, spaceID, oldRelative, from, to); err != nil {
		rollback()
		return Entry{}, err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE entries SET parent_id = ?, name = ? WHERE id = ?", targetParentID, targetName, entryID); err != nil {
		rollback()
		return Entry{}, err
	}
	if err := tx.Commit(); err != nil {
		rollback()
		return Entry{}, err
	}
	_ = s.audit(ctx, actor.ID, "file.moved", spaceID, entryID, targetName)
	moved, _, err := s.entryPath(ctx, root, spaceID, entryID)
	return moved, err
}

// moveBetweenSpaces copies an entry into another space and then recycles the
// original, which needs write access to both spaces. The copy gets new IDs.
func (s *Service) moveBetweenSpaces(ctx context.Context, actor accounts.User, entryID, spaceID, targetSpaceID, targetParentID, targetName string) (Entry, error) {
	moved, err := s.copyEntry(ctx, actor, entryID, spaceID, targetSpaceID, targetParentID, targetName, true)
	if err != nil {
		return Entry{}, err
	}
	// The copy is complete, so finish the move even if the client has gone.
	// SMB can still write while copying, even with the service's locks held.
	// An atomic recycle-bin rename keeps uncopied additions and newer bytes
	// recoverable instead of permanently removing them with RemoveAll.
	cleanup := context.WithoutCancel(ctx)
	if _, err := s.trashEntry(cleanup, actor, spaceID, entryID, false, nil); err != nil {
		return Entry{}, err
	}
	_ = s.audit(cleanup, actor.ID, "file.moved", moved.SpaceID, moved.ID, moved.Name)
	return moved, nil
}

// Copy copies an entry to a folder of its own space or, given targetSpaceID,
// of another space; the copy inherits the target's ACL.
func (s *Service) Copy(ctx context.Context, actor accounts.User, entryID, targetSpaceID, targetParentID, targetName string) (Entry, error) {
	spaceID, err := s.spaceOf(ctx, entryID)
	if err != nil {
		return Entry{}, err
	}
	copied, err := s.copyEntry(ctx, actor, entryID, spaceID, targetSpaceID, targetParentID, targetName, false)
	if err == nil {
		_ = s.audit(ctx, actor.ID, "file.copied", copied.SpaceID, copied.ID, copied.Name)
	}
	return copied, err
}

// copyEntry copies an entry into the target space and returns the copy.
// Reading the original is enough when the copy goes to
// another space and the original stays.
func (s *Service) copyEntry(ctx context.Context, actor accounts.User, entryID, spaceID, targetSpaceID, targetParentID, targetName string, removingSource bool) (Entry, error) {
	if targetSpaceID == "" {
		targetSpaceID = spaceID
	}
	_, sourceRoot, err := s.authorizedSpace(ctx, actor, spaceID, removingSource || targetSpaceID == spaceID)
	if err != nil {
		return Entry{}, err
	}
	entry, source, err := s.entryPath(ctx, sourceRoot, spaceID, entryID)
	if err != nil {
		return Entry{}, err
	}
	if removingSource && isAgentPolicyDirectory(sourceRoot, spaceID, source) {
		return Entry{}, ErrForbidden
	}
	root := sourceRoot
	if targetSpaceID != spaceID {
		if _, root, err = s.authorizedSpace(ctx, actor, targetSpaceID, true); err != nil {
			return Entry{}, err
		}
	}
	if targetName == "" {
		targetName = entry.Name
	}
	if err := checkName(targetName, entry.Name); err != nil {
		return Entry{}, err
	}
	parent, err := s.parentPath(ctx, root, targetSpaceID, targetParentID)
	if err != nil {
		return Entry{}, err
	}
	// The original counts too: a copy beside it may not differ only in case.
	if err := s.refuseCaseTwin(ctx, targetSpaceID, targetParentID, targetName, ""); err != nil {
		return Entry{}, err
	}
	if entry.Kind == EntryKindDirectory {
		relative, relErr := filepath.Rel(source, parent)
		if relErr == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return Entry{}, ErrConflict
		}
	}
	target := filepath.Join(parent, targetName)
	if isAgentPolicyDirectory(root, targetSpaceID, target) {
		return Entry{}, ErrForbidden
	}
	if _, err := s.fs.Lstat(ctx, target); err == nil {
		return Entry{}, ErrConflict
	} else if !errors.Is(err, fs.ErrNotExist) {
		return Entry{}, err
	}
	// A directory's own size says nothing about its contents.
	size, err := s.fs.Usage(ctx, source)
	if err != nil {
		return Entry{}, err
	}
	if err := s.ensureCapacity(size); err != nil {
		return Entry{}, err
	}
	temporary := filepath.Join(parent, copyTemporaryPrefix+safeSegment(s.randomID("copy")))
	// Held from before it exists until it is renamed or removed; one that a
	// restart leaves behind, reconciliation removes.
	s.holdTemporary(filepath.Base(temporary), true)
	defer s.holdTemporary(filepath.Base(temporary), false)
	published := false
	defer func() {
		if !published {
			_ = s.fs.RemoveAll(context.WithoutCancel(ctx), temporary)
		}
	}()
	if err := s.fs.Copy(ctx, source, temporary); err != nil {
		return Entry{}, err
	}
	// Only the inodes of our private copy are new. Once the name is
	// visible, another writer can put an already catalogued file there
	// or swap a descendant without changing the top folder's mtime.
	expected, err := s.fs.Lstat(ctx, temporary)
	if err != nil {
		return Entry{}, err
	}
	var children map[string]FileInfo
	if expected.Kind == KindDirectory {
		skip := reconcileSkip
		skip.Strict = true
		items, err := s.fs.Scan(ctx, temporary, skip)
		if err != nil {
			return Entry{}, err
		}
		children = make(map[string]FileInfo, len(items))
		for _, item := range items {
			if item.Unlisted {
				return Entry{}, ErrDestinationChanged
			}
			children[item.Path] = item.Info
		}
	}
	// Reconciliation skips the temporary, so the copy becomes a change only
	// when it takes its name.
	done, err := s.change(ctx, targetSpaceID)
	if err != nil {
		return Entry{}, err
	}
	defer done()
	if err := s.fs.Rename(ctx, temporary, target); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return Entry{}, ErrConflict
		}
		return Entry{}, err
	}
	published = true
	return s.registerTree(ctx, targetSpaceID, targetParentID, root, target, expected, children)
}

// registerTree verifies the published copy before newInode can discard
// any rows. A changed target belongs to the next reconciliation.
func (s *Service) registerTree(ctx context.Context, spaceID, parentID, root, target string, expected FileInfo, children map[string]FileInfo) (Entry, error) {
	same := func(a, b FileInfo) bool {
		return a.Inode == b.Inode && a.Kind == b.Kind && a.Size == b.Size && a.ModTime.Equal(b.ModTime)
	}
	publishedInfo := func() (FileInfo, error) {
		info, err := s.fs.Lstat(ctx, target)
		if errors.Is(err, fs.ErrNotExist) || (err == nil && !same(expected, info)) {
			return FileInfo{}, ErrDestinationChanged
		}
		return info, err
	}
	info, err := publishedInfo()
	if err != nil {
		return Entry{}, err
	}
	relative, err := filepath.Rel(root, target)
	if err != nil || relative == "." || strings.HasPrefix(relative, "..") {
		return Entry{}, ErrNotFound
	}
	relative = filepath.ToSlash(relative)
	var below []ScanEntry
	if info.Kind == KindDirectory {
		skip := reconcileSkip
		skip.Strict = true
		below, err = s.fs.Scan(ctx, target, skip)
		if errors.Is(err, fs.ErrNotExist) {
			return Entry{}, ErrDestinationChanged
		}
		if err != nil {
			return Entry{}, err
		}
		for _, item := range below {
			before, ok := children[item.Path]
			if !ok || item.Unlisted || !same(before, item.Info) {
				return Entry{}, ErrDestinationChanged
			}
			delete(children, item.Path)
		}
		if len(children) != 0 {
			return Entry{}, ErrDestinationChanged
		}
		// Scan can finish through an open directory descriptor even
		// after a replacement has taken the folder's place.
		if _, err := publishedInfo(); err != nil {
			return Entry{}, err
		}
	}
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		return Entry{}, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := newInode(ctx, tx, spaceID, info.Inode); err != nil {
		return Entry{}, err
	}
	entry, err := s.registerInfo(ctx, tx, root, spaceID, parentID, relative, info)
	if err != nil {
		return Entry{}, err
	}
	if _, _, err := s.registerScan(ctx, tx, root, spaceID, relative, entry.ID, below, nil, true); err != nil {
		return Entry{}, err
	}
	return entry, tx.Commit()
}

func (s *Service) CreateDirectory(ctx context.Context, actor accounts.User, spaceID, parentID, name string) (Entry, error) {
	return s.createDirectory(ctx, actor, spaceID, parentID, name, nameChosen)
}

// createDirectory creates a folder named as naming allows.
func (s *Service) createDirectory(ctx context.Context, actor accounts.User, spaceID, parentID, name string, naming naming) (Entry, error) {
	space, root, err := s.authorizedSpace(ctx, actor, spaceID, true)
	if err != nil {
		return Entry{}, err
	}
	if err := naming.check(name); err != nil {
		return Entry{}, err
	}
	done, err := s.change(ctx, spaceID)
	if err != nil {
		return Entry{}, err
	}
	defer done()
	parentPath, err := s.parentPath(ctx, root, spaceID, parentID)
	if err != nil {
		return Entry{}, err
	}
	if naming.twins {
		if err := s.refuseCaseTwin(ctx, spaceID, parentID, name, ""); err != nil {
			return Entry{}, err
		}
	}
	if err := s.ensureCapacity(0); err != nil {
		return Entry{}, err
	}
	target := filepath.Join(parentPath, name)
	if isAgentPolicyDirectory(root, spaceID, target) {
		return Entry{}, ErrForbidden
	}
	if !withinRoot(root, target) {
		return Entry{}, ErrInvalidName
	}
	if err := s.fs.Mkdir(ctx, target); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return Entry{}, ErrConflict
		}
		return Entry{}, err
	}
	entry, err := s.registerCreated(ctx, space.ID, parentID, root, target)
	if err != nil {
		return Entry{}, err
	}
	_ = s.audit(ctx, actor.ID, "file.directory_created", space.ID, entry.ID, entry.Name)
	return entry, nil
}

func (s *Service) Upload(ctx context.Context, actor accounts.User, spaceID, parentID, name string, contents io.Reader) (Entry, error) {
	return s.upload(ctx, actor, spaceID, parentID, name, contents, nameChosen, time.Time{})
}

// upload writes a file named as naming allows. A modTime that is not zero
// becomes the file's modification time, as far as the file system lets it.
func (s *Service) upload(ctx context.Context, actor accounts.User, spaceID, parentID, name string, contents io.Reader, naming naming, modTime time.Time) (Entry, error) {
	space, root, err := s.authorizedSpace(ctx, actor, spaceID, true)
	if err != nil {
		return Entry{}, err
	}
	if err := naming.check(name); err != nil {
		return Entry{}, err
	}
	parentPath, err := s.parentPath(ctx, root, spaceID, parentID)
	if err != nil {
		return Entry{}, err
	}
	if naming.twins {
		if err := s.refuseCaseTwin(ctx, spaceID, parentID, name, ""); err != nil {
			return Entry{}, err
		}
	}
	if err := s.ensureCapacity(0); err != nil {
		return Entry{}, err
	}
	target := filepath.Join(parentPath, name)
	if isAgentPolicyDirectory(root, spaceID, target) {
		return Entry{}, ErrForbidden
	}
	if !withinRoot(root, target) {
		return Entry{}, ErrInvalidName
	}
	if _, err := s.fs.Lstat(ctx, target); err == nil {
		return Entry{}, ErrConflict
	} else if !errors.Is(err, fs.ErrNotExist) {
		return Entry{}, err
	}
	temporary, temporaryPath, err := s.fs.CreateTemp(ctx, parentPath, uploadTemporaryPrefix)
	if err != nil {
		return Entry{}, err
	}
	s.holdTemporary(filepath.Base(temporaryPath), true)
	committed := false
	defer func() {
		_ = temporary.Close()
		if !committed {
			_ = s.fs.Remove(context.WithoutCancel(ctx), temporaryPath)
		}
		s.holdTemporary(filepath.Base(temporaryPath), false)
	}()
	buffer := make([]byte, 1024*1024)
	for {
		count, readErr := contents.Read(buffer)
		if count > 0 {
			// Bytes already written are reflected in the free space, so only
			// the next chunk is checked against the reserve.
			if err := s.ensureCapacity(int64(count)); err != nil {
				return Entry{}, err
			}
			if _, err := temporary.Write(buffer[:count]); err != nil {
				return Entry{}, err
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return Entry{}, readErr
		}
	}
	if err := temporary.Sync(); err != nil {
		return Entry{}, err
	}
	if err := temporary.Close(); err != nil {
		return Entry{}, err
	}
	s.keepModTime(ctx, temporaryPath, modTime)
	// Reconciliation does not catalog the temporary, so the upload becomes a
	// change only when it takes its name.
	done, err := s.change(ctx, space.ID)
	if err != nil {
		return Entry{}, err
	}
	defer done()
	if err := s.fs.Rename(ctx, temporaryPath, target); errors.Is(err, fs.ErrExist) {
		return Entry{}, ErrConflict
	} else if err != nil {
		return Entry{}, err
	}
	committed = true
	entry, err := s.registerCreated(ctx, space.ID, parentID, root, target)
	if err != nil {
		return Entry{}, err
	}
	_ = s.audit(ctx, actor.ID, "file.uploaded", space.ID, entry.ID, entry.Name)
	return entry, nil
}

// keepModTime gives a restored or uploaded file the modification time it had.
// It is best effort: the content is what must arrive.
func (s *Service) keepModTime(ctx context.Context, path string, modTime time.Time) {
	if !modTime.IsZero() {
		_ = s.fs.SetModTime(ctx, path, modTime)
	}
}

func (s *Service) authorizedSpace(ctx context.Context, actor accounts.User, spaceID string, write bool) (accounts.Space, string, error) {
	if s.policy == nil {
		return accounts.Space{}, "", ErrForbidden
	}
	allowed, err := s.policy.CanAccessSpace(ctx, actor, spaceID, write)
	if err != nil || !allowed {
		return accounts.Space{}, "", ErrForbidden
	}
	spaces, err := s.policy.ListSpaces(ctx, actor)
	if err != nil {
		return accounts.Space{}, "", err
	}
	for _, space := range spaces {
		if space.ID != spaceID {
			continue
		}
		if !s.allowUnverifiedVolume {
			if s.volumeGuard == nil {
				return accounts.Space{}, "", ErrVolumeUnavailable
			}
			if err := s.volumeGuard.Check(ctx, s.volumeRoot, write); err != nil {
				return accounts.Space{}, "", ErrVolumeUnavailable
			}
		}
		root := s.spaceRoot(space)
		s.spaceRootsMu.RLock()
		prepared := s.spaceRoots[space.ID] == root
		s.spaceRootsMu.RUnlock()
		// On the data volume the Host Agent creates space roots; only a fresh
		// development root needs this. Do it once per space instead of as an
		// extra File Broker request on every operation.
		if !prepared {
			if err := s.fs.MkdirAll(ctx, root); err != nil {
				return accounts.Space{}, "", fmt.Errorf("prepare data space: %w", err)
			}
			s.spaceRootsMu.Lock()
			s.spaceRoots[space.ID] = root
			s.spaceRootsMu.Unlock()
		}
		return space, root, nil
	}
	return accounts.Space{}, "", ErrForbidden
}

func (s *Service) registeredSpaceRoot(spaceID string) (string, error) {
	s.spaceRootsMu.RLock()
	defer s.spaceRootsMu.RUnlock()
	root, ok := s.spaceRoots[spaceID]
	if !ok {
		return "", ErrNotFound
	}
	return root, nil
}

// snapshotSpaceRoot resolves a space for the development snapshot backend.
func (s *Service) snapshotSpaceRoot(spaceID string) (string, error) {
	if root, err := s.registeredSpaceRoot(spaceID); err == nil {
		return root, nil
	}
	s.spaceRootsMu.RLock()
	space, ok := s.scheduledSpaces[spaceID]
	s.spaceRootsMu.RUnlock()
	if !ok {
		return "", ErrNotFound
	}
	return s.spaceRoot(space), nil
}

func (s *Service) spaceRoot(space accounts.Space) string {
	if space.Kind == accounts.SpaceKindShared {
		return filepath.Join(s.volumeRoot, "spaces", "shared")
	}
	return filepath.Join(s.volumeRoot, "spaces", "private", safeSegment(space.Name))
}

func (s *Service) parentPath(ctx context.Context, root, spaceID, parentID string) (string, error) {
	if parentID == "" {
		return root, nil
	}
	entry, path, err := s.entryPath(ctx, root, spaceID, parentID)
	if err != nil {
		return "", err
	}
	if entry.Kind != EntryKindDirectory {
		return "", ErrNotFound
	}
	return path, nil
}

func (s *Service) entryPath(ctx context.Context, root, spaceID, entryID string) (Entry, string, error) {
	var entry Entry
	var relativePath, modifiedAt string
	var inode uint64
	err := s.store.db.QueryRowContext(ctx, `
SELECT id, space_id, parent_id, name, kind, size_bytes, modified_at, relative_path, inode
FROM entries WHERE id = ? AND space_id = ? AND trashed = 0`, entryID, spaceID).Scan(
		&entry.ID, &entry.SpaceID, &entry.ParentID, &entry.Name, &entry.Kind,
		&entry.SizeBytes, &modifiedAt, &relativePath, &inode,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return Entry{}, "", ErrNotFound
	}
	if err != nil {
		return Entry{}, "", err
	}
	entry.ModifiedAt, _ = time.Parse(time.RFC3339Nano, modifiedAt)
	path := filepath.Join(root, filepath.FromSlash(relativePath))
	if !withinRoot(root, path) {
		return Entry{}, "", ErrNotFound
	}
	info, err := s.fs.Lstat(ctx, path)
	if errors.Is(err, fs.ErrNotExist) {
		return Entry{}, "", errMoved
	}
	if err != nil {
		return Entry{}, "", err
	}
	// A row the catalog has not caught up with may name a path that now
	// holds another object, for example a file replaced over SMB.
	if info.Kind == KindSymlink || info.Inode != inode {
		return Entry{}, "", errMoved
	}
	return entry, path, nil
}

// registerCreated catalogs a file or folder that A-NAS has just created at
// path (see newInode).
func (s *Service) registerCreated(ctx context.Context, spaceID, parentID, root, path string) (Entry, error) {
	info, err := s.fs.Lstat(ctx, path)
	if err != nil {
		return Entry{}, err
	}
	if err := newInode(ctx, s.store.db, spaceID, info.Inode); err != nil {
		return Entry{}, err
	}
	return s.registerFound(ctx, spaceID, parentID, root, path, info)
}

// registerPath catalogs the file or folder at path under the ID of the row
// that has its inode, if there is one.
func (s *Service) registerPath(ctx context.Context, spaceID, parentID, root, path string) (Entry, error) {
	info, err := s.fs.Lstat(ctx, path)
	if err != nil {
		return Entry{}, err
	}
	return s.registerFound(ctx, spaceID, parentID, root, path, info)
}

func (s *Service) registerFound(ctx context.Context, spaceID, parentID, root, path string, info FileInfo) (Entry, error) {
	relativePath, err := filepath.Rel(root, path)
	if err != nil || relativePath == "." || strings.HasPrefix(relativePath, "..") {
		return Entry{}, ErrNotFound
	}
	return s.registerInfo(ctx, s.store.db, root, spaceID, parentID, filepath.ToSlash(relativePath), info)
}

// newInode drops the rows that hold the inode of an object A-NAS has just
// created. Its inode is new, so such a row belongs to a file that is gone and
// whose number the file system gave out again: one deleted outside A-NAS
// that waits, unplaced, for a pass over the whole space, or a recycle-bin row
// whose file was removed outside A-NAS. The new object must not take that
// row's ID, which shares, transfers and libraries may still name.
func newInode(ctx context.Context, q queryer, spaceID string, inode uint64) error {
	_, err := q.ExecContext(ctx, "DELETE FROM entries WHERE space_id = ? AND inode = ?", spaceID, inode)
	return err
}

// errHeldInTrash says that a file found in a space is also, under the same
// inode, in a recycle-bin item, which keeps it.
var errHeldInTrash = fmt.Errorf("%w: the recycle bin holds the same file", ErrConflict)

func (s *Service) registerInfo(ctx context.Context, q queryer, root, spaceID, parentID, relativePath string, info FileInfo) (Entry, error) {
	kind := EntryKindFile
	switch info.Kind {
	case KindFile:
	case KindDirectory:
		kind = EntryKindDirectory
	default:
		return Entry{}, ErrUnsupportedType
	}
	entry := Entry{
		ID: s.randomID("file"), SpaceID: spaceID, ParentID: parentID, Name: info.Name,
		Kind: kind, SizeBytes: info.Size, ModifiedAt: info.ModTime.UTC(),
	}
	// The row of the inode is updated below, so it must not be a recycle-bin
	// row: that would rewrite the item's path and hide the file.
	moved, err := s.releaseTrashedInode(ctx, q, root, spaceID, info.Inode)
	if err != nil {
		return Entry{}, err
	}
	// Nothing keeps its inode and changes between file and folder: the row
	// is of a file that is gone, its number given out again.
	if moved.id != "" && moved.kind != kind {
		if _, err := q.ExecContext(ctx, "DELETE FROM entries WHERE id = ?", moved.id); err != nil {
			return Entry{}, err
		}
		moved = knownRow{}
	}
	// A path now held by a different inode (for example a file replaced over
	// SMB) must release the old row, or UNIQUE(space_id, relative_path) blocks
	// reconciliation forever. The old row is matched again by inode if it
	// still exists elsewhere, and deleted as missing otherwise. A recycle-bin
	// row holds a path of the space only when a stale scan of an earlier
	// version wrote it there; restoring its item puts it right. A folder's
	// rows below the path go with it, so they leave the new folder's paths.
	var heldID string
	var heldKind EntryKind
	var heldTrashed bool
	err = q.QueryRowContext(ctx, "SELECT id, kind, trashed FROM entries WHERE space_id = ? AND relative_path = ? AND inode <> ?",
		spaceID, relativePath, info.Inode).Scan(&heldID, &heldKind, &heldTrashed)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return Entry{}, err
	default:
		if _, err := q.ExecContext(ctx, "UPDATE entries SET relative_path = ? WHERE id = ?", unplacedPath(heldID), heldID); err != nil {
			return Entry{}, err
		}
		if heldKind == EntryKindDirectory && !heldTrashed {
			if err := movePrefix(ctx, q, spaceID, relativePath, unplacedPath(heldID)); err != nil {
				return Entry{}, err
			}
		}
	}
	if _, err := q.ExecContext(ctx, `
INSERT INTO entries(id, space_id, parent_id, name, kind, relative_path, inode, size_bytes, modified_at)
VALUES(?,?,?,?,?,?,?,?,?)
ON CONFLICT(space_id, inode) DO UPDATE SET
parent_id=excluded.parent_id, name=excluded.name, kind=excluded.kind,
relative_path=excluded.relative_path, size_bytes=excluded.size_bytes, modified_at=excluded.modified_at`,
		entry.ID, entry.SpaceID, entry.ParentID, entry.Name, entry.Kind, relativePath, info.Inode,
		entry.SizeBytes, formatTime(entry.ModifiedAt)); err != nil {
		return Entry{}, err
	}
	found, err := s.findByInode(ctx, q, spaceID, info.Inode)
	if err != nil {
		return Entry{}, err
	}
	// A folder renamed or moved outside A-NAS takes its contents along,
	// which a pass that lists only the folder's parent does not reach.
	if moved.kind == EntryKindDirectory && kind == EntryKindDirectory && moved.relativePath != relativePath {
		if err := moveBelow(ctx, q, spaceID, found.ID, moved.relativePath, relativePath); err != nil {
			return Entry{}, err
		}
	}
	return found, nil
}

// releaseTrashedInode returns the row of a file found in a space, when one
// outside the recycle bin has its inode. A recycle-bin row that claims the
// inode but no longer holds it lets the file have it: the item's file was
// removed outside A-NAS and the inode number used again, and the stale row
// goes. While the recycle bin still holds the inode, or the actor cannot
// see whether it does, the row stays and errHeldInTrash is returned.
func (s *Service) releaseTrashedInode(ctx context.Context, q queryer, root, spaceID string, inode uint64) (knownRow, error) {
	var row knownRow
	var trashed bool
	err := q.QueryRowContext(ctx, "SELECT id, kind, relative_path, trashed FROM entries WHERE space_id = ? AND inode = ?",
		spaceID, inode).Scan(&row.id, &row.kind, &row.relativePath, &trashed)
	if errors.Is(err, sql.ErrNoRows) {
		return knownRow{}, nil
	}
	if err != nil || !trashed {
		return row, err
	}
	if strings.HasPrefix(row.relativePath, ".a-nas-trash/") {
		info, err := s.fs.Lstat(ctx, filepath.Join(root, filepath.FromSlash(row.relativePath)))
		if (err == nil && info.Inode == inode) || (err != nil && !errors.Is(err, fs.ErrNotExist)) {
			return knownRow{}, errHeldInTrash
		}
	}
	_, err = q.ExecContext(ctx, "DELETE FROM entries WHERE id = ?", row.id)
	return knownRow{}, err
}

func (s *Service) findByInode(ctx context.Context, q queryer, spaceID string, inode uint64) (Entry, error) {
	row := q.QueryRowContext(ctx, `
SELECT id, space_id, parent_id, name, kind, size_bytes, modified_at
FROM entries WHERE space_id = ? AND inode = ?`, spaceID, inode)
	return scanEntry(row)
}

type rowScanner interface{ Scan(...any) error }

func scanEntry(row rowScanner) (Entry, error) {
	var entry Entry
	var modifiedAt string
	if err := row.Scan(&entry.ID, &entry.SpaceID, &entry.ParentID, &entry.Name, &entry.Kind, &entry.SizeBytes, &modifiedAt); err != nil {
		return Entry{}, err
	}
	entry.ModifiedAt, _ = time.Parse(time.RFC3339Nano, modifiedAt)
	return entry, nil
}

// copyTemporaryPrefix names the hidden duplicate a copy writes before it
// takes the target's name.
const copyTemporaryPrefix = ".a-nas-copy-"

// reconcileSkip hides A-NAS bookkeeping. Upload temporaries are scanned and
// copy temporaries listed without their contents, but neither is
// catalogued, so that stale ones are found.
var reconcileSkip = ScanSkip{
	Names:  []string{".a-nas-trash", ".a-nas-snapshots", ".a-nas-stale"},
	Opaque: []string{copyTemporaryPrefix},
}

// reconcileNow reconciles for a caller that depends on the result: it waits
// for changes in flight and holds off new ones until it is done.
func (s *Service) reconcileNow(ctx context.Context, space accounts.Space, root string) error {
	return s.scanAlone(ctx, space.ID, func() error {
		scanned, err := s.fs.Scan(ctx, root, reconcileSkip)
		if err != nil {
			return err
		}
		_, err = s.writeScan(ctx, space.ID, root, scope{}, scanned)
		return err
	})
}

// writeScan catalogs a scan of a scope of a space in one transaction,
// writing only the rows that do not already say what the scan found, drops
// or unplaces the rows of what the scope no longer holds (see dropMissing)
// and removes stale upload and copy temporaries. changed reports whether
// it wrote any row.
func (s *Service) writeScan(ctx context.Context, spaceID, root string, sc scope, scanned []ScanEntry) (changed bool, err error) {
	tx, err := s.store.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	known, err := scopeRows(ctx, tx, spaceID, sc)
	if err != nil {
		return false, err
	}
	seen, registered, err := s.registerScan(ctx, tx, root, spaceID, sc.relative, sc.id, scanned, known, false)
	if err != nil {
		return false, err
	}
	if !sc.shallow {
		parked, err := parkPendingTrash(ctx, tx, spaceID, known, seen, s.now())
		if err != nil {
			return false, err
		}
		changed = parked
	}
	dropped, err := dropMissing(ctx, tx, spaceID, sc, known, seen)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	var temporaries, copies []ScanEntry
	for _, item := range scopedEntries(sc, scanned) {
		switch {
		case isUploadTemporary(item.Path):
			temporaries = append(temporaries, item)
		case isCopyTemporary(item.Path):
			copies = append(copies, item)
		}
	}
	s.removeStaleUploads(ctx, root, temporaries)
	s.removeStaleCopies(ctx, root, copies)
	return registered > 0 || dropped || changed, nil
}

// registerScan catalogs what a scan found below base (empty for the space
// root), whose row is baseID, and returns the inodes it catalogued and how
// many rows it wrote. Rows in known, by inode, that already say what the
// scan found are left as they are. created says A-NAS has just made all of
// it (see newInode). Upload and copy temporaries are left out, and so is a
// file the recycle bin still holds, with everything below it.
func (s *Service) registerScan(ctx context.Context, q queryer, root, spaceID, base, baseID string, scanned []ScanEntry, known map[uint64]knownRow, created bool) (map[uint64]struct{}, int, error) {
	parentIDs := map[string]string{".": baseID}
	seen := make(map[uint64]struct{})
	written := 0
	for _, item := range scanned {
		if isUploadTemporary(item.Path) || isCopyTemporary(item.Path) || (item.Info.Kind != KindFile && item.Info.Kind != KindDirectory) {
			continue
		}
		parentID, ok := parentIDs[path.Dir(item.Path)]
		if !ok {
			continue
		}
		relativePath := path.Join(base, item.Path)
		id := ""
		if row, ok := known[item.Info.Inode]; ok && row.unchanged(parentID, relativePath, item.Info) {
			id = row.id
		} else {
			if created {
				if err := newInode(ctx, q, spaceID, item.Info.Inode); err != nil {
					return nil, written, err
				}
			}
			entry, err := s.registerInfo(ctx, q, root, spaceID, parentID, relativePath, item.Info)
			if errors.Is(err, errHeldInTrash) {
				continue
			}
			if err != nil {
				return nil, written, err
			}
			id = entry.ID
			written++
		}
		seen[item.Info.Inode] = struct{}{}
		if item.Info.Kind == KindDirectory {
			parentIDs[item.Path] = id
		}
	}
	return seen, written, nil
}

// removeStaleCopies deletes copy temporaries that no copy holds. A copy
// stopped by a restart or a crash leaves a hidden duplicate, which SMB
// would still show. Ones the actor may not delete are left for someone who may.
func (s *Service) removeStaleCopies(ctx context.Context, root string, copies []ScanEntry) {
	for _, item := range copies {
		if s.temporaryHeld(item.Info.Name) {
			continue
		}
		_ = s.fs.RemoveAll(ctx, filepath.Join(root, filepath.FromSlash(item.Path)))
	}
}

func isCopyTemporary(name string) bool {
	return strings.HasPrefix(path.Base(name), copyTemporaryPrefix)
}

// ensureCapacity checks the whole data volume, which the Product Service can
// stat without access to any space.
func (s *Service) ensureCapacity(incoming int64) error {
	if s.disableCapacityReserve {
		return nil
	}
	ok, err := capacity.Admits(s.volumeRoot, incoming)
	if err != nil {
		return ErrVolumeUnavailable
	}
	if !ok {
		return ErrInsufficientSpace
	}
	return nil
}

// audit records an event in the space it happened in, which decides who may
// see its names in the activity log.
func (s *Service) audit(ctx context.Context, actorID, action, spaceID, resourceID, detail string) error {
	_, err := s.store.db.ExecContext(ctx,
		"INSERT INTO audit_events(id, actor_user_id, action, resource_type, resource_id, occurred_at, detail, space_id) VALUES(?,?,?,?,?,?,?,?)",
		s.randomID("audit"), actorID, action, "file", resourceID, formatTime(s.now().UTC()), detail, spaceID)
	return err
}

func (s *Service) randomID(prefix string) string { return prefix + ":" + rand.Text() }

func validName(name string) bool {
	name = strings.TrimSpace(name)
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00")
}

func withinRoot(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

func safeSegment(value string) string {
	value = strings.ToLower(value)
	var builder strings.Builder
	for _, character := range value {
		if (character >= 'a' && character <= 'z') || (character >= '0' && character <= '9') || character == '-' || character == '_' {
			builder.WriteRune(character)
		}
	}
	if builder.Len() == 0 {
		return "space"
	}
	return builder.String()
}

func formatTime(value time.Time) string { return sqlitedb.FormatTime(value) }
