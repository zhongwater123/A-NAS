package files_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

func TestCopyRejectsReplacementAfterPublication(t *testing.T) {
	for _, test := range []struct {
		name    string
		move    bool
		replace string
	}{
		{"copy file", false, "file"},
		{"move file", true, "file"},
		{"move folder", true, "folder"},
		{"move folder during its scan", true, "scanning"},
		{"move nested file", true, "nested"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newRaceFixture(t)
			const shared = "space:shared"
			var source, other files.Entry
			var err error
			if test.replace == "file" {
				source, err = f.service.Upload(f.ctx, f.owner, shared, "", "report", strings.NewReader("original"))
			} else {
				source, err = f.service.CreateDirectory(f.ctx, f.owner, shared, "", "report")
			}
			if err != nil {
				t.Fatal(err)
			}
			if test.replace == "folder" || test.replace == "scanning" {
				other = f.mkdir("", "other")
			} else {
				other = f.upload("", "other", "incoming")
			}
			target := filepath.Join(f.root, "report")
			if test.replace == "nested" {
				dir, err := f.service.CreateDirectory(f.ctx, f.owner, shared, source.ID, "docs")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.service.Upload(f.ctx, f.owner, shared, dir.ID, "draft", strings.NewReader("original")); err != nil {
					t.Fatal(err)
				}
				target = filepath.Join(target, "docs", "draft")
			}
			// SMB replaces the published copy (or just a descendant) before
			// the service starts cataloging it. The replacement already has an ID.
			replace := func(to string) {
				if to != filepath.Join(f.root, "report") {
					return
				}
				if err := os.Rename(target, filepath.Join(f.root, "saved")); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(filepath.Join(f.root, other.Name), target); err != nil {
					t.Fatal(err)
				}
			}
			if test.replace == "scanning" {
				f.fs.hooks(replace, nil)
			} else {
				f.fs.hooks(nil, func(_, to string) { replace(to) })
			}
			operation := f.service.Copy
			if test.move {
				operation = f.service.Move
			}
			if got, err := operation(f.ctx, f.owner, source.ID, f.space.ID, "", ""); !errors.Is(err, files.ErrDestinationChanged) {
				t.Errorf("published replacement = %+v, %v, want ErrDestinationChanged", got, err)
			}
			entries, err := f.service.List(f.ctx, f.owner, shared, "")
			if err != nil || len(entries) != 1 || entries[0].ID != source.ID {
				t.Errorf("source after replacement = %+v, %v, want %s", entries, err, source.ID)
			}
			var id string
			if err := f.db.QueryRow("SELECT id FROM entries WHERE space_id = ? AND inode = ?", f.space.ID, inodeOf(t, target)).Scan(&id); err != nil || id != other.ID {
				t.Errorf("replacement ID = %q, %v, want %s", id, err, other.ID)
			}
		})
	}
}

// varyPublishedScan changes the report for two sibling folders after
// publication. Both must be accounted for regardless of enumeration order.
type varyPublishedScan struct {
	files.FileSystem
	result string
}

func (s varyPublishedScan) Scan(ctx context.Context, dir string, skip files.ScanSkip) ([]files.ScanEntry, error) {
	rows, err := s.FileSystem.Scan(ctx, dir, skip)
	if err == nil && filepath.Base(dir) == "published" && len(rows) == 2 {
		switch s.result {
		case "reordered":
			rows[0], rows[1] = rows[1], rows[0]
		case "missing":
			rows = rows[:1]
		case "unreadable":
			rows[1].Unlisted = true
		}
	}
	return rows, err
}

func TestCopyChecksTheWholePublishedTree(t *testing.T) {
	for _, result := range []string{"reordered", "missing", "unreadable"} {
		t.Run(result, func(t *testing.T) {
			f := newRaceFixtureOn(t, func(fs files.FileSystem) files.FileSystem {
				return varyPublishedScan{fs, result}
			})
			source := f.mkdir("", "source")
			f.mkdir(source.ID, "a")
			f.mkdir(source.ID, "b")
			copied, err := f.service.Copy(f.ctx, f.owner, source.ID, "", "", "published")
			if result == "reordered" {
				if err != nil || len(f.ids(copied.ID)) != 2 {
					t.Fatalf("reordered tree = %+v, %v", copied, err)
				}
			} else if !errors.Is(err, files.ErrDestinationChanged) {
				t.Fatalf("incomplete tree = %+v, %v, want ErrDestinationChanged", copied, err)
			}
		})
	}
}
