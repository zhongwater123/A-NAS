package files_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

func TestReplacementKeepsTwinAddedDuringUpload(t *testing.T) {
	for _, original := range []string{"report.txt", "REPORT.TXT"} {
		t.Run(original, func(t *testing.T) {
			f := newUploadFixture(t)
			f.send(t, files.UploadRequest{Name: original}, "first")
			upload := f.begin(t, files.UploadRequest{Name: "report.txt", Conflict: files.ConflictReplace, Size: 3})
			if _, err := f.service.WriteUpload(f.ctx, upload, 0, strings.NewReader("new")); err != nil {
				t.Fatal(err)
			}
			other := "report.txt"
			if original == other {
				other = "REPORT.TXT"
			}
			if err := os.WriteFile(filepath.Join(f.root, other), []byte("second"), 0o600); err != nil {
				t.Fatal(err)
			}
			f.names(t, "")
			saved, err := f.service.CommitUpload(f.ctx, f.alice, upload)
			if err != nil || saved.Replaced || saved.Entry.Name != "report (1).txt" {
				t.Fatalf("commit = %+v, %v", saved, err)
			}
			for name, want := range map[string]string{original: "first", other: "second", saved.Entry.Name: "new"} {
				if data, err := os.ReadFile(filepath.Join(f.root, name)); err != nil || string(data) != want {
					t.Fatalf("%s = %q, %v", name, data, err)
				}
			}
		})
	}
}

// Older folders can contain names an SMB client cannot tell apart. Choosing
// replace must not displace one of them just because it was cataloged first.
func TestReplacementKeepsAmbiguousNames(t *testing.T) {
	const name = "report.txt"
	for _, operation := range []string{"upload", "restore"} {
		for _, tc := range []struct {
			title, first, second string
			directory, unlisted  bool
		}{
			{"exact file and twin", "REPORT.TXT", name, false, false},
			{"two twins without an exact match", "REPORT.TXT", "Report.txt", false, false},
			{"exact folder and twin file", "REPORT.TXT", name, true, false},
			{"exact file and twin folder", name, "REPORT.TXT", true, false},
			{"exact file not yet listed", "REPORT.TXT", name, false, true},
		} {
			t.Run(operation+"/"+tc.title, func(t *testing.T) {
				f := newUploadFixture(t)
				var trashID string
				if operation == "restore" {
					original := f.send(t, files.UploadRequest{Name: name}, "incoming")
					item, err := f.service.Delete(f.ctx, f.alice, f.space.ID, original.Entry.ID)
					if err != nil {
						t.Fatal(err)
					}
					trashID = item.ID
				}
				f.send(t, files.UploadRequest{Name: tc.first}, "first")
				second := tc.second
				if tc.directory {
					if err := os.Mkdir(filepath.Join(f.root, second), 0o755); err != nil {
						t.Fatal(err)
					}
					second = filepath.Join(second, "inside.txt")
				}
				if err := os.WriteFile(filepath.Join(f.root, second), []byte("second"), 0o600); err != nil {
					t.Fatal(err)
				}
				if !tc.unlisted {
					if names := f.names(t, ""); len(names) != 2 {
						t.Fatalf("expected both existing names, got %v", names)
					}
				}
				var saved, want string
				var replaced bool
				if operation == "restore" {
					got, err := f.service.Restore(f.ctx, f.alice, trashID, "", "", files.ConflictReplace)
					if err != nil {
						t.Fatal(err)
					}
					saved, replaced, want = got.Name, got.Replaced, "report (恢复).txt"
				} else {
					got := f.send(t, files.UploadRequest{Name: name, Conflict: files.ConflictReplace}, "incoming")
					saved, replaced, want = got.Entry.Name, got.Replaced, "report (1).txt"
				}
				if replaced || saved != want {
					t.Errorf("saved %q, replaced = %v, want %q and both existing items kept", saved, replaced, want)
				}
				for path, content := range map[string]string{tc.first: "first", second: "second", want: "incoming"} {
					if data, err := os.ReadFile(filepath.Join(f.root, path)); err != nil || string(data) != content {
						t.Errorf("reading %q got %q, %v, want %q", path, data, err, content)
					}
				}
				if trash, err := f.service.ListTrash(f.ctx, f.alice); err != nil || len(trash) != 0 {
					t.Errorf("trash = %+v, %v, want empty", trash, err)
				}
			})
		}
	}
}
