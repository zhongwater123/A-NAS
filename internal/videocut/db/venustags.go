package db

import (
	"context"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of venus_tags: the suggested tags of a Venus
// project's footage (docs/specs/venus-candidate-tags.md).

// VenusTags are the tags kept of Venus project id and the key they were made
// under; ErrNotFound when it has none.
func (c *conn) VenusTags(ctx context.Context, id string) (key, tags string, err error) {
	err = queryRow(ctx, c.q, "SELECT key, tags_json FROM venus_tags WHERE project_id = ?", id).Scan(&key, &tags)
	return key, tags, err
}

// KeepVenusTags keeps tags, made under key, as Venus project id's, in the
// place of those before; nothing when the project is gone.
func (c *conn) KeepVenusTags(ctx context.Context, id, key, tags string, at time.Time) error {
	_, err := c.q.ExecContext(ctx, `INSERT INTO venus_tags(project_id, key, tags_json, created_at)
		SELECT id, ?, ?, ? FROM venus_projects WHERE id = ?
		ON CONFLICT(project_id) DO UPDATE SET key = excluded.key, tags_json = excluded.tags_json, created_at = excluded.created_at`,
		key, tags, sqlitedb.FormatTime(at), id)
	return err
}
