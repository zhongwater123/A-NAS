package photos

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
)

// ReconcileReport describes what Reconcile repaired or could not repair.
type ReconcileReport struct {
	// StagingRemoved counts partial imports abandoned by a crash or restart.
	StagingRemoved int `json:"stagingRemoved"`
	// OrphanObjectsRemoved counts content objects that no photo asset
	// references, left by a crash between publishing and committing, or
	// between purging and unlinking.
	OrphanObjectsRemoved int `json:"orphanObjectsRemoved"`
	// MissingObjects counts referenced originals whose file is gone; their
	// assets cannot be opened until the original is restored from a backup.
	MissingObjects int `json:"missingObjects"`
	// DerivedRemoved counts derived files without a Catalog row.
	DerivedRemoved int `json:"derivedRemoved"`
	// DerivedRequeued counts derived results whose file was gone; they are
	// rebuilt by the media jobs.
	DerivedRequeued int `json:"derivedRequeued"`
	// UnexpectedEntries counts files Reconcile does not recognise and leaves
	// untouched.
	UnexpectedEntries int `json:"unexpectedEntries"`
}

// knownDerivations lists the derivations whose files under derived/ the
// media jobs rebuild when they go missing.
var knownDerivations = []string{thumbnailDerivation}

// sheetDerivations list the scans whose avatar sheets live under derived/; a
// sheet that went missing is scanned again.
var sheetDerivations = []string{facesDerivation, petsDerivation}

// Reconcile brings the content store back in line with the Catalog after a
// crash. It never removes an object that any photo asset references, and it
// skips staging files that imports are still writing.
func (s *Service) Reconcile(ctx context.Context) (ReconcileReport, error) {
	s.commitMu.Lock()
	defer s.commitMu.Unlock()
	var report ReconcileReport

	stagingEntries, err := fs.ReadDir(s.root.FS(), stagingDir)
	if err != nil {
		return report, err
	}
	for _, entry := range stagingEntries {
		name := filepath.Join(stagingDir, entry.Name())
		s.stagingMu.Lock()
		_, writing := s.staging[name]
		s.stagingMu.Unlock()
		if writing {
			continue
		}
		if err := s.root.RemoveAll(name); err != nil {
			return report, err
		}
		report.StagingRemoved++
	}

	// Rows without assets cannot normally exist, because purge deletes the
	// row together with its last reference; treat any as orphans as well.
	if _, err := s.db.ExecContext(ctx, "DELETE FROM objects WHERE NOT EXISTS (SELECT 1 FROM assets WHERE assets.object_id = objects.id OR assets.motion_object_id = objects.id)"); err != nil {
		return report, err
	}
	referenced := make(map[string]bool)
	rows, err := s.db.QueryContext(ctx, "SELECT id FROM objects")
	if err != nil {
		return report, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return report, err
		}
		if !isNAS(id) {
			referenced[id] = false
		}
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return report, err
	}

	err = fs.WalkDir(s.root.FS(), objectsDir, func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		id := entry.Name()
		if !entry.Type().IsRegular() || !validObjectID(id) || name != filepath.ToSlash(objectPath(id)) {
			report.UnexpectedEntries++
			return nil
		}
		if _, ok := referenced[id]; ok {
			referenced[id] = true
			return nil
		}
		if err := s.removeObject(id); err != nil {
			return err
		}
		report.OrphanObjectsRemoved++
		return nil
	})
	if err != nil {
		return report, err
	}
	for _, present := range referenced {
		if !present {
			report.MissingObjects++
		}
	}
	if err := s.reconcileDerived(ctx, &report); err != nil {
		return report, err
	}
	return report, nil
}

func (s *Service) reconcileDerived(ctx context.Context, report *ReconcileReport) error {
	recorded := make(map[string]bool)
	rows, err := s.db.QueryContext(ctx, "SELECT object_id, derivation FROM derived_files")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var objectID, derivation string
		if err := rows.Scan(&objectID, &derivation); err != nil {
			return err
		}
		recorded[derivedPath(derivation, objectID)] = false
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return err
	}

	err = fs.WalkDir(s.root.FS(), derivedDir, func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		path := filepath.FromSlash(name)
		if _, ok := recorded[path]; ok {
			recorded[path] = true
			return nil
		}
		if !entry.Type().IsRegular() || !s.isDerivedPath(path) {
			report.UnexpectedEntries++
			return nil
		}
		if err := s.root.Remove(path); err != nil {
			return err
		}
		report.DerivedRemoved++
		return nil
	})
	if err != nil {
		return err
	}

	rescanned := 0
	for _, derivation := range slices.Concat(knownDerivations, sheetDerivations) {
		sheet := slices.Contains(sheetDerivations, derivation)
		missing, err := s.missingDerived(ctx, derivation, recorded)
		if err != nil {
			return err
		}
		for _, objectID := range missing {
			err := s.withTx(ctx, func(tx *sql.Tx) error {
				if _, err := tx.ExecContext(ctx, "DELETE FROM derived_files WHERE object_id = ? AND derivation = ?", objectID, derivation); err != nil {
					return err
				}
				if sheet {
					now := formatTime(s.now())
					_, err := tx.ExecContext(ctx, `
INSERT INTO jobs(object_id, derivation, state, not_before, created_at) VALUES(?, ?, 'pending', ?, ?)
ON CONFLICT(object_id, derivation) DO NOTHING`, objectID, derivation, now, now)
					return err
				}
				return s.enqueueDerivations(ctx, tx, objectID)
			})
			if err != nil {
				return err
			}
			report.DerivedRequeued++
			if sheet {
				rescanned++
			}
		}
	}
	if report.DerivedRequeued > rescanned {
		s.wakeMedia()
	}
	if rescanned > 0 {
		s.ai.wakeUp()
	}
	return nil
}

// missingDerived lists the objects whose file of derivation the catalog
// records and the walk did not find, as found marks them.
func (s *Service) missingDerived(ctx context.Context, derivation string, found map[string]bool) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT object_id FROM derived_files WHERE derivation = ?", derivation)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var missing []string
	for rows.Next() {
		var objectID string
		if err := rows.Scan(&objectID); err != nil {
			return nil, err
		}
		if !found[derivedPath(derivation, objectID)] {
			missing = append(missing, objectID)
		}
	}
	return missing, rows.Err()
}

// isDerivedPath reports whether path is where a known derivation of a valid
// object would be stored.
func (s *Service) isDerivedPath(path string) bool {
	objectID := strings.TrimSuffix(filepath.Base(path), ".jpg")
	if !validObjectID(objectID) {
		return false
	}
	for _, derivation := range slices.Concat(knownDerivations, sheetDerivations) {
		if path == derivedPath(derivation, objectID) {
			return true
		}
	}
	return false
}

func validObjectID(id string) bool {
	if len(id) != 64 {
		return false
	}
	decoded, err := hex.DecodeString(id)
	return err == nil && hex.EncodeToString(decoded) == id
}
