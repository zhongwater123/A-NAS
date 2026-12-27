package workspace

import (
	"context"
	"database/sql"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// TrashedPage is a deleted page as the trash shows it.
type TrashedPage struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	CreatedBy Person    `json:"createdBy"`
	DeletedBy Person    `json:"deletedBy"`
	DeletedAt time.Time `json:"deletedAt"`
	// PurgeAt is when the page and its versions go for good.
	PurgeAt time.Time `json:"purgeAt"`
	// Versions is how many versions come back with the page.
	Versions int `json:"versions"`
	// SizeBytes is what its versions take up, which purging frees.
	SizeBytes int64 `json:"sizeBytes"`
}

// Trash lists the deleted pages, the most recently deleted first. Everyone
// who uses the workspace sees them, as they saw the pages before.
func (s *Store) Trash(ctx context.Context) ([]TrashedPage, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, title, created_by, created_by_name, deleted_by, deleted_by_name, deleted_at, latest_version,
    (SELECT COALESCE(SUM(size), 0) FROM versions WHERE page_id = pages.id)
FROM pages WHERE deleted_at <> '' ORDER BY deleted_at DESC, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pages := []TrashedPage{}
	for rows.Next() {
		var page TrashedPage
		var deletedAt string
		if err := rows.Scan(&page.ID, &page.Title, &page.CreatedBy.ID, &page.CreatedBy.Name, &page.DeletedBy.ID, &page.DeletedBy.Name,
			&deletedAt, &page.Versions, &page.SizeBytes); err != nil {
			return nil, err
		}
		page.DeletedAt = parseTime(deletedAt)
		page.PurgeAt = page.DeletedAt.AddDate(0, 0, TrashDays)
		pages = append(pages, page)
	}
	return pages, rows.Err()
}

// RestorePage brings a page back from the trash with all its versions, in
// its place in the list. Only the account that uploaded it and
// administrators may.
func (s *Store) RestorePage(ctx context.Context, actor Actor, pageID string) (PageSummary, error) {
	s.writes.Lock()
	defer s.writes.Unlock()
	var page PageSummary
	err := sqlitedb.WithTx(ctx, s.db, func(tx *sql.Tx) error {
		title, err := s.mayManage(ctx, tx, actor, pageID, true)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE pages SET deleted_at = '', deleted_by = '', deleted_by_name = '' WHERE id = ?", pageID); err != nil {
			return err
		}
		if err := s.audit(ctx, tx, actor, "workspace.page_restored", "page", pageID, title); err != nil {
			return err
		}
		page, _, err = describe(ctx, tx, pageID, 0, nil)
		return err
	})
	if err != nil {
		return PageSummary{}, err
	}
	return page, nil
}

// PurgePage removes the page and all its versions only for the deletion the
// uploader or administrator confirmed. A restored page keeps its ID and
// may return to the trash with new versions while the dialog is open.
func (s *Store) PurgePage(ctx context.Context, actor Actor, pageID string, deletedAt time.Time, versions int) error {
	s.writes.Lock()
	defer s.writes.Unlock()
	return sqlitedb.WithTx(ctx, s.db, func(tx *sql.Tx) error {
		title, err := s.mayManage(ctx, tx, actor, pageID, true)
		if err != nil {
			return err
		}
		result, err := tx.ExecContext(ctx, "DELETE FROM pages WHERE id = ? AND deleted_at = ? AND latest_version = ?",
			pageID, formatTime(deletedAt), versions)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return ErrTrashChanged
		}
		return s.audit(ctx, tx, actor, "workspace.page_purged", "page", pageID, title)
	})
}

// emptyTrash removes the pages deleted more than TrashDays ago. Each one is
// recorded in the activity of whoever deleted it, unless that account has
// been deleted (RemoveAccount).
func (s *Store) emptyTrash(ctx context.Context) error {
	s.writes.Lock()
	defer s.writes.Unlock()
	cutoff := formatTime(s.now().AddDate(0, 0, -TrashDays))
	return sqlitedb.WithTx(ctx, s.db, func(tx *sql.Tx) error {
		expired, err := deleteExpired(ctx, tx, cutoff)
		if err != nil {
			return err
		}
		for _, page := range expired {
			if page.deletedBy == "" {
				continue
			}
			if err := s.audit(ctx, tx, Actor{AccountID: page.deletedBy}, "workspace.page_expired", "page", page.id, page.title); err != nil {
				return err
			}
		}
		return nil
	})
}

type expiredPage struct{ id, title, deletedBy string }

// deleteExpired removes the pages deleted at or before cutoff, with their
// versions, and returns them; the rows are read to the end and closed before
// the transaction is used again.
func deleteExpired(ctx context.Context, tx *sql.Tx, cutoff string) ([]expiredPage, error) {
	rows, err := tx.QueryContext(ctx, "DELETE FROM pages WHERE deleted_at <> '' AND deleted_at <= ? RETURNING id, title, deleted_by", cutoff)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var pages []expiredPage
	for rows.Next() {
		var page expiredPage
		if err := rows.Scan(&page.id, &page.title, &page.deletedBy); err != nil {
			return nil, err
		}
		pages = append(pages, page)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return pages, rows.Close()
}
