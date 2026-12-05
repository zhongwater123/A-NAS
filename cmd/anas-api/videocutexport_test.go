package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

// videocut-export writes the table it is given from the store
// ANAS_VIDEOCUT_ROOT names, and its usage, listing the tables, when it is
// given none or one it does not have.
func TestVideoCutExportWritesTheTableItIsGiven(t *testing.T) {
	root := t.TempDir()
	database, err := db.Open(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	if err := database.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANAS_VIDEOCUT_ROOT", root)
	var stdout, stderr bytes.Buffer
	if err := runVideoCutExport([]string{"events"}, &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(stdout.String(), "\xef\xbb\xbfproject_id,") || stderr.Len() != 0 {
		t.Fatalf("stdout %q, stderr %q", stdout.String(), stderr.String())
	}
	for _, args := range [][]string{nil, {"events", "more"}, {"nothing"}} {
		stdout.Reset()
		stderr.Reset()
		if err := runVideoCutExport(args, &stdout, &stderr); err == nil {
			t.Errorf("%q was taken", args)
		}
		if stdout.Len() != 0 || !strings.Contains(stderr.String(), "usage: anas-api videocut-export <table>") || !strings.Contains(stderr.String(), "  events ") {
			t.Errorf("%q: stdout %q, stderr %q", args, stdout.String(), stderr.String())
		}
	}
}
