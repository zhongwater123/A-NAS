package workspace_test

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/workspace"
)

// The restore runbook's script reads the daily backups this package writes
// (scripts/restore-workspace.sh, docs/runbooks/restore-workspace-database.md):
// their name, compression and tables are a contract between the two, so the
// script prepares a backup BackupIfDue wrote, and the copy opens the way the
// service opens its database.
func TestRestoreScriptPreparesTheDailyBackup(t *testing.T) {
	for _, tool := range []string{"bash", "python3"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("the restore script needs %s: %v", tool, err)
		}
	}
	ctx := context.Background()
	now := time.Date(2026, 11, 25, 9, 0, 0, 0, time.UTC)
	options := workspace.Options{
		Now:    func() time.Time { return now },
		Admits: func(string, int64) (bool, error) { return true, nil },
	}
	directory := t.TempDir()
	store, err := workspace.Open(directory, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	alice := workspace.Actor{AccountID: "user:alice", Name: "Alice"}
	page, err := store.CreatePage(ctx, alice, "prd.html", []byte("<p>backed up</p>"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.BackupIfDue(ctx); err != nil {
		t.Fatal(err)
	}

	// A df that reports a large, empty volume, so the reserve admits the copy
	// whatever disk the test runs on.
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "df"), []byte("#!/bin/sh\necho size avail\necho 4398046511104 2199023255552\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	script, err := filepath.Abs(filepath.Join("..", "..", "scripts", "restore-workspace.sh"))
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command("bash", script, "prepare", now.Format(time.DateOnly))
	command.Env = append(os.Environ(), "ANAS_WORKSPACE_ROOT="+directory, "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	var stderr bytes.Buffer
	command.Stderr = &stderr
	out, err := command.Output()
	if err != nil {
		t.Fatalf("restore-workspace.sh prepare: %v\n%s", err, stderr.String())
	}

	stage := strings.TrimSpace(string(out))
	if filepath.Dir(stage) != directory {
		t.Fatalf("prepare made %s, not a folder in %s", stage, directory)
	}
	copied, err := workspace.Open(stage, options)
	if err != nil {
		t.Fatalf("the prepared copy does not open as the workspace's database: %v", err)
	}
	t.Cleanup(func() { _ = copied.Close() })
	pages, err := copied.ListPages(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(pages) != 1 || pages[0].ID != page.ID || pages[0].Title != page.Title {
		t.Fatalf("the prepared copy lists %+v, not the page %s %q", pages, page.ID, page.Title)
	}
}
