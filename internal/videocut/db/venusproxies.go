package db

import (
	"context"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of Venus's preview proxies (#934,
// docs/architecture/venus-preview-proxy.md, 决策 2): a row a video of a
// project, written only by these statements, never with the project's
// files, and gone with the project.

// How a video's proxy stands (VideoCutProjectAsset.proxy).
const (
	ProxyPending = "pending"
	ProxyReady   = "ready"
	ProxyFailed  = "failed"
)

// VenusProxyRow is a video's proxy as kept. ObjectID is the content the
// video was given as, "" for one given before #852 J1. Reason is why it
// failed, "" while it has not.
type VenusProxyRow struct {
	ProjectID, AssetID, ObjectID string
	Added                        time.Time
	State, Reason                string
	// Tries is how often the worker failed it in a row.
	Tries int
}

// Why a proxy failed (VenusProxyRow.Reason).
const (
	ProxyUnreadable   = "unreadable"
	ProxySourceGone   = "source_gone"
	ProxyWorkerFailed = "worker_failed"
)

// AddVenusProxy notes that project projectID was given its video assetID
// as objectID at at: its proxy waits to be made. A video the project was
// given already keeps its row, as it stands.
func (tx *Tx) AddVenusProxy(ctx context.Context, projectID, assetID, objectID string, at time.Time) error {
	_, err := tx.tx.ExecContext(ctx, `INSERT INTO venus_proxies(project_id, asset_id, object_id, added_at) VALUES(?, ?, ?, ?)
		ON CONFLICT(project_id, asset_id) DO NOTHING`, projectID, assetID, objectID, sqlitedb.FormatTime(at))
	return err
}

// venusProxyColumns are the columns scanVenusProxy reads, of venus_proxies
// as x.
const venusProxyColumns = "x.project_id, x.asset_id, x.object_id, x.added_at, x.state, x.reason, x.tries"

// scanVenusProxy reads a row of venusProxyColumns, then extra.
func scanVenusProxy(scan func(...any) error, extra ...any) (VenusProxyRow, error) {
	var (
		proxy VenusProxyRow
		added string
	)
	err := scan(append([]any{&proxy.ProjectID, &proxy.AssetID, &proxy.ObjectID, &added, &proxy.State, &proxy.Reason, &proxy.Tries}, extra...)...)
	proxy.Added = timeOrZero(added)
	return proxy, err
}

// VenusProxy is project projectID's video assetID's proxy; ErrNotFound
// when the project was not given it.
func (c *conn) VenusProxy(ctx context.Context, projectID, assetID string) (VenusProxyRow, error) {
	return scanVenusProxy(queryRow(ctx, c.q, `SELECT `+venusProxyColumns+` FROM venus_proxies x
		WHERE x.project_id = ? AND x.asset_id = ?`, projectID, assetID).Scan)
}

// VenusProxyStates are how project projectID's videos' proxies stand, by
// video.
func (c *conn) VenusProxyStates(ctx context.Context, projectID string) (map[string]string, error) {
	rows, err := c.q.QueryContext(ctx, "SELECT asset_id, state FROM venus_proxies WHERE project_id = ?", projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	states := map[string]string{}
	for rows.Next() {
		var asset, state string
		if err := rows.Scan(&asset, &state); err != nil {
			return nil, err
		}
		states[asset] = state
	}
	return states, rows.Err()
}

// SetVenusProxy sets how project projectID's video assetID's proxy stands
// and why it failed ("" when it did not); false when the project no longer
// has it, as when it was deleted meanwhile.
func (c *conn) SetVenusProxy(ctx context.Context, projectID, assetID, state, reason string) (bool, error) {
	return c.setVenusProxy(ctx, "UPDATE venus_proxies SET state = ?, reason = ? WHERE project_id = ? AND asset_id = ?",
		state, reason, projectID, assetID)
}

// NextVenusProxy is the proxy to make next at now, and the grant its
// project reaches its video by (决策 2, 取下一段): one waiting whose time
// came, of a project holding a grant; first the one an export took the turn
// of, then those of the projects the film page asked for, the latest first,
// and within a project those it asked for alone, the latest first; then in
// the order the videos were given. ErrNotFound when none is due.
func (c *conn) NextVenusProxy(ctx context.Context, now time.Time) (VenusProxyRow, string, error) {
	var grant string
	proxy, err := scanVenusProxy(queryRow(ctx, c.q, `SELECT `+venusProxyColumns+`, p.grant_id
		FROM venus_proxies x JOIN venus_projects p ON p.id = x.project_id
		WHERE x.state = 'pending' AND (x.due_at IS NULL OR x.due_at <= ?) AND p.grant_id <> ''
		ORDER BY x.yielded_at IS NULL, x.yielded_at, x.wanted_at IS NULL, x.wanted_at DESC,
			x.asked_at IS NULL, x.asked_at DESC, x.added_at, x.project_id, x.asset_id
		LIMIT 1`, sqlitedb.FormatTime(now)).Scan, &grant)
	return proxy, grant, err
}

// NextVenusProxyDue is when the first proxy waiting for its time is due;
// ErrNotFound when none waits.
func (c *conn) NextVenusProxyDue(ctx context.Context) (time.Time, error) {
	var due string
	err := queryRow(ctx, c.q, `SELECT x.due_at FROM venus_proxies x JOIN venus_projects p ON p.id = x.project_id
		WHERE x.state = 'pending' AND x.due_at IS NOT NULL AND p.grant_id <> '' ORDER BY x.due_at LIMIT 1`).Scan(&due)
	if err != nil {
		return time.Time{}, err
	}
	return time.Parse(time.RFC3339Nano, due)
}

// StartVenusProxy notes that project projectID's video assetID's proxy is
// being made: an export took its turn no more (决策 3).
func (c *conn) StartVenusProxy(ctx context.Context, projectID, assetID string) error {
	_, err := c.q.ExecContext(ctx, "UPDATE venus_proxies SET yielded_at = NULL WHERE project_id = ? AND asset_id = ?", projectID, assetID)
	return err
}

// FinishVenusProxy makes project projectID's video assetID's proxy ready;
// false when the project no longer has it.
func (c *conn) FinishVenusProxy(ctx context.Context, projectID, assetID string) (bool, error) {
	return c.setVenusProxy(ctx, `UPDATE venus_proxies SET state = 'ready', reason = '', tries = 0, due_at = NULL, wanted_at = NULL,
		asked_at = NULL, yielded_at = NULL WHERE project_id = ? AND asset_id = ? AND state = 'pending'`, projectID, assetID)
}

// FailVenusProxy makes project projectID's video assetID's proxy failed for
// reason; false when the project no longer has it.
func (c *conn) FailVenusProxy(ctx context.Context, projectID, assetID, reason string) (bool, error) {
	return c.setVenusProxy(ctx, `UPDATE venus_proxies SET state = 'failed', reason = ?, due_at = NULL, wanted_at = NULL,
		asked_at = NULL, yielded_at = NULL WHERE project_id = ? AND asset_id = ? AND state = 'pending'`, reason, projectID, assetID)
}

// DeferVenusProxy leaves project projectID's video assetID's proxy waiting
// until due, a try counted or not: false when the project no longer has it.
func (c *conn) DeferVenusProxy(ctx context.Context, projectID, assetID string, due time.Time, counted bool) (bool, error) {
	return c.setVenusProxy(ctx, `UPDATE venus_proxies SET due_at = ?, tries = tries + ? WHERE project_id = ? AND asset_id = ?
		AND state = 'pending'`, sqlitedb.FormatTime(due), counted, projectID, assetID)
}

func (c *conn) setVenusProxy(ctx context.Context, query string, args ...any) (bool, error) {
	result, err := c.q.ExecContext(ctx, query, args...)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed > 0, err
}

// YieldVenusProxy notes that project projectID's video assetID's proxy
// gave its turn to an export at at (决策 3): it waits, made first once the
// export ends, the try not counted.
func (c *conn) YieldVenusProxy(ctx context.Context, projectID, assetID string, at time.Time) (bool, error) {
	return c.setVenusProxy(ctx, `UPDATE venus_proxies SET yielded_at = ?, due_at = NULL WHERE project_id = ? AND asset_id = ?
		AND state = 'pending'`, sqlitedb.FormatTime(at), projectID, assetID)
}

// WantVenusProject notes that the film page asked for project projectID's
// proxies at at, those waiting (决策 4): they go before those of projects
// asked for earlier.
func (c *conn) WantVenusProject(ctx context.Context, projectID string, at time.Time) error {
	_, err := c.q.ExecContext(ctx, `UPDATE venus_proxies SET wanted_at = ? WHERE project_id = ? AND state = 'pending'`,
		sqlitedb.FormatTime(at), projectID)
	return err
}

// AskVenusProxy notes that the film page asked for project projectID's
// video assetID's proxy itself at at, if it waits (决策 4): it goes before
// its project's others however often the project is asked for again.
func (c *conn) AskVenusProxy(ctx context.Context, projectID, assetID string, at time.Time) error {
	_, err := c.q.ExecContext(ctx, `UPDATE venus_proxies SET asked_at = ? WHERE project_id = ? AND asset_id = ? AND state = 'pending'`,
		sqlitedb.FormatTime(at), projectID, assetID)
	return err
}

// OwnerVenusProjectIDs are the ids of owner's Venus projects.
func (c *conn) OwnerVenusProjectIDs(ctx context.Context, owner string) ([]string, error) {
	return column[string](ctx, c.q, "SELECT id FROM venus_projects WHERE owner_user_id = ?", owner)
}

// VenusProjectIDs are the ids of every Venus project there.
func (c *conn) VenusProjectIDs(ctx context.Context) ([]string, error) {
	return column[string](ctx, c.q, "SELECT id FROM venus_projects")
}
