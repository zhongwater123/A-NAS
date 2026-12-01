package atomicfile

import (
	"path/filepath"
	"testing"
)

// Callers find the files a crash left behind with IsTemporary, so it must
// tell the file a write fills, which lies beside the target. A renameio
// upgrade that names it differently fails here, not in their cleanup.
func TestIsTemporaryTellsTheFileAWriteFills(t *testing.T) {
	path := filepath.Join(t.TempDir(), "0123abcd.preview")
	pending, err := newPending(path, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pending.Cleanup() }()
	if !IsTemporary(filepath.Base(pending.Name())) || filepath.Dir(pending.Name()) != filepath.Dir(path) {
		t.Fatalf("temporary file %s", pending.Name())
	}
}
