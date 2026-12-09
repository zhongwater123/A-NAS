package activityapi

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/files"
)

func BenchmarkActivityHandlerWithHistory(b *testing.B) {
	dir := b.TempDir()
	accountsPath, filesPath := filepath.Join(dir, "control.db"), filepath.Join(dir, "files.db")
	accountStore, err := accounts.OpenSQLite(accountsPath)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = accountStore.Close() })
	fileStore, err := files.OpenSQLite(filesPath)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = fileStore.Close() })
	accountService := accounts.NewService(accountStore, nil, accounts.Options{})

	// Five sources with 2,000 synthetic events each. Read real SQLite pages.
	var callbacks [5]func(*http.Request, activity.Query) ([]activity.Event, error)
	for i, action := range []string{"session.signed_in", "file.uploaded", "photo.imported", "family.joined", "workspace.page_saved"} {
		path := ":memory:"
		if i == 0 {
			path = accountsPath
		}
		if i == 1 {
			path = filesPath
		}
		db, openErr := sql.Open("sqlite3", path)
		if openErr != nil {
			b.Fatal(openErr)
		}
		b.Cleanup(func() { _ = db.Close() })
		if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS audit_events (
id TEXT PRIMARY KEY, actor_user_id TEXT, action TEXT NOT NULL, resource_type TEXT NOT NULL,
resource_id TEXT NOT NULL, occurred_at TEXT NOT NULL, detail TEXT NOT NULL)`); err != nil {
			b.Fatal(err)
		}
		if _, err = db.Exec(activity.IndexStatement); err != nil {
			b.Fatal(err)
		}
		if _, err = db.Exec(`WITH RECURSIVE n(v) AS (SELECT 0 UNION ALL SELECT v+1 FROM n WHERE v<1999)
INSERT INTO audit_events (id, actor_user_id, action, resource_type, resource_id, occurred_at, detail)
SELECT printf('event:%07d',v*5+?), 'synthetic-admin', ?, 'fixture', printf('resource:%04d',v),
'2026-12-09T00:00:00Z', 'synthetic activity' FROM n`, i, action); err != nil {
			b.Fatal(err)
		}
		if i < 2 {
			continue // the account and file services own these databases
		}
		callbacks[i] = func(r *http.Request, q activity.Query) ([]activity.Event, error) {
			return (activity.Table{DB: db}).List(r.Context(), q)
		}
	}
	api := New(Sources{Accounts: accountService,
		Files:  files.NewLocalService(fileStore, filepath.Join(dir, "volume"), accountService, files.Options{}),
		Photos: callbacks[2], Family: callbacks[3], Workspace: callbacks[4], Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	session := accounts.Session{User: accounts.User{ID: "synthetic-admin", Role: accounts.RoleAdmin, Status: accounts.UserStatusActive}}
	for _, limit := range []int{50, 200} {
		b.Run(fmt.Sprint(limit), func(b *testing.B) {
			r := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/activity?limit=%d", limit), nil)
			w := httptest.NewRecorder()
			api.activity(w, r, session)
			var page activityResponse
			if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil || w.Code != http.StatusOK ||
				len(page.Items) != limit || page.Next == "" || len(page.Unavailable) > 0 {
				b.Fatalf("fixture returned %d rows, unavailable %v, status %d, err %v",
					len(page.Items), page.Unavailable, w.Code, err)
			}
			b.ReportAllocs()
			for b.Loop() {
				w := httptest.NewRecorder()
				api.activity(w, r, session)
				if w.Code != http.StatusOK || w.Body.Len() == 0 {
					b.Fatalf("activity returned %d: %s", w.Code, w.Body)
				}
			}
		})
	}
}
