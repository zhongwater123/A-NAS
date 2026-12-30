package photos

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/imagetest"
)

func TestImageDecodeBudget(t *testing.T) {
	for _, tc := range []struct {
		name          string
		model         color.Model
		width, height int
		want          error
	}{
		{"8 bits", color.RGBAModel, 8192, 8192, nil},
		{"8 bits over", color.RGBAModel, 8192, 8193, ErrTooLarge},
		{"16 bits", color.RGBA64Model, 8192, 4096, nil},
		{"16 bits over", color.NRGBA64Model, 8192, 4097, ErrTooLarge},
		// Resizing takes four bytes a pixel, however few the file has.
		{"grey over", color.GrayModel, 8192, 8193, ErrTooLarge},
		{"16-bit grey over", color.Gray16Model, 8192, 8193, ErrTooLarge},
		{"palette over", color.Palette{color.Black}, 8192, 8193, ErrTooLarge},
		{"JPEG over", color.YCbCrModel, 8192, 8193, ErrTooLarge},
		{"CMYK JPEG over", color.CMYKModel, 8192, 8193, ErrTooLarge},
		{"longest side", color.RGBAModel, 65535, 1, nil},
		{"thin", color.RGBAModel, 1, 65536, ErrTooLarge},
		{"overflow", color.RGBAModel, math.MaxInt, math.MaxInt, ErrTooLarge},
		{"no width", color.RGBAModel, 0, 8, ErrUnsupportedType},
		{"negative height", color.RGBAModel, 8, -1, ErrUnsupportedType},
	} {
		if err := checkImageDecodeBudget(image.Config{ColorModel: tc.model, Width: tc.width, Height: tc.height}); !errors.Is(err, tc.want) {
			t.Errorf("%s: budget error = %v, want %v", tc.name, err, tc.want)
		}
	}
}

// Everything that decodes a picture in this process waits for one slot, which
// stays taken until the pixels are done with, also when the decoder panics,
// and checks the budget again: an older build may have stored the original.
func TestLocalImageDecodersShareOneSlot(t *testing.T) {
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewNRGBA64(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	data := encoded.Bytes()
	dir, objectID := t.TempDir(), strings.Repeat("a", 64)
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	service := Service{root: root}
	open := func(name string, content []byte) *os.File {
		path := filepath.Join(dir, name)
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o700), os.WriteFile(path, content, 0o600)); err != nil {
			t.Fatal(err)
		}
		file, err := root.Open(name)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = file.Close() })
		return file
	}
	photo := open("photo", data)
	open(derivedPath(facesDerivation, objectID), data)
	paths := map[string]func(context.Context) error{
		"thumbnail and view": func(ctx context.Context) error {
			_, _, _, err := service.renderPhoto(ctx, photo, 1, 1600, 85)
			return err
		},
		"search image": func(ctx context.Context) error { _, _, err := renderSearchImage(ctx, data); return err },
		"avatar sheet": func(ctx context.Context) error {
			_, err := avatarSheet(ctx, photo, []found{{}}, 1.6)
			return err
		},
		"avatar tile": func(ctx context.Context) error {
			_, err := service.avatarTile(ctx, facesDerivation, objectID, 0)
			return err
		},
	}
	synctest.Test(t, func(t *testing.T) {
		decoded := false
		if err := withDecodedImage(t.Context(), bytes.NewReader(data), func(image.Image) error {
			decoded = true
			for name, render := range paths {
				ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
				if err := render(ctx); !errors.Is(err, context.DeadlineExceeded) {
					t.Errorf("%s = %v while the slot is taken; want it to wait", name, err)
				}
				cancel()
			}
			return nil
		}); err != nil || !decoded {
			t.Fatalf("withDecodedImage() = %v", err)
		}
	})

	open(objectPath(objectID), imagetest.PanickingPicture())
	panics := imagetest.LoggedPanics(t)
	if thumbnail, _, _, class := service.renderJob(t.Context(), claimedJob{objectID: objectID}); thumbnail != nil || class != jobErrorUndecodable {
		t.Errorf("renderJob() of a picture whose decoder panics = %d bytes, %q", len(thumbnail), class)
	}
	imagetest.RequirePanicLogged(t, panics(), "photo thumbnail", objectID)
	// The header is enough: the 512 MiB of pixels need not exist.
	header := bytes.Clone(data[:33])
	binary.BigEndian.PutUint32(header[16:20], 8192)
	binary.BigEndian.PutUint32(header[20:24], 8192)
	binary.BigEndian.PutUint32(header[29:33], crc32.ChecksumIEEE(header[12:29]))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, _, _, err := service.renderPhoto(ctx, open("large", header), 1, 512, 82); !errors.Is(err, ErrTooLarge) {
		t.Errorf("renderPhoto() over the budget = %v, want ErrTooLarge", err)
	}
	if _, _, err := renderSearchImage(ctx, header); !errors.Is(err, ErrTooLarge) {
		t.Errorf("renderSearchImage() over the budget = %v, want ErrTooLarge", err)
	}
	if class := decodeFailure(ErrTooLarge); class != jobErrorUndecodable {
		t.Errorf("a job over the budget fails as %q; no later attempt can help it", class)
	}
}

// Here the panic comes from a service without a store, before the header is
// read; one of a header's decoder is handled the same way.
func TestAnUploadWhoseHeaderPanicsIsUnsupported(t *testing.T) {
	panics := imagetest.LoggedPanics(t)
	var s Service
	if _, err := s.readMetadata(stagedObject{name: "staged", mediaType: "image/png"}); !errors.Is(err, ErrUnsupportedType) {
		t.Fatalf("readMetadata() error = %v, want ErrUnsupportedType", err)
	}
	if logged := panics(); len(logged) != 1 || logged[0].Decoder != "photo import" {
		t.Fatalf("logged %+v, want the panic of the photo import", logged)
	}
}
