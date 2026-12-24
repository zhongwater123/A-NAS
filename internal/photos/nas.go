package photos

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// NASSource identifies a member's file, not a path. Only the file service
// can resolve it and perform the owner's current file-access checks.
type NASSource struct {
	OwnerID    string `json:"ownerId"`
	EntryID    string `json:"entryId"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	ModifiedMS int64  `json:"modifiedMs"`
}

// SetNASOpener wires the authenticated read-only FD bridge at startup,
// before the photo service starts accepting work. open answers ErrNotFound
// only when the file is gone, changed or no longer the member's to read;
// any other error says that it cannot be opened now.
func (s *Service) SetNASOpener(open func(context.Context, NASSource) (*os.File, error)) {
	s.nasOpen = open
}

const nasPrefix = "nas-"

func isNAS(id string) bool { return strings.HasPrefix(id, nasPrefix) }

// Use a separate namespace from content-addressed photo originals. Include
// inode and ctime so a same-size replacement with restored mtime cannot
// reuse a previous file's analysis or project grant. No full-file read.
func nasIdentity(source NASSource, file *os.File) (string, error) {
	var stat unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &stat); err != nil {
		return "", err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Size != source.Size || stat.Mtim.Nano()/1e6 != source.ModifiedMS {
		return "", ErrNotFound
	}
	identity, err := json.Marshal(struct {
		NASSource
		Inode     uint64
		ChangedNS int64
	}{source, stat.Ino, stat.Ctim.Nano()})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s%x", nasPrefix, sha256.Sum256(identity)), nil
}

func (s *Service) openNAS(ctx context.Context, source NASSource) (*os.File, string, error) {
	if s.nasOpen == nil {
		return nil, "", ErrNotFound
	}
	file, err := s.nasOpen(ctx, source)
	switch {
	case errors.Is(err, ErrNotFound):
		return nil, "", ErrNotFound
	case err != nil:
		// Its text only: the socket of a stopped Product Service does not
		// exist either, and fs.ErrNotExist says that the original is gone.
		return nil, "", fmt.Errorf("%w: %v", ErrOriginalUnavailable, err)
	case file == nil:
		return nil, "", ErrNotFound
	}
	flags, err := unix.FcntlInt(file.Fd(), unix.F_GETFL, 0)
	if err != nil || flags&unix.O_ACCMODE != unix.O_RDONLY {
		_ = file.Close()
		return nil, "", ErrNotFound
	}
	id, err := nasIdentity(source, file)
	if err != nil {
		_ = file.Close()
		return nil, "", ErrNotFound
	}
	return file, id, nil
}

// ReferenceNAS records just the metadata needed for a project grant. It
// never stages or publishes an original, nor queues an analysis on selection.
func (s *Service) ReferenceNAS(ctx context.Context, p Principal, source NASSource) (Asset, error) {
	if !p.valid() || p.Assistant || p.Grant {
		return Asset{}, ErrForbidden
	}
	if source.OwnerID != "" && source.OwnerID != p.UserID || source.EntryID == "" || source.Size <= 0 {
		return Asset{}, ErrNotFound
	}
	source.OwnerID = p.UserID
	if name, ok := cleanName(source.Name); !ok || name != source.Name {
		return Asset{}, ErrInvalidName
	}
	if ext := strings.ToLower(filepath.Ext(source.Name)); ext != ".mp4" && ext != ".mov" {
		return Asset{}, ErrUnsupportedType
	}
	if source.Size > s.maxVideoBytes {
		return Asset{}, ErrTooLarge
	}
	file, object, err := s.openNAS(ctx, source)
	if err != nil {
		return Asset{}, err
	}
	defer func() { _ = file.Close() }()
	var header [sniffHeader]byte
	n, err := file.ReadAt(header[:], 0)
	if err != nil && !errors.Is(err, io.EOF) {
		return Asset{}, ErrNotFound
	}
	mediaType := sniffMediaType(header[:n])
	if mediaType != "video/quicktime" && mediaType != "video/mp4" {
		return Asset{}, ErrUnsupportedType
	}
	var probe stagedObject
	if err := s.probeVideo(ctx, file, &probe); err != nil {
		return Asset{}, err
	}
	if checked, err := nasIdentity(source, file); err != nil || checked != object {
		return Asset{}, ErrNotFound
	}
	return s.saveNAS(ctx, p, source, object, mediaType, probe)
}

func (s *Service) saveNAS(ctx context.Context, p Principal, source NASSource, object, mediaType string, probe stagedObject) (Asset, error) {
	s.commitMu.Lock()
	defer s.commitMu.Unlock()
	lib, err := s.ensurePrivateLibrary(ctx, p)
	if err != nil {
		return Asset{}, err
	}
	var record assetRecord
	err = s.withTx(ctx, func(tx *sql.Tx) error {
		now := formatTime(s.now())
		var id string
		err := tx.QueryRowContext(ctx, "SELECT id FROM assets WHERE library_id = ? AND object_id = ?", lib.id, object).Scan(&id)
		switch {
		case err == nil:
			_, err = tx.ExecContext(ctx, "UPDATE venus_nas_sources SET unreferenced_since = ? WHERE object_id = ? AND unreferenced_since IS NOT NULL", now, object)
			if err != nil {
				return err
			}
		case errors.Is(err, sql.ErrNoRows):
			metadata := probe.metadata
			if _, err := tx.ExecContext(ctx, `INSERT INTO objects(id,size_bytes,media_type,width,height,orientation,created_at)
				VALUES(?,?,?,?,?,?,?)`, object, source.Size, mediaType, metadata.width, metadata.height, metadata.orientation, now); err != nil {
				return err
			}
			if err := s.insertVideo(ctx, tx, object, probe.video); err != nil {
				return err
			}
			var taken any
			if !metadata.takenAt.IsZero() {
				taken = formatTime(metadata.takenAt)
			}
			id = "photo:nas-" + s.randomHex()
			if _, err := tx.ExecContext(ctx, `INSERT INTO assets(id,library_id,object_id,name,uploaded_by,imported_at,taken_at,modified_ms)
				VALUES(?,?,?,?,?,?,?,?)`, id, lib.id, object, source.Name, p.UserID, now, taken, source.ModifiedMS); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "INSERT INTO venus_nas_sources(object_id,entry_id,unreferenced_since) VALUES(?,?,?)", object, source.EntryID, now); err != nil {
				return err
			}
		default:
			return err
		}
		record, err = s.assetByID(ctx, tx, id)
		return err
	})
	return record.Asset, err
}

// NASPoster renders a small preview without granting access to the original
// through photo routes. Administrative viewing never confers this permission.
func (s *Service) NASPoster(ctx context.Context, p Principal, assetID string) ([]byte, error) {
	if !p.valid() || p.Assistant || p.Grant {
		return nil, ErrForbidden
	}
	record, err := s.assetByID(ctx, s.db, assetID)
	if err != nil {
		return nil, err
	}
	if !isNAS(record.objectID) || record.library.ownerUserID != p.UserID || record.Video == nil {
		return nil, ErrNotFound
	}
	file, _, err := s.openReference(ctx, s.db, record.objectID)
	if errors.Is(err, ErrOriginalUnavailable) {
		return nil, err
	}
	if err != nil {
		return nil, ErrNotFound
	}
	defer func() { _ = file.Close() }()
	frame, _, _, err := s.renderVideoFrame(ctx, file, 0, 400, 80)
	return frame, err
}

// lookupNAS is record's source, nil when owner can no longer read it. An
// original that cannot be opened now is an error, never a missing one: what
// asks would drop the video for good.
func (s *Service) lookupNAS(ctx context.Context, q queryer, owner Principal, record assetRecord) (*NASSource, error) {
	if record.library.ownerUserID != owner.UserID {
		return nil, nil
	}
	file, source, err := s.openReference(ctx, q, record.objectID)
	if errors.Is(err, ErrNotFound) || errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return source, file.Close()
}

func (s *Service) openReference(ctx context.Context, q queryer, object string) (*os.File, *NASSource, error) {
	var source NASSource
	err := q.QueryRowContext(ctx, `SELECT a.uploaded_by,n.entry_id,a.name,o.size_bytes,a.modified_ms
		FROM venus_nas_sources n JOIN objects o ON o.id=n.object_id JOIN assets a ON a.object_id=o.id
		JOIN libraries l ON l.id=a.library_id AND l.owner_user_id=a.uploaded_by
		WHERE n.object_id=?`, object).Scan(&source.OwnerID, &source.EntryID, &source.Name, &source.Size, &source.ModifiedMS)
	if err != nil {
		return nil, nil, err
	}
	file, actual, err := s.openNAS(ctx, source)
	if err != nil {
		return nil, nil, err
	}
	if actual != object {
		_ = file.Close()
		return nil, nil, ErrNotFound
	}
	return file, &source, nil
}

// Only analysis and grant reads may resolve a NAS reference. Do not fall
// back to opening an album object if a changed or revoked file disappears.
func (s *Service) openMontageObject(ctx context.Context, object string) (*os.File, error) {
	if !isNAS(object) {
		return s.openObject(object)
	}
	// Queued background work may outlive the project that requested it.
	var granted bool
	if err := s.db.QueryRowContext(ctx, `SELECT ? IN (`+referencedObjects+`)`, object).Scan(&granted); err != nil {
		return nil, err
	}
	if !granted {
		return nil, fs.ErrNotExist
	}
	file, _, err := s.openReference(ctx, s.db, object)
	if errors.Is(err, ErrNotFound) || errors.Is(err, sql.ErrNoRows) {
		return nil, fs.ErrNotExist
	}
	return file, err
}

// Grant registration clears the timer. Start it again only after the last
// grant disappears. Expiry removes Catalog metadata, never a member's file.
func pruneNAS(ctx context.Context, tx *sql.Tx, now, cutoff string) error {
	if _, err := tx.ExecContext(ctx, `UPDATE venus_nas_sources SET unreferenced_since=?
		WHERE unreferenced_since IS NULL AND object_id NOT IN (`+referencedObjects+`)`, now); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM assets WHERE object_id IN (SELECT object_id FROM venus_nas_sources WHERE unreferenced_since<=?)", cutoff); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "DELETE FROM objects WHERE id IN (SELECT object_id FROM venus_nas_sources WHERE unreferenced_since<=?)", cutoff)
	return err
}
