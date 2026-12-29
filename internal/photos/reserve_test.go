package photos_test

import (
	"bytes"
	"errors"
	"io"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// A Live Photo is imported whole or not at all, and one that failed can be
// imported again. Its files stay when another photo already uses them.
func TestAFailedImportLeavesNothingBehind(t *testing.T) {
	ctx := t.Context()
	still, clip := append(encodePNG(1), make([]byte, 3<<20)...), movieBytes()
	for _, tc := range []struct {
		name string
		fail func(*testing.T, *photos.Service, *photos.ImportRequest)
		want error
	}{
		// The first megabyte still fits, the second does not.
		{"the volume fills up", func(_ *testing.T, s *photos.Service, _ *photos.ImportRequest) {
			chunks := 0
			photos.SetAdmits(s, func() bool { chunks++; return chunks < 2 })
		}, photos.ErrInsufficientSpace},
		{"its directory is deleted meanwhile", func(t *testing.T, s *photos.Service, request *photos.ImportRequest) {
			directory, err := s.CreateDirectory(ctx, alice, request.LibraryID, "", "Inbox")
			if err != nil {
				t.Fatal(err)
			}
			request.DirectoryID = directory.ID
			request.Content = io.MultiReader(request.Content, readFunc(func([]byte) (int, error) {
				if err := s.DeleteDirectory(ctx, alice, directory.ID); err != nil {
					return 0, err
				}
				return 0, io.EOF
			}))
		}, photos.ErrNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _, root := videoService(t, motionProbe())
			private, _ := libraries(t, s, alice)
			failing := func(name string) error {
				t.Helper()
				request := photos.ImportRequest{LibraryID: private.ID, Name: name + ".png", Content: bytes.NewReader(still),
					MotionName: name + ".mov", MotionContent: bytes.NewReader(clip)}
				tc.fail(t, s, &request)
				_, err := s.Import(ctx, alice, request)
				photos.SetAdmits(s, func() bool { return true })
				return err
			}
			if err := failing("first"); !errors.Is(err, tc.want) {
				t.Fatalf("Import() error = %v, want %v", err, tc.want)
			}
			nothingStored(t, root)

			asset, err := s.Import(ctx, alice, photos.ImportRequest{LibraryID: private.ID, Name: "again.png", Content: bytes.NewReader(still),
				MotionName: "again.mov", MotionContent: bytes.NewReader(clip)})
			if err != nil {
				t.Fatalf("Import() once nothing fails: %v", err)
			}
			if err := failing("same bytes"); !errors.Is(err, tc.want) {
				t.Fatalf("Import() error = %v, want %v", err, tc.want)
			}
			if page, err := s.Timeline(ctx, alice, private.ID, "", 10); err != nil || len(page.Assets) != 1 || page.Assets[0].ID != asset.ID {
				t.Fatalf("timeline = %+v, %v; want the one photo that was imported", page.Assets, err)
			}
			requireContent(t, still)(s.Open(ctx, alice, asset.ID))
			requireContent(t, clip)(s.OpenMotion(ctx, alice, asset.ID))
		})
	}
}

type readFunc func([]byte) (int, error)

func (f readFunc) Read(p []byte) (int, error) { return f(p) }
