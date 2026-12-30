package photos

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// removalsDir holds a note for each deletion whose files may not all be gone.
//
// A deletion takes its photos out of the Catalog and then removes their
// files. When a file cannot be removed, or the service stops in between, no
// row says any more that the file should go, and Reconcile must leave it: an
// original without a row may also be one that a restored, older Catalog does
// not know. So a deletion first writes down which objects it takes out.
// finishRemovals, at each start and every hour, removes what is left of them
// and then the note.
//
// The notes are files beside the originals, not rows, because the Catalog can
// be restored without them. A row in a restored copy could name an original
// that was imported again since.
const removalsDir = "removals"

// noteRemoval writes down, to the disk, the objects a transaction is about to
// take out of the Catalog.
func (s *Service) noteRemoval(ids []string) error {
	note := filepath.Join(removalsDir, s.randomHex())
	file, err := s.root.OpenFile(note, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = file.WriteString(strings.Join(ids, "\n"))
	if err := errors.Join(err, file.Sync(), file.Close(), s.syncDir(removalsDir)); err != nil {
		_ = s.root.Remove(note)
		return err
	}
	return nil
}

// removeObjectFiles removes the files of objects forgetUnusedObjects took out
// of the Catalog. The caller holds commitMu, so no import can decide to reuse
// an object whose file is about to be unlinked. The note stays even when they
// all go: a power cut can bring them back, and the next note would have taken
// this one's removal to the disk ahead of theirs.
func (s *Service) removeObjectFiles(ids []string) error {
	s.detected.forget(ids)
	var removeErr error
	for _, id := range ids {
		removeErr = errors.Join(removeErr, s.removeObject(id), s.removeDerived(id))
	}
	return removeErr
}

// finishRemovals removes what earlier deletions left behind and then their
// notes; what still cannot go is written down anew. The Catalog decides: an
// object it has was imported again, or its deletion was never committed. It
// keeps its files and leaves the notes. The caller holds commitMu.
func (s *Service) finishRemovals(ctx context.Context) error {
	notes, err := fs.ReadDir(s.root.FS(), removalsDir)
	if err != nil || len(notes) == 0 {
		return err
	}
	var left []string
	var removeErr error
	for _, note := range notes {
		content, err := fs.ReadFile(s.root.FS(), removalsDir+"/"+note.Name())
		if err != nil {
			return err
		}
		for id := range strings.FieldsSeq(string(content)) {
			// A note cut short by a crash is of a deletion that did not commit.
			if !validObjectID(id) {
				continue
			}
			var known bool
			if err := s.db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM objects WHERE id = ?)", id).Scan(&known); err != nil {
				return err
			}
			if known {
				continue
			}
			if err := s.removeObjectFiles([]string{id}); err != nil {
				left = append(left, id)
				removeErr = errors.Join(removeErr, err)
			}
		}
	}
	// The notes must not be gone from the disk before the files are.
	if err := s.syncStore(); err != nil {
		return errors.Join(removeErr, err)
	}
	if len(left) > 0 {
		if err := s.noteRemoval(left); err != nil {
			return errors.Join(removeErr, err)
		}
	}
	for _, note := range notes {
		removeErr = errors.Join(removeErr, s.root.Remove(filepath.Join(removalsDir, note.Name())))
	}
	return removeErr
}

// syncStore returns once every change to the photo store is on the disk.
func (s *Service) syncStore() error {
	dir, err := s.root.Open(".")
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	return unix.Syncfs(int(dir.Fd()))
}
