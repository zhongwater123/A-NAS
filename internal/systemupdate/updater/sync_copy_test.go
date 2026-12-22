package updater

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The copy counters use the preflight decision, so they can say nothing
// was copied even if the write path unnecessarily replaced a file.
func TestSyncOnlyReplacesFilesThatChanged(t *testing.T) {
	for _, tc := range []struct {
		name, payload, index string
		sync                 func(string, string, func(int64) error) (SyncResult, error)
	}{
		{"packages", "pool/example.deb", "dists/dev/InRelease", Sync},
		{"images", "product/example.raw", "product/SHA256SUMS", SyncImage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			staging, local := filepath.Join(root, "staging"), filepath.Join(root, "local")
			source := filepath.Join(staging, tc.payload)
			target := filepath.Join(local, tc.payload)
			indexTarget := filepath.Join(local, tc.index)
			first := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
			push := func(contents string, modified time.Time) {
				t.Helper()
				writeFile(t, source, contents)
				if err := os.Chtimes(source, modified, modified); err != nil {
					t.Fatal(err)
				}
			}
			stat := func(name string) os.FileInfo {
				t.Helper()
				info, err := os.Stat(name)
				if err != nil {
					t.Fatal(err)
				}
				return info
			}
			// Hold these files open, so a replacement cannot reuse their inodes.
			openOriginal := func(name string) os.FileInfo {
				t.Helper()
				file, err := os.Open(name)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = file.Close() })
				info, err := file.Stat()
				if err != nil {
					t.Fatal(err)
				}
				return info
			}

			const before, after = "first", "other" // Same number of bytes.
			push(before, first)
			writeFile(t, filepath.Join(staging, tc.index), "fixture index")
			if result, err := tc.sync(staging, local, nil); err != nil || result.Files != 2 {
				t.Fatalf("initial sync = %+v, %v; want two copied files", result, err)
			}
			originalPayload := openOriginal(target)
			originalIndex := openOriginal(indexTarget)
			result, err := tc.sync(staging, local, func(need int64) error {
				t.Fatalf("unchanged push asked for %d bytes", need)
				return nil
			})
			if err != nil || result != (SyncResult{}) {
				t.Fatalf("unchanged sync = %+v, %v", result, err)
			}
			if !os.SameFile(originalPayload, stat(target)) || !os.SameFile(originalIndex, stat(indexTarget)) {
				t.Fatal("unchanged push replaced a local file despite the zero copy count")
			}

			push(after, first.Add(time.Second))
			var budgets []int64
			result, err = tc.sync(staging, local, func(need int64) error {
				budgets = append(budgets, need)
				return nil
			})
			want := SyncResult{Files: 1, Bytes: int64(len(after))}
			if err != nil || result != want || len(budgets) != 1 || budgets[0] != want.Bytes {
				t.Fatalf("changed sync = %+v, %v, disk budgets %v; want %+v and one matching charge", result, err, budgets, want)
			}
			contents, err := os.ReadFile(target)
			if err != nil || string(contents) != after {
				t.Fatalf("copied payload = %q, %v; want %q", contents, err, after)
			}
			if !stat(target).ModTime().Equal(stat(source).ModTime()) || !os.SameFile(originalIndex, stat(indexTarget)) {
				t.Fatal("changed payload lost its timestamp or caused an unrelated index rewrite")
			}
		})
	}
}
