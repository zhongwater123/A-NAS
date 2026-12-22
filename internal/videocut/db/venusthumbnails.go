package db

import (
	"context"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// HasVenusThumbnail checks the same file eligibility as SaveVenusThumbnail,
// including when space is reserved and only a repeat may succeed.
func (c *conn) HasVenusThumbnail(ctx context.Context, owner, projectID, fileID string, cutoff time.Time) (bool, error) {
	var saved bool
	err := queryRow(ctx, c.q, `SELECT t.file_id IS NOT NULL FROM venus_files f
		JOIN venus_projects p ON p.id = f.project_id
		LEFT JOIN venus_file_thumbnails t ON t.project_id = f.project_id AND t.file_id = f.id
		WHERE p.owner_user_id = ? AND p.id = ? AND f.id = ?
		    AND f.read AND NOT f.read_failed AND NOT f.added_on_cut AND `+notLapsedJoin,
		owner, projectID, fileID, sqlitedb.FormatTime(cutoff)).Scan(&saved)
	return saved, err
}

// SaveVenusThumbnail keeps the first JPEG the browser extracted for an
// existing, successfully read file. Each project belongs to one member.
func (c *conn) SaveVenusThumbnail(ctx context.Context, owner, projectID, fileID string, jpeg []byte, cutoff time.Time) error {
	res, err := c.q.ExecContext(ctx, `INSERT INTO venus_file_thumbnails(project_id, file_id, jpeg)
		SELECT f.project_id, f.id, ? FROM venus_files f
		JOIN venus_projects p ON p.id = f.project_id
		WHERE p.owner_user_id = ? AND p.id = ? AND f.id = ?
		    AND f.read AND NOT f.read_failed AND NOT f.added_on_cut AND `+notLapsedJoin+`
		ON CONFLICT(project_id, file_id) DO UPDATE SET jpeg = venus_file_thumbnails.jpeg`,
		jpeg, owner, projectID, fileID, sqlitedb.FormatTime(cutoff))
	if err != nil {
		return err
	}
	changed, err := res.RowsAffected()
	if err == nil && changed == 0 {
		return ErrNotFound
	}
	return err
}

// VenusPoster returns the immutable draft thumbnail together with its source
// identity in one read. NAS thumbnails require a fresh grant check.
type VenusPoster struct {
	JPEG                       []byte
	GrantID, AssetID, ObjectID string
}

func (c *conn) VenusThumbnail(ctx context.Context, owner, projectID, fileID string, cutoff time.Time) (VenusPoster, error) {
	var poster VenusPoster
	err := queryRow(ctx, c.q, `SELECT t.jpeg,p.grant_id,f.asset_id,f.object_id FROM venus_file_thumbnails t
 JOIN venus_projects p ON p.id=t.project_id
 JOIN venus_files f ON f.project_id=t.project_id AND f.id=t.file_id
 WHERE p.owner_user_id = ? AND p.id = ? AND t.file_id = ? AND `+notLapsedJoin,
		owner, projectID, fileID, sqlitedb.FormatTime(cutoff)).Scan(&poster.JPEG, &poster.GrantID, &poster.AssetID, &poster.ObjectID)
	return poster, err
}
