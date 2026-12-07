package db

import (
	"context"
	"database/sql"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The film page's assistant (#887): a row a sentence in assistant_messages,
// the round's while it is open (ended_at NULL) and its record once it ended;
// a reply's latest rating in assistant_ratings.

// AssistantMessageRow is one sentence as registered: its round's token by
// its hash, and until when the round may end.
type AssistantMessageRow struct {
	ID, ProjectID, Owner, Text string
	Slot                       *int
	TokenHash                  string
	Expires, Created           time.Time
	Versions                   string
}

// InsertAssistantMessage registers a sentence's round.
func (c *conn) InsertAssistantMessage(ctx context.Context, row AssistantMessageRow) error {
	_, err := c.q.ExecContext(ctx, `INSERT INTO assistant_messages(id, project_id, owner_user_id, text, slot, token_hash, expires_at, versions_json, created_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`, row.ID, row.ProjectID, row.Owner, row.Text, row.Slot, row.TokenHash,
		sqlitedb.FormatTime(row.Expires), row.Versions, sqlitedb.FormatTime(row.Created))
	return err
}

// AssistantRoundRow is a sentence's round as it stands: Ended once it ended,
// with the reply it ended with, if any.
type AssistantRoundRow struct {
	ID, ProjectID, Owner string
	Slot                 *int
	Expires, Created     time.Time
	Rejections           int
	Ended                bool
	// EndedAt is when it ended; zero while it is open.
	EndedAt time.Time
	Reply   *string
}

const assistantRoundColumns = `id, project_id, owner_user_id, slot, expires_at, created_at, rejections, ended_at, reply_json`

func scanAssistantRound(scan func(...any) error) (AssistantRoundRow, error) {
	var row AssistantRoundRow
	var expires, created string
	var ended *string
	if err := scan(&row.ID, &row.ProjectID, &row.Owner, &row.Slot, &expires, &created, &row.Rejections, &ended, &row.Reply); err != nil {
		return AssistantRoundRow{}, err
	}
	var err error
	if row.Expires, err = time.Parse(time.RFC3339Nano, expires); err != nil {
		return AssistantRoundRow{}, err
	}
	if ended != nil {
		row.Ended = true
		if row.EndedAt, err = time.Parse(time.RFC3339Nano, *ended); err != nil {
			return AssistantRoundRow{}, err
		}
	}
	row.Created, err = time.Parse(time.RFC3339Nano, created)
	return row, err
}

// AssistantRoundByToken is the round whose token hashes to tokenHash.
func (c *conn) AssistantRoundByToken(ctx context.Context, tokenHash string) (AssistantRoundRow, error) {
	return scanAssistantRound(queryRow(ctx, c.q, "SELECT "+assistantRoundColumns+" FROM assistant_messages WHERE token_hash = ?", tokenHash).Scan)
}

// AssistantMessage is the sentence id.
func (c *conn) AssistantMessage(ctx context.Context, id string) (AssistantRoundRow, error) {
	return scanAssistantRound(queryRow(ctx, c.q, "SELECT "+assistantRoundColumns+" FROM assistant_messages WHERE id = ?", id).Scan)
}

// CountAssistantRejection counts one more rejected call of the open round
// id: how many there are now, ErrNotFound once the round ended.
func (c *conn) CountAssistantRejection(ctx context.Context, id string) (int, error) {
	var n int
	err := queryRow(ctx, c.q, `UPDATE assistant_messages SET rejections = rejections + 1 WHERE id = ? AND ended_at IS NULL
		RETURNING rejections`, id).Scan(&n)
	return n, err
}

// AssistantEnd is how a round ended: its intent, its reply (empty for none),
// the search's words and count, what went wrong, why the model could not be
// used, and how long the round took.
type AssistantEnd struct {
	Intent, Reply, Query, Error, Unavailable string
	ResultCount                              *int
	Ended                                    time.Time
	Took                                     time.Duration
}

// EndAssistantRound ends the open round id as end says, and reports whether
// it did: false when it had already ended.
func (c *conn) EndAssistantRound(ctx context.Context, id string, end AssistantEnd) (bool, error) {
	var reply *string
	if end.Reply != "" {
		reply = &end.Reply
	}
	result, err := c.q.ExecContext(ctx, `UPDATE assistant_messages SET ended_at = ?, intent = ?, reply_json = ?, query = ?, result_count = ?,
		error = ?, unavailable_reason = ?, duration_ms = ? WHERE id = ? AND ended_at IS NULL`, sqlitedb.FormatTime(end.Ended), end.Intent, reply,
		end.Query, end.ResultCount, end.Error, end.Unavailable, max(end.Took, 0).Milliseconds(), id)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}

// AssistantToolCallRow is one tool call of a round: its arguments without
// the token, the status it answered and whether that settled the round, and
// when it came and when it was answered.
type AssistantToolCallRow struct {
	MessageID, Name, Arguments, Status string
	Final                              bool
	Arrived, Returned                  time.Time
}

// InsertAssistantToolCall keeps one tool call of a round, after its others.
func (c *conn) InsertAssistantToolCall(ctx context.Context, row AssistantToolCallRow) error {
	_, err := c.q.ExecContext(ctx, `INSERT INTO assistant_tool_calls(message_id, seq, name, arguments_json, status, final, arrived_at, returned_at)
		VALUES(?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM assistant_tool_calls WHERE message_id = ?), ?, ?, ?, ?, ?, ?)`,
		row.MessageID, row.MessageID, row.Name, row.Arguments, row.Status, row.Final, sqlitedb.FormatTime(row.Arrived), sqlitedb.FormatTime(row.Returned))
	return err
}

// AssistantToolCalls are the tool calls of round id, in the order they were kept.
func (c *conn) AssistantToolCalls(ctx context.Context, id string) ([]AssistantToolCallRow, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT name, arguments_json, status, final, arrived_at, returned_at FROM assistant_tool_calls
		WHERE message_id = ? ORDER BY seq`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var calls []AssistantToolCallRow
	for rows.Next() {
		call := AssistantToolCallRow{MessageID: id}
		var arrived, returned string
		if err := rows.Scan(&call.Name, &call.Arguments, &call.Status, &call.Final, &arrived, &returned); err != nil {
			return nil, err
		}
		if call.Arrived, err = time.Parse(time.RFC3339Nano, arrived); err != nil {
			return nil, err
		}
		if call.Returned, err = time.Parse(time.RFC3339Nano, returned); err != nil {
			return nil, err
		}
		calls = append(calls, call)
	}
	return calls, rows.Err()
}

// SetAssistantTimings keeps the timings of the ended round id.
func (c *conn) SetAssistantTimings(ctx context.Context, id, timings string) error {
	_, err := c.q.ExecContext(ctx, "UPDATE assistant_messages SET timings_json = ? WHERE id = ? AND ended_at IS NOT NULL", timings, id)
	return err
}

// ExpiredAssistantRounds are the open rounds whose time ran out before now.
func (c *conn) ExpiredAssistantRounds(ctx context.Context, now time.Time) ([]string, error) {
	return column[string](ctx, c.q, "SELECT id FROM assistant_messages WHERE ended_at IS NULL AND expires_at < ? ORDER BY expires_at",
		sqlitedb.FormatTime(now))
}

// DeleteOwnerAssistantMessages forgets the sentences owner said, with their
// ratings: those on the sample, which no project of theirs takes along.
func (c *conn) DeleteOwnerAssistantMessages(ctx context.Context, owner string) error {
	if _, err := c.q.ExecContext(ctx, "DELETE FROM assistant_messages WHERE owner_user_id = ?", owner); err != nil {
		return err
	}
	// The openings' conversations were the member's too.
	_, err := c.q.ExecContext(ctx, "DELETE FROM assistant_conversations WHERE owner_user_id = ?", owner)
	return err
}

// AssistantConversationRow is an opening's conversation of the member's
// planning instance (anas-api's): the stored conversation, when it was begun
// and last used, and when the page left it, should its removal have failed
// (zero while it has not).
type AssistantConversationRow struct {
	ProjectID, ConversationID, StoredSessionID string
	Created, Used, Left                        time.Time
}

// KeepAssistantConversation keeps owner's opening's conversation as used at
// row.Used: a new one, or the same one used again; an opening that begins
// another (its last was gone) takes the new stored conversation, not left.
func (c *conn) KeepAssistantConversation(ctx context.Context, owner string, row AssistantConversationRow) error {
	_, err := c.q.ExecContext(ctx, `INSERT INTO assistant_conversations(owner_user_id, project_id, conversation_id, stored_session_id, created_at, used_at)
		VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(owner_user_id, project_id, conversation_id) DO UPDATE SET
		created_at = CASE WHEN stored_session_id = excluded.stored_session_id THEN created_at ELSE excluded.created_at END,
		left_at = CASE WHEN stored_session_id = excluded.stored_session_id THEN left_at ELSE NULL END,
		stored_session_id = excluded.stored_session_id, used_at = excluded.used_at`,
		owner, row.ProjectID, row.ConversationID, row.StoredSessionID, sqlitedb.FormatTime(row.Created), sqlitedb.FormatTime(row.Used))
	return err
}

// AssistantConversations are owner's openings' conversations, the least
// recently used first.
func (c *conn) AssistantConversations(ctx context.Context, owner string) ([]AssistantConversationRow, error) {
	rows, err := c.q.QueryContext(ctx, `SELECT project_id, conversation_id, stored_session_id, created_at, used_at, left_at FROM assistant_conversations
		WHERE owner_user_id = ? ORDER BY used_at, project_id, conversation_id`, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []AssistantConversationRow
	for rows.Next() {
		var r AssistantConversationRow
		var created, used string
		var left sql.NullString
		if err := rows.Scan(&r.ProjectID, &r.ConversationID, &r.StoredSessionID, &created, &used, &left); err != nil {
			return nil, err
		}
		if r.Created, err = time.Parse(time.RFC3339Nano, created); err != nil {
			return nil, err
		}
		if r.Used, err = time.Parse(time.RFC3339Nano, used); err != nil {
			return nil, err
		}
		if left.Valid {
			if r.Left, err = time.Parse(time.RFC3339Nano, left.String); err != nil {
				return nil, err
			}
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// LeaveAssistantConversation notes, at at, that the page left owner's
// opening whose conversation is stored, and its removal failed: the member's
// next sentence removes it, however recently it was used.
func (c *conn) LeaveAssistantConversation(ctx context.Context, owner, stored string, at time.Time) error {
	_, err := c.q.ExecContext(ctx, "UPDATE assistant_conversations SET left_at = COALESCE(left_at, ?) WHERE owner_user_id = ? AND stored_session_id = ?",
		sqlitedb.FormatTime(at), owner, stored)
	return err
}

// ForgetAssistantConversation forgets owner's opening whose conversation is
// stored, once it was removed from the member's instance.
func (c *conn) ForgetAssistantConversation(ctx context.Context, owner, stored string) error {
	_, err := c.q.ExecContext(ctx, "DELETE FROM assistant_conversations WHERE owner_user_id = ? AND stored_session_id = ?", owner, stored)
	return err
}

// AssistantRatingRow is a reply's latest rating.
type AssistantRatingRow struct {
	MessageID, ProjectID, Rating, Reasons, Text string
	Updated                                     time.Time
}

// SetAssistantRating keeps row as its reply's latest rating.
func (c *conn) SetAssistantRating(ctx context.Context, row AssistantRatingRow) error {
	_, err := c.q.ExecContext(ctx, `INSERT INTO assistant_ratings(message_id, project_id, rating, reasons_json, text, updated_at) VALUES(?, ?, ?, ?, ?, ?)
		ON CONFLICT(message_id) DO UPDATE SET rating = excluded.rating, reasons_json = excluded.reasons_json, text = excluded.text,
		updated_at = excluded.updated_at`, row.MessageID, row.ProjectID, row.Rating, row.Reasons, row.Text, sqlitedb.FormatTime(row.Updated))
	return err
}

// DeleteAssistantRating takes back the rating of messageID.
func (c *conn) DeleteAssistantRating(ctx context.Context, messageID string) error {
	_, err := c.q.ExecContext(ctx, "DELETE FROM assistant_ratings WHERE message_id = ?", messageID)
	return err
}

// AssistantRating is messageID's rating, ErrNotFound without one.
func (c *conn) AssistantRating(ctx context.Context, messageID string) (AssistantRatingRow, error) {
	row := AssistantRatingRow{MessageID: messageID}
	var updated string
	err := queryRow(ctx, c.q, "SELECT project_id, rating, reasons_json, text, updated_at FROM assistant_ratings WHERE message_id = ?", messageID).
		Scan(&row.ProjectID, &row.Rating, &row.Reasons, &row.Text, &updated)
	row.Updated = timeOrZero(updated)
	return row, err
}

// AssistantRecord is an ended sentence as it is exported (PRD M8-7): who
// said it is not.
type AssistantRecord struct {
	ID, ProjectID, Created, Text string
	Slot                         *int64
	Intent                       string
	Reply                        *string
	Query                        string
	ResultCount                  *int64
	Error, Unavailable, Versions string
	DurationMS                   *int64
	Timings                      string
}

// EachAssistantRecord calls each with the ended sentences, the earliest
// first.
func (d *DB) EachAssistantRecord(ctx context.Context, each func(AssistantRecord) error) error {
	rows, err := d.db.QueryContext(ctx, `SELECT id, project_id, created_at, text, slot, intent, reply_json, query, result_count, error,
		unavailable_reason, versions_json, duration_ms, timings_json FROM assistant_messages WHERE ended_at IS NOT NULL ORDER BY created_at, id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var r AssistantRecord
		if err := rows.Scan(&r.ID, &r.ProjectID, &r.Created, &r.Text, &r.Slot, &r.Intent, &r.Reply, &r.Query, &r.ResultCount, &r.Error,
			&r.Unavailable, &r.Versions, &r.DurationMS, &r.Timings); err != nil {
			return err
		}
		if err := each(r); err != nil {
			return err
		}
	}
	return rows.Err()
}

// EachAssistantToolCall calls each with the tool calls of the ended
// sentences, the earliest sentence's first, each sentence's in order.
func (d *DB) EachAssistantToolCall(ctx context.Context, each func(row AssistantToolCallRow, seq int, arrived, returned string) error) error {
	rows, err := d.db.QueryContext(ctx, `SELECT c.message_id, c.seq, c.name, c.arguments_json, c.status, c.final, c.arrived_at, c.returned_at
		FROM assistant_tool_calls c JOIN assistant_messages m ON m.id = c.message_id WHERE m.ended_at IS NOT NULL
		ORDER BY m.created_at, m.id, c.seq`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var r AssistantToolCallRow
		var seq int
		var arrived, returned string
		if err := rows.Scan(&r.MessageID, &seq, &r.Name, &r.Arguments, &r.Status, &r.Final, &arrived, &returned); err != nil {
			return err
		}
		if err := each(r, seq, arrived, returned); err != nil {
			return err
		}
	}
	return rows.Err()
}

// EachAssistantRating calls each with the ratings, the earliest first.
func (d *DB) EachAssistantRating(ctx context.Context, each func(AssistantRatingRow, string) error) error {
	rows, err := d.db.QueryContext(ctx, "SELECT message_id, project_id, rating, reasons_json, text, updated_at FROM assistant_ratings ORDER BY updated_at, message_id")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var r AssistantRatingRow
		var updated string
		if err := rows.Scan(&r.MessageID, &r.ProjectID, &r.Rating, &r.Reasons, &r.Text, &updated); err != nil {
			return err
		}
		if err := each(r, updated); err != nil {
			return err
		}
	}
	return rows.Err()
}
