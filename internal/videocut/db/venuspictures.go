package db

import (
	"context"
	"time"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

// The reads and writes of venus_picture_answers: what the model answered of
// a Venus project's pictures (docs/specs/venus-pick-by-pictures.md, 存结果).

// VenusProjectOfJob is the Venus project owner's job jobID is for;
// ErrNotFound for another member's job and for one of no Venus project.
func (c *conn) VenusProjectOfJob(ctx context.Context, owner, jobID string) (string, error) {
	var projectID string
	err := queryRow(ctx, c.q, "SELECT venus_project_id FROM jobs WHERE id = ? AND owner_user_id = ? AND venus_project_id IS NOT NULL",
		jobID, owner).Scan(&projectID)
	return projectID, err
}

// VenusPictureAnswer is the answer kept under key for owner's project
// projectID; ErrNotFound when there is none.
func (d *DB) VenusPictureAnswer(ctx context.Context, owner, projectID, key string) (string, error) {
	var answer string
	err := queryRow(ctx, d.db, `SELECT a.answer FROM venus_picture_answers a JOIN venus_projects p ON p.id = a.project_id
		WHERE p.owner_user_id = ? AND a.project_id = ? AND a.key = ?`, owner, projectID, key).Scan(&answer)
	return answer, err
}

// VenusPictureAnswers are model's answers to step kept for owner's project
// projectID, the latest first.
func (d *DB) VenusPictureAnswers(ctx context.Context, owner, projectID, step, model string) ([]string, error) {
	return column[string](ctx, d.db, `SELECT a.answer FROM venus_picture_answers a JOIN venus_projects p ON p.id = a.project_id
		WHERE p.owner_user_id = ? AND a.project_id = ? AND a.step = ? AND a.model = ? ORDER BY a.created_at DESC, a.key`,
		owner, projectID, step, model)
}

// VenusPictureModels are the models that scored pictures of owner's project
// projectID, the latest first.
func (d *DB) VenusPictureModels(ctx context.Context, owner, projectID string) ([]string, error) {
	return column[string](ctx, d.db, `SELECT a.model FROM venus_picture_answers a JOIN venus_projects p ON p.id = a.project_id
		WHERE p.owner_user_id = ? AND a.project_id = ? AND a.step = 'score' GROUP BY a.model ORDER BY MAX(a.created_at) DESC, a.model`,
		owner, projectID)
}

// KeepVenusPictureAnswer keeps model's answer to step under key for owner's
// project projectID; false when one is kept there already, which stays, or
// when owner has no such project.
func (tx *Tx) KeepVenusPictureAnswer(ctx context.Context, owner, projectID, key, step, model, answer string, at time.Time) (bool, error) {
	kept, err := tx.tx.ExecContext(ctx, `INSERT INTO venus_picture_answers(project_id, key, step, model, answer, created_at)
		SELECT id, ?, ?, ?, ?, ? FROM venus_projects WHERE id = ? AND owner_user_id = ?
		ON CONFLICT(project_id, key) DO NOTHING`, key, step, model, answer, sqlitedb.FormatTime(at), projectID, owner)
	if err != nil {
		return false, err
	}
	n, err := kept.RowsAffected()
	return n > 0, err
}

// AdoptVenusPictureAnswer makes the answer kept under key for owner's project
// projectID job jobID's.
func (tx *Tx) AdoptVenusPictureAnswer(ctx context.Context, owner, projectID, key, jobID string) error {
	_, err := tx.tx.ExecContext(ctx, `UPDATE venus_picture_answers SET answer = json_set(answer, '$.job', ?)
		WHERE project_id = (SELECT id FROM venus_projects WHERE id = ? AND owner_user_id = ?) AND key = ?`, jobID, projectID, owner, key)
	return err
}

// NameStartedRound gives round id, started before its conversation opened,
// the conversation runRef; false when it has one already or is not started.
func (tx *Tx) NameStartedRound(ctx context.Context, id, runRef string) (bool, error) {
	named, err := tx.tx.ExecContext(ctx, "UPDATE rounds SET run_ref = ? WHERE id = ? AND state = 'started' AND run_ref = ''", runRef, id)
	if err != nil {
		return false, err
	}
	n, err := named.RowsAffected()
	return n > 0, err
}
