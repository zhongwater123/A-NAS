package files

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/filesystem"
)

// ConflictPolicy decides what an upload does when its name is already taken
// in the target folder.
type ConflictPolicy string

const (
	// ConflictAsk refuses an upload whose name is taken before any byte is
	// sent, so the user can choose. A name taken while the bytes arrive keeps
	// both files instead of failing the finished upload.
	ConflictAsk ConflictPolicy = "ask"
	// ConflictRename keeps both: the upload takes the first free "name (n)".
	ConflictRename ConflictPolicy = "rename"
	// ConflictReplace moves the existing file to the trash, where it can be
	// restored, and puts the upload in its place. A folder is never replaced.
	// Only the file that was there when the upload began is replaced: a name
	// taken or a file put there while the bytes arrive keeps both.
	ConflictReplace ConflictPolicy = "replace"
)

var (
	ErrInvalidUpload = errors.New("upload request is invalid")
	// ErrFolderBlocked reports a folder upload whose folder name is taken by a file.
	ErrFolderBlocked = errors.New("a file has the name of a folder to create")
	// ErrUploadOffset reports a part that does not continue where the upload stands.
	ErrUploadOffset = errors.New("upload part does not continue the upload")
	// ErrUploadIncomplete reports a commit before every byte arrived.
	ErrUploadIncomplete = errors.New("upload is incomplete")
	// ErrUploadUnlisted reports a commit that saved the file but could not
	// add it to the catalog; the next listing of its folder does.
	ErrUploadUnlisted = errors.New("the file was saved but is not in the catalog yet")
	// ErrUploadUnsettled reports an upload whose file may or may not be in its
	// folder: its name did not reach the disk, so a power cut may take it back,
	// or nothing told whether the file got its name (see MayBeSaved).
	ErrUploadUnsettled = errors.New("the file may or may not be saved")
)

const (
	uploadTemporaryPrefix = ".a-nas-upload-"
	maxNameBytes          = filesystem.MaxNameBytes
	// maxUploadDirectories bounds how deep a folder upload may nest.
	maxUploadDirectories = 32
	// maxNumberedCopies bounds the "name (n)" search when keeping both files.
	maxNumberedCopies = 999
	// Uploads hold their temporaries while they run, so a temporary nobody
	// holds is left over from a restart or a crash. staleUploadAge only
	// spares the moment between creating a temporary and holding it.
	staleUploadAge = 10 * time.Minute
)

// UploadRequest describes a file whose bytes arrive in parts.
type UploadRequest struct {
	SpaceID  string
	ParentID string
	// Directories are folders created below the parent as needed, so a folder
	// upload keeps its structure; folders that exist are reused.
	Directories []string
	Name        string
	Size        int64
	Conflict    ConflictPolicy
	// ModTime, when set, is the modification time the file is saved with
	// instead of the time its bytes arrived.
	ModTime time.Time
}

// PendingUpload is a file whose bytes are still arriving. It keeps open the
// temporary file that the File Broker created as the user, so each part is
// written without another file operation (ADR 0019). Calls on one upload
// must not overlap; Offset may be read at any time.
type PendingUpload struct {
	SpaceID string
	// ParentID is the folder the file goes to, after Directories were created.
	ParentID string
	Name     string
	Size     int64
	Conflict ConflictPolicy

	file    *os.File
	modTime time.Time
	// synced is set once every byte is on the disk. lost is set when that
	// failed: the kernel may have dropped the bytes it could not write, and
	// a later sync would not say so.
	synced, lost bool
	// inode is the temporary's, and renaming the path of a rename that failed
	// without a definite answer: a File Broker that went away may have renamed
	// the file all the same. renamed is set once it has its name.
	inode    uint64
	renaming string
	renamed  bool
	// temporary is the temporary's name in the parent folder; path is where
	// it was when the upload began, which a moved folder makes stale.
	temporary string
	path      string
	written   atomic.Int64
	// replaces is the file a ConflictReplace upload found under its name when
	// it began, the only one it may move to the trash; nil when there was none.
	// replaced is set once it is there, and trashing after a move there that
	// ended without an answer.
	replaces *replacedFile
	replaced bool
	trashing *trashMove
}

// replacedFile identifies a file as it was when an upload set out to replace
// it. Another file under the same name, or the same one written since, is not
// the file the user agreed to replace.
type replacedFile struct {
	name string
	info FileInfo
}

func (r replacedFile) is(info FileInfo) bool {
	return info.Kind == KindFile && info.Inode == r.info.Inode && info.Size == r.info.Size && info.ModTime.Equal(r.info.ModTime)
}

// Offset is how many bytes have been written.
func (u *PendingUpload) Offset() int64 { return u.written.Load() }

// CommittedUpload is an upload saved in its folder.
type CommittedUpload struct {
	Entry Entry
	// Replaced is set when an existing file went to the trash to make room.
	Replaced bool
}

// BeginUpload checks that the file may be written and fits on the volume,
// creates any folders of a folder upload and opens the temporary that the
// parts are written to. With ConflictAsk a taken name fails at once with
// ErrConflict, before the client sends anything.
func (s *Service) BeginUpload(ctx context.Context, actor accounts.User, request UploadRequest) (*PendingUpload, error) {
	switch request.Conflict {
	case ConflictAsk, ConflictRename, ConflictReplace:
	default:
		return nil, ErrInvalidUpload
	}
	if request.Size < 0 || len(request.Directories) > maxUploadDirectories {
		return nil, ErrInvalidUpload
	}
	if err := checkNewName(request.Name); err != nil {
		return nil, err
	}
	space, root, err := s.authorizedSpace(ctx, actor, request.SpaceID, true)
	if err != nil {
		return nil, err
	}
	parentID := request.ParentID
	parentPath, err := s.parentPath(ctx, root, space.ID, parentID)
	if err != nil {
		return nil, err
	}
	for _, name := range request.Directories {
		folder, folderPath, err := s.ensureDirectory(ctx, actor, space.ID, root, parentID, parentPath, name)
		if err != nil {
			return nil, err
		}
		parentID, parentPath = folder.ID, folderPath
	}
	// The whole file must fit before any of it is sent; each part is checked
	// again because other writers share the volume.
	if err := s.ensureCapacity(request.Size); err != nil {
		return nil, err
	}
	target := filepath.Join(parentPath, request.Name)
	if isAgentPolicyDirectory(root, space.ID, target) {
		return nil, ErrForbidden
	}
	if !withinRoot(root, target) {
		return nil, ErrInvalidName
	}
	if request.Conflict == ConflictAsk {
		if _, err := s.fs.Lstat(ctx, target); err == nil {
			return nil, ErrConflict
		} else if !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
		if err := s.refuseCaseTwin(ctx, space.ID, parentID, request.Name, ""); err != nil {
			return nil, err
		}
	}
	var replaces *replacedFile
	if request.Conflict == ConflictReplace {
		if replaces, err = s.fileToReplace(ctx, space.ID, parentID, parentPath, request.Name); err != nil {
			return nil, err
		}
	}
	file, temporaryPath, err := s.fs.CreateTemp(ctx, parentPath, uploadTemporaryPrefix)
	if err != nil {
		return nil, err
	}
	upload := &PendingUpload{
		SpaceID: space.ID, ParentID: parentID, Name: request.Name, Size: request.Size, Conflict: request.Conflict,
		file: file, modTime: request.ModTime, temporary: filepath.Base(temporaryPath), path: temporaryPath, replaces: replaces,
	}
	s.holdTemporary(upload.temporary, true)
	return upload, nil
}

// WriteUpload writes a part that starts at offset, which must be where the
// upload stands. It reports the bytes written even when the part ends early,
// for example because the connection dropped, so the client resumes there.
// Bytes beyond the declared size are not read.
func (s *Service) WriteUpload(ctx context.Context, upload *PendingUpload, offset int64, part io.Reader) (int64, error) {
	if upload.file == nil {
		return 0, ErrUploadIncomplete
	}
	if offset != upload.written.Load() {
		return 0, ErrUploadOffset
	}
	var buffer []byte
	var total int64
	for {
		position := upload.written.Load()
		remaining := upload.Size - position
		if remaining <= 0 {
			return total, nil
		}
		if err := ctx.Err(); err != nil {
			return total, err
		}
		if buffer == nil {
			// Small uploads and final short parts do not need the full window.
			buffer = make([]byte, min(1024*1024, remaining))
		}
		count, readErr := part.Read(buffer[:min(int64(len(buffer)), remaining)])
		if count > 0 {
			// Bytes already written show in the free space, so only this
			// chunk is checked against the reserve.
			if err := s.ensureCapacity(int64(count)); err != nil {
				return total, err
			}
			written, err := upload.file.WriteAt(buffer[:count], position)
			total += int64(written)
			upload.written.Add(int64(written))
			if err != nil {
				return total, uploadWriteError(err)
			}
		}
		if errors.Is(readErr, io.EOF) {
			return total, nil
		}
		if readErr != nil {
			return total, readErr
		}
	}
}

// CommitUpload saves a complete upload under its name, applying its conflict
// policy. The temporary sits in the target folder, so a folder moved while
// the bytes arrived takes the upload along. After a failure that
// upload.Retryable, the upload is still whole and can be committed again.
func (s *Service) CommitUpload(ctx context.Context, actor accounts.User, upload *PendingUpload) (CommittedUpload, error) {
	if upload.written.Load() != upload.Size {
		return CommittedUpload{}, ErrUploadIncomplete
	}
	space, root, err := s.authorizedSpace(ctx, actor, upload.SpaceID, true)
	if err != nil {
		return CommittedUpload{}, err
	}
	if upload.file == nil || upload.lost || upload.renamed {
		return CommittedUpload{}, ErrUploadIncomplete
	}
	if !upload.synced {
		// Sync before the rename so that a crash cannot show a file with
		// missing data under its real name.
		if err := s.syncFile(upload.file); err != nil {
			upload.lost = true
			return CommittedUpload{}, uploadWriteError(err)
		}
		upload.synced = true
	}
	target, err := s.renamedBefore(ctx, upload)
	if err != nil {
		return CommittedUpload{}, err
	}
	parentPath, created := filepath.Dir(target), target == ""
	if created {
		if parentPath, err = s.uploadParent(ctx, space, root, upload); err != nil {
			return CommittedUpload{}, err
		}
		// The temporary is still there, so no earlier rename took effect.
		upload.renaming = ""
		if isAgentPolicyDirectory(root, space.ID, filepath.Join(parentPath, upload.Name)) {
			return CommittedUpload{}, ErrForbidden
		}
	}
	done, err := s.change(ctx, space.ID)
	if err != nil {
		return CommittedUpload{}, err
	}
	defer done()
	if created {
		if target, err = s.placeUpload(ctx, actor, space.ID, root, parentPath, upload); err != nil {
			return CommittedUpload{}, err
		}
	}
	upload.renamed = true
	s.holdTemporary(upload.temporary, false)
	// A rename reaches the disk later than the file it renames. A power cut
	// before then brings the temporary name back, and reconciliation removes
	// the file as a leftover, so sync it once more under its name
	// (docs/investigations/2026-12-23-finished-upload-lost-on-power-cut.md).
	syncErr := s.syncFile(upload.file)
	_ = upload.file.Close()
	upload.file = nil
	saved := CommittedUpload{
		Entry:    Entry{SpaceID: space.ID, ParentID: upload.ParentID, Name: filepath.Base(target), Kind: EntryKindFile, SizeBytes: upload.Size},
		Replaced: upload.replaced,
	}
	entry, err := s.registerPath(ctx, space.ID, upload.ParentID, root, target)
	if err == nil {
		saved.Entry = entry
		detail := entry.Name
		if saved.Replaced {
			detail += " (replaced)"
		}
		_ = s.audit(ctx, actor.ID, "file.uploaded", space.ID, entry.ID, detail)
	}
	if syncErr != nil {
		return saved, fmt.Errorf("%w: %w", ErrUploadUnsettled, syncErr)
	}
	if err != nil {
		return saved, fmt.Errorf("%w: %w", ErrUploadUnlisted, err)
	}
	return saved, nil
}

// placeUpload gives the upload its name in the folder at parentPath and
// returns where it is. The caller's change must be in flight.
func (s *Service) placeUpload(ctx context.Context, actor accounts.User, spaceID, root, parentPath string, upload *PendingUpload) (string, error) {
	// Before the rename, no row can be the upload's own. After it, a listing
	// may catalog the file before this commit, or a later one, gets to it.
	if err := newInode(ctx, s.store.db, spaceID, upload.inode); err != nil {
		return "", err
	}
	temporary := filepath.Join(parentPath, upload.temporary)
	s.keepModTime(ctx, temporary, upload.modTime)
	if err := s.findTrashedOriginal(ctx, actor, root, upload); err != nil {
		return "", err
	}
	if upload.replaces != nil && !upload.replaced {
		var err error
		if upload.replaced, err = s.trashForReplacement(ctx, actor, spaceID, root, upload.ParentID, parentPath, upload.Name, upload.replaces); err != nil {
			if unrecorded := (*unrecordedTrash)(nil); errors.As(err, &unrecorded) {
				upload.trashing = &unrecorded.move
				s.order(spaceID).holdTrash(upload.trashing, true)
			}
			return "", err
		}
		// A concurrent folder move takes the temporary along with it.
		if parentPath, err = s.parentPath(ctx, root, spaceID, upload.ParentID); err != nil {
			return "", err
		}
		temporary = filepath.Join(parentPath, upload.temporary)
	}
	// Renames never replace, so a name taken in the meantime keeps both.
	for number := range maxNumberedCopies + 1 {
		name := numberedName(upload.Name, number)
		if _, taken, err := s.caseTwin(ctx, spaceID, upload.ParentID, name, ""); err != nil {
			return "", err
		} else if taken {
			continue
		}
		target := filepath.Join(parentPath, name)
		upload.renaming = target
		err := s.fs.Rename(ctx, temporary, target)
		if err == nil {
			return target, nil
		}
		if refusedRename(err) {
			upload.renaming = ""
		}
		if !errors.Is(err, fs.ErrExist) {
			return "", err
		}
	}
	return "", ErrConflict
}

// refusedRename reports whether a rename failed with an answer that says it
// did not take place, rather than with none, as when the File Broker goes away.
// A missing temporary is no such answer: an earlier rename may have taken
// effect late.
func refusedRename(err error) bool {
	return slices.ContainsFunc([]error{
		fs.ErrExist, fs.ErrPermission, ErrForbidden, ErrUnsupportedType, ErrInvalidName, ErrInsufficientSpace, ErrVolumeUnavailable,
	}, func(target error) bool { return errors.Is(err, target) })
}

// renamedBefore returns where an earlier commit renamed the upload although
// its answer was a failure, and "" when it did not.
func (s *Service) renamedBefore(ctx context.Context, upload *PendingUpload) (string, error) {
	if upload.renaming == "" {
		return "", nil
	}
	info, err := s.fs.Lstat(ctx, upload.renaming)
	switch {
	case err == nil && info.Kind == KindFile && info.Inode == upload.inode:
		return upload.renaming, nil
	case err == nil || errors.Is(err, fs.ErrNotExist):
		return "", nil
	}
	return "", err
}

// findTrashedOriginal settles whether the file the upload replaces went to
// the recycle bin although the answer was a failure. The caller's change must
// be in flight.
func (s *Service) findTrashedOriginal(ctx context.Context, actor accounts.User, root string, upload *PendingUpload) error {
	if upload.trashing == nil {
		return nil
	}
	found, err := s.findUnrecorded(ctx, actor, root, *upload.trashing)
	if err != nil {
		return err
	}
	s.order(upload.SpaceID).holdTrash(upload.trashing, false)
	upload.replaced, upload.trashing = found, nil
	return nil
}

// lastingCommitErrors are what another attempt to commit an upload would
// meet again: they come from the request, the folder or its permissions.
var lastingCommitErrors = []error{
	ErrForbidden, fs.ErrPermission, ErrNotFound, ErrConflict, ErrInvalidName, ErrNameTooLong, ErrNameNotPortable,
	ErrUnsupportedType, ErrInvalidUpload, ErrUploadIncomplete,
}

// Retryable reports whether committing u again may succeed after it failed
// with err: every byte is still there, and what failed can pass, such as an
// offline volume, a full one, a File Broker that did not answer, or a
// session that ended.
func (u *PendingUpload) Retryable(err error) bool {
	if u.file == nil || u.lost || u.renamed {
		return false
	}
	return errors.Is(err, filesystem.ErrUnauthenticated) ||
		!slices.ContainsFunc(lastingCommitErrors, func(target error) bool { return errors.Is(err, target) })
}

// MayBeSaved reports whether the file may have its name although no commit
// succeeded: a rename ended without an answer, and no later commit has found
// out. The upload must then not be sent again on its own.
func (u *PendingUpload) MayBeSaved() bool { return u.renaming != "" }

// Replaced reports whether the file the upload replaces went to the recycle
// bin, or may have: whoever gives the upload up must say where that file is.
func (u *PendingUpload) Replaced() bool { return u.replaced || u.trashing != nil }

// AbortUpload discards an upload. Its space is released at once; the
// temporary itself is removed as the actor, and when that is impossible, for
// example because no session is left, reconciliation removes it later. A file
// it replaced stays in the recycle bin.
func (s *Service) AbortUpload(ctx context.Context, actor accounts.User, upload *PendingUpload) error {
	if upload.file != nil {
		// A file that got its name is no temporary any more, and its bytes
		// are the user's.
		if !upload.MayBeSaved() {
			_ = upload.file.Truncate(0)
		}
		_ = upload.file.Close()
		upload.file = nil
	}
	defer s.holdTemporary(upload.temporary, false)
	temporary := upload.path
	if space, root, err := s.authorizedSpace(ctx, actor, upload.SpaceID, true); err == nil {
		if done, err := s.change(ctx, space.ID); err == nil {
			_ = s.findTrashedOriginal(ctx, actor, root, upload)
			done()
		}
		if parentPath, err := s.parentPath(ctx, root, space.ID, upload.ParentID); err == nil {
			temporary = filepath.Join(parentPath, upload.temporary)
		}
	}
	// A failed last check must not hide a container from reconciliation
	// once the upload no longer has a chance to settle it.
	if upload.trashing != nil {
		s.order(upload.SpaceID).holdTrash(upload.trashing, false)
	}
	if err := s.fs.Remove(ctx, temporary); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("remove upload temporary: %w", err)
	}
	return nil
}

// uploadParent finds the upload's folder with its temporary, reconciling once
// when the folder was moved outside A-NAS (for example over SMB) and the
// catalog is behind.
func (s *Service) uploadParent(ctx context.Context, space accounts.Space, root string, upload *PendingUpload) (string, error) {
	parentPath, err := s.parentPath(ctx, root, space.ID, upload.ParentID)
	if err == nil {
		if info, statErr := s.fs.Lstat(ctx, filepath.Join(parentPath, upload.temporary)); statErr == nil {
			upload.inode = info.Inode
			return parentPath, nil
		}
	}
	if err := s.reconcileNow(ctx, space, root); err != nil {
		return "", err
	}
	parentPath, err = s.parentPath(ctx, root, space.ID, upload.ParentID)
	if err != nil {
		return "", err
	}
	info, err := s.fs.Lstat(ctx, filepath.Join(parentPath, upload.temporary))
	if errors.Is(err, fs.ErrNotExist) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	upload.inode = info.Inode
	return parentPath, nil
}

// ensureDirectory returns the folder name below parentPath, creating it when
// it does not exist. A file with that name blocks it.
func (s *Service) ensureDirectory(ctx context.Context, actor accounts.User, spaceID, root, parentID, parentPath, name string) (Entry, string, error) {
	if err := checkNewName(name); err != nil {
		return Entry{}, "", err
	}
	done, err := s.change(ctx, spaceID)
	if err != nil {
		return Entry{}, "", err
	}
	defer done()
	// A folder already there in another letter case is the same folder to an
	// SMB client, so the upload goes into it.
	if twin, found, err := s.caseTwin(ctx, spaceID, parentID, name, ""); err != nil {
		return Entry{}, "", err
	} else if found && twin.Kind == EntryKindDirectory {
		name = twin.Name
	}
	target := filepath.Join(parentPath, name)
	if !withinRoot(root, target) {
		return Entry{}, "", ErrInvalidName
	}
	managed := isAgentPolicyDirectory(root, spaceID, target)
	created := false
	if !managed {
		created = true
		if err := s.fs.Mkdir(ctx, target); errors.Is(err, fs.ErrExist) {
			// Another upload of the same folder may have just created it.
			created = false
		} else if err != nil {
			return Entry{}, "", err
		}
	}
	info, err := s.fs.Lstat(ctx, target)
	// Folder uploads may traverse an existing managed root, preserving its
	// ID through registerInfo, but cannot create a replacement at that name.
	if managed && (err != nil || info.Kind != KindDirectory) {
		return Entry{}, "", ErrForbidden
	}
	if err != nil {
		return Entry{}, "", err
	}
	if info.Kind != KindDirectory {
		return Entry{}, "", ErrFolderBlocked
	}
	relative, err := filepath.Rel(root, target)
	if err != nil {
		return Entry{}, "", ErrInvalidName
	}
	if created {
		if err := newInode(ctx, s.store.db, spaceID, info.Inode); err != nil {
			return Entry{}, "", err
		}
	}
	entry, err := s.registerInfo(ctx, s.store.db, root, spaceID, parentID, filepath.ToSlash(relative), info)
	if err != nil {
		return Entry{}, "", err
	}
	if created {
		_ = s.audit(ctx, actor.ID, "file.directory_created", spaceID, entry.ID, entry.Name)
	}
	return entry, target, nil
}

// fileToReplace chooses a single file for a replacing upload or restore.
// When old names differ only in case, keep them all and let the caller
// number the incoming file. The order of the catalog rows cannot decide
// which of the existing files the user meant.
func (s *Service) fileToReplace(ctx context.Context, spaceID, parentID, parentPath, name string) (*replacedFile, error) {
	twin, found, err := s.caseTwin(ctx, spaceID, parentID, name, "")
	if err != nil {
		return nil, err
	}
	if found {
		if twin.Kind != EntryKindFile {
			return nil, nil
		}
		// SMB may have added the exact spelling since the last listing.
		if _, err := s.fs.Lstat(ctx, filepath.Join(parentPath, name)); !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
		if _, another, err := s.caseTwin(ctx, spaceID, parentID, name, twin.ID); err != nil || another {
			return nil, err
		}
		name = twin.Name
	}
	info, err := s.fs.Lstat(ctx, filepath.Join(parentPath, name))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if info.Kind != KindFile {
		return nil, nil
	}
	return &replacedFile{name: name, info: info}, nil
}

var errReplacementChanged = errors.New("replacement target changed during rename")

// trashForReplacement resolves the requested spelling again at commit. An
// upload can replace only the file it saw at the start, and only while the
// name still identifies that single file. A restore has no earlier selection.
// The caller's change must be in flight.
func (s *Service) trashForReplacement(ctx context.Context, actor accounts.User, spaceID, root, parentID, parentPath, name string, only *replacedFile) (bool, error) {
	current, err := s.fileToReplace(ctx, spaceID, parentID, parentPath, name)
	if err != nil || current == nil {
		return false, err
	}
	if only != nil && (only.name != current.name || !only.is(current.info)) {
		return false, nil
	}
	relative, err := filepath.Rel(root, filepath.Join(parentPath, current.name))
	if err != nil {
		return false, ErrInvalidName
	}
	existing, err := s.registerInfo(ctx, s.store.db, root, spaceID, parentID, filepath.ToSlash(relative), current.info)
	if err != nil {
		return false, err
	}
	if _, err := s.trashEntry(ctx, actor, spaceID, existing.ID, true, current); err != nil {
		// Only a successful rollback permits continuing with a numbered
		// name. A failed rollback still needs findUnrecorded on retry.
		var pending *unrecordedTrash
		if errors.Is(err, errReplacementChanged) && !errors.As(err, &pending) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// holdTemporary marks a temporary as owned by a pending upload or a copy in
// progress, so that reconciliation never removes it however long the upload
// is paused or the copy runs.
func (s *Service) holdTemporary(temporary string, held bool) {
	s.temporariesMu.Lock()
	defer s.temporariesMu.Unlock()
	if held {
		s.temporaries[temporary] = struct{}{}
	} else {
		delete(s.temporaries, temporary)
	}
}

func (s *Service) temporaryHeld(temporary string) bool {
	s.temporariesMu.Lock()
	defer s.temporariesMu.Unlock()
	_, held := s.temporaries[temporary]
	return held
}

// removeStaleUploads deletes upload temporaries that no upload holds, left
// over from a restart or a crash. Temporaries the actor may not delete are
// left for someone who may.
func (s *Service) removeStaleUploads(ctx context.Context, root string, temporaries []ScanEntry) {
	cutoff := s.now().Add(-staleUploadAge)
	for _, item := range temporaries {
		if item.Info.Kind != KindFile || item.Info.ModTime.After(cutoff) || s.temporaryHeld(item.Info.Name) {
			continue
		}
		_ = s.fs.Remove(ctx, filepath.Join(root, filepath.FromSlash(item.Path)))
	}
}

func isUploadTemporary(name string) bool {
	return strings.HasPrefix(path.Base(name), uploadTemporaryPrefix)
}

// numberedName is name itself for 0 and "name (n).ext" after that.
func numberedName(name string, number int) string {
	if number == 0 {
		return name
	}
	return withSuffix(name, fmt.Sprintf(" (%d)", number), true)
}

// withSuffix puts suffix at the end of name, before its extension when
// extension is set. The stem is shortened, at a character boundary, when the
// suffix would take the name past the byte limit.
func withSuffix(name, suffix string, extension bool) string {
	stem, tail := name, ""
	if dot := strings.LastIndex(name, "."); extension && dot > 0 {
		stem, tail = name[:dot], name[dot:]
	}
	for len(stem)+len(suffix)+len(tail) > maxNameBytes && stem != "" {
		_, size := utf8.DecodeLastRuneInString(stem)
		stem = stem[:len(stem)-size]
	}
	return stem + suffix + tail
}

// uploadWriteError names the volume conditions a client can act on.
func uploadWriteError(err error) error {
	switch {
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		return ErrInsufficientSpace
	case errors.Is(err, syscall.EROFS), errors.Is(err, syscall.EIO):
		return ErrVolumeUnavailable
	}
	return err
}
