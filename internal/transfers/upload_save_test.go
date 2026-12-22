package transfers

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
)

func TestAnUploadKeepsItsModificationTime(t *testing.T) {
	f := newFixture(t)
	taken := time.Date(2019, 5, 1, 8, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		name         string
		milliseconds int64
		want         time.Time
	}{{"dated.jpg", taken.UnixMilli(), taken}, {"unknown.jpg", 0, time.Time{}}, {"absurd.jpg", 1 << 62, time.Time{}}} {
		item, err := f.service.BeginUpload(f.ctx, f.alice, UploadRequest{
			UploadRequest: files.UploadRequest{SpaceID: f.shared.ID, Name: test.name, Size: 1, Conflict: files.ConflictAsk},
			LastModified:  test.milliseconds,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.WriteUpload(f.ctx, f.alice, item.ID, 0, strings.NewReader("x")); err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.FinishUpload(f.ctx, f.alice, item.ID); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(filepath.Join(f.root, test.name))
		if err != nil {
			t.Fatal(err)
		}
		if test.want.IsZero() {
			if age := time.Since(info.ModTime()); age < -time.Minute || age > time.Minute {
				t.Errorf("%s was modified %s ago, want when it arrived", test.name, age)
			}
		} else if !info.ModTime().Equal(test.want) {
			t.Errorf("%s was modified at %s, want %s", test.name, info.ModTime().UTC(), test.want)
		}
	}
}
