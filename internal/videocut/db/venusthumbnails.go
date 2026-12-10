package db

import (
	"context"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// SaveVenusThumbnail keeps the first JPEG the browser extracted for an
// existing, successfully read file. Each project belongs to one member.
func (c *conn) SaveVenusThumbnail(ctx context.Context, owner, projectID, fileID string, jpeg []byte, cutoff time.Time) error {
	res, err := c.q.ExecContext(ctx, `INSERT INTO venus_file_thumbnails(project_id, file_id, jpeg)
		SELECT f.project_id, f.id, ? FROM venus_files f
		JOIN venus_projects p ON p.id = f.project_id
		WHERE p.owner_user_id = ? AND p.id = ? AND f.id = ?
		    AND f.read AND NOT f.read_failed AND NOT f.added_on_cut AND `+notLapsed+`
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

func (c *conn) VenusThumbnail(ctx context.Context, owner, projectID, fileID string, cutoff time.Time) ([]byte, error) {
	var jpeg []byte
	err := queryRow(ctx, c.q, `SELECT t.jpeg FROM venus_file_thumbnails t
		JOIN venus_projects p ON p.id = t.project_id
		WHERE p.owner_user_id = ? AND p.id = ? AND t.file_id = ? AND `+notLapsed,
		owner, projectID, fileID, sqlitedb.FormatTime(cutoff)).Scan(&jpeg)
	return jpeg, err
}
