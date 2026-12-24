package files

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"time"

	"golang.org/x/sys/unix"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// SelectVideo records only the version explicitly selected by the signed-in
// member. The background reader cannot create this permission. File access
// is still checked by the broker for each subsequent read.
func (s *Service) SelectVideo(ctx context.Context, actor accounts.User, video Entry) error {
	file, err := s.openVideo(ctx, actor, video, true)
	if err != nil {
		return err
	}
	return file.Close()
}

// OpenSelectedVideo is the photo service's read-only access to the source
// video. Neither a session nor a path is part of a selection. A video gone,
// changed, not selected or no longer allowed is ErrNotFound, ErrForbidden or
// one of fs's; any other error says it cannot be opened now.
func (s *Service) OpenSelectedVideo(ctx context.Context, actor accounts.User, video Entry) (*os.File, error) {
	return s.openVideo(ctx, actor, video, false)
}

func (s *Service) openVideo(ctx context.Context, actor accounts.User, video Entry, selecting bool) (*os.File, error) {
	var spaceID string
	var inode uint64
	var changedNS int64
	err := s.store.db.QueryRowContext(ctx, `
        SELECT e.space_id, e.inode, COALESCE(v.changed_ns, 0)
        FROM entries e LEFT JOIN nas_video_selections v
            ON v.entry_id=e.id AND v.owner_id=? AND v.inode=e.inode
        WHERE e.id=? AND e.trashed=0 AND (? OR v.entry_id IS NOT NULL)`,
		actor.ID, video.ID, selecting).Scan(&spaceID, &inode, &changedNS)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	// As for sharing, a read-only administrative view cannot supply videos.
	root, err := s.shareRoot(ctx, actor, spaceID)
	if err != nil {
		return nil, err
	}
	entry, path, err := s.entryPath(ctx, root, spaceID, video.ID)
	if err != nil {
		return nil, err
	}
	if entry.Kind != EntryKindFile || entry.Name != video.Name || entry.SizeBytes != video.SizeBytes || entry.ModifiedAt.UnixMilli() != video.ModifiedAt.UnixMilli() {
		return nil, ErrNotFound
	}
	file, err := s.fs.Open(ctx, path)
	if err != nil {
		return nil, err
	}
	// Check the descriptor itself: a concurrent replace after the catalog
	// lookup must not slip a different file into the grant.
	var stat unix.Stat_t
	flags, err := unix.FcntlInt(file.Fd(), unix.F_GETFL, 0)
	if err != nil || flags&unix.O_ACCMODE != unix.O_RDONLY || unix.Fstat(int(file.Fd()), &stat) != nil ||
		stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Ino != inode || stat.Size != video.SizeBytes ||
		!time.Unix(0, stat.Mtim.Nano()).Equal(entry.ModifiedAt) || (!selecting && stat.Ctim.Nano() != changedNS) {
		_ = file.Close()
		return nil, ErrNotFound
	}
	if selecting {
		if _, err := s.store.db.ExecContext(ctx, `
            INSERT INTO nas_video_selections(entry_id,owner_id,inode,changed_ns) VALUES (?,?,?,?)
            ON CONFLICT(entry_id,owner_id) DO UPDATE SET inode=excluded.inode, changed_ns=excluded.changed_ns`,
			video.ID, actor.ID, inode, stat.Ctim.Nano()); err != nil {
			_ = file.Close()
			return nil, err
		}
	}
	return file, nil
}
