package photos_test

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func BenchmarkMatchAssets(b *testing.B) {
	service, err := photos.Open(b.TempDir(), photos.Options{DisableCapacityReserve: true})
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = service.Close() })
	ctx := b.Context()
	p := photos.Principal{UserID: "measure", Username: "measure"}
	libs, err := service.Libraries(ctx, p)
	if err != nil {
		b.Fatal(err)
	}
	var id string
	for _, x := range libs {
		if x.Kind == photos.LibraryKindPrivate {
			id = x.ID
		}
	}
	if id == "" {
		b.Fatal("fixture has no private library")
	}
	hits := make([]photos.FileKey, 200)
	misses := make([]photos.FileKey, 200)
	for i := range hits {
		img := image.NewRGBA(image.Rect(0, 0, 16+i%11, 16+i%9))
		img.SetRGBA(0, 0, color.RGBA{R: byte(i), G: byte(i / 4), A: 255})
		var source bytes.Buffer
		if err := png.Encode(&source, img); err != nil {
			b.Fatal(err)
		}
		name := fmt.Sprintf("image-%03d.png", i)
		if _, err := service.Import(ctx, p, photos.ImportRequest{LibraryID: id, Name: name, ModifiedMS: modified, Content: bytes.NewReader(source.Bytes())}); err != nil {
			b.Fatal(err)
		}
		hits[i] = photos.FileKey{Name: name, Size: int64(source.Len()), ModifiedMS: modified}
		misses[i] = photos.FileKey{Name: fmt.Sprintf("missing-%03d.png", i), Size: int64(source.Len()), ModifiedMS: modified}
	}
	for _, n := range []int{1, 2, 4, 5, 10, 20, 100, 200} {
		for _, tc := range []struct {
			label string
			rows  []photos.FileKey
			hit   bool
		}{{"hit", hits, true}, {"miss", misses, false}} {
			b.Run(fmt.Sprintf("%s-%d", tc.label, n), func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					rows, err := service.MatchAssets(ctx, p, id, tc.rows[:n])
					if err != nil || len(rows) != n || (rows[n-1] != "") != tc.hit {
						b.Fatalf("unexpected match set len=%d, err=%v", len(rows), err)
					}
				}
			})
		}
	}
}
