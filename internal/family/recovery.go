package family

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
)

// IssueRecoveryCode rotates the family's single-use credential. Only its digest is stored.
func (s *Store) IssueRecoveryCode(ctx context.Context, actor Actor) (string, error) {
	code := rand.Text()
	digest := sha256.Sum256([]byte(code))
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		if _, _, err := s.requireGuardian(ctx, tx, actor); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE family SET recovery_hash = ? WHERE id = 1", digest[:]); err != nil {
			return err
		}
		return s.audit(ctx, tx, actor, "family.recovery_code_issued", actor.AccountID, "")
	})
	if err != nil {
		return "", err
	}
	return code, nil
}

// Recover exchanges a code for guardianship only after the last membership row is gone.
func (s *Store) Recover(ctx context.Context, actor Actor, code, role string) error {
	role, ok := cleanRole(role)
	if !ok {
		return ErrInvalid
	}
	accounts, err := s.accounts(ctx)
	if err != nil {
		return err
	}
	account, ok := accounts[actor.AccountID]
	if !ok {
		return ErrForbidden
	}
	digest := sha256.Sum256([]byte(code))
	return s.inTx(ctx, func(tx *sql.Tx) error {
		// NULL is reserved for households that never issued a code; the offline migration checks it.
		result, err := tx.ExecContext(ctx, "UPDATE family SET recovery_hash = X'' WHERE id = 1 AND recovery_hash = ? AND NOT EXISTS (SELECT 1 FROM members)", digest[:])
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return ErrForbidden
		}
		if err := s.addMember(ctx, tx, actor.AccountID, account.Username, role, true, formatTime(s.now()), ""); err != nil {
			return err
		}
		return s.audit(ctx, tx, actor, "family.recovered", actor.AccountID, "")
	})
}

// RevokeRecoveryCode invalidates the outstanding code without issuing a replacement.
func (s *Store) RevokeRecoveryCode(ctx context.Context, actor Actor) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		if _, _, err := s.requireGuardian(ctx, tx, actor); err != nil {
			return err
		}
		result, err := tx.ExecContext(ctx, "UPDATE family SET recovery_hash = X'' WHERE id = 1 AND length(recovery_hash) > 0")
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil || n == 0 {
			return err
		}
		return s.audit(ctx, tx, actor, "family.recovery_code_revoked", actor.AccountID, "")
	})
}
