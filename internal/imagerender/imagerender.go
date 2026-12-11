// Package imagerender decodes a user's image under a memory budget and
// re-encodes it as an upright JPEG without the original's metadata. The photo
// service and the photo scoring module both render pictures they did not
// create, so both bound the decode the same way (OVERVIEW invariant 18).
// Every other service whose decoded pixels reach imaging decodes with Decode.
package imagerender

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"math"
	"slices"
	"time"

	"github.com/disintegration/imaging"
	"github.com/evanoberholster/imagemeta"
	"golang.org/x/sync/semaphore"

	"github.com/zhongwater123/A-NAS/internal/decodepanic"
)

var (
	// ErrUnsupported reports a picture without usable dimensions or colours.
	ErrUnsupported = errors.New("unsupported image")
	// ErrTooLarge reports a picture whose decoded pixels exceed the budget.
	ErrTooLarge = errors.New("image exceeds the decode budget")

	errOutsidePalette = fmt.Errorf("%w: a pixel lies outside the palette", ErrUnsupported)
)

const (
	// Leave room for resizing, the Catalog and search indexes below the
	// photo service's 1 GiB Go soft limit and 2 GiB systemd hard limit.
	maxDecodedImageBytes = 256 << 20
	// A thin PNG can have few pixels but enormous scanlines and Lanczos
	// weight tables. Match JPEG's maximum side length for local decoding.
	maxDecodeDimension = 65535
)

// All local decoders in a process share this slot, including independent
// services in development. Keep it until resizing and encoding end, not just
// until Decode returns, while the original pixels are still live.
var decodeSlot = semaphore.NewWeighted(1)

// CheckDecodeBudget rejects a picture before decoding when its pixels would
// not fit the budget.
func CheckDecodeBudget(config image.Config) error {
	if config.Width <= 0 || config.Height <= 0 || config.ColorModel == nil {
		return ErrUnsupported
	}
	if config.Width > maxDecodeDimension || config.Height > maxDecodeDimension {
		return ErrTooLarge
	}
	// PNG's 16-bit RGB/RGBA decode to RGBA64/NRGBA64. Reserve at least
	// four bytes per pixel even for grayscale, palette and JPEG YCbCr:
	// imaging's intermediate raster is NRGBA regardless of the source.
	bytesPerPixel := int64(4)
	switch config.ColorModel {
	case color.RGBA64Model, color.NRGBA64Model:
		bytesPerPixel = 8
	}
	if int64(config.Width) > maxDecodedImageBytes/bytesPerPixel/int64(config.Height) {
		return ErrTooLarge
	}
	return nil
}

// WithDecoded checks the budget, decodes r and hands the pixels to use while
// holding the process's decode slot. use must finish with the pixels before it
// returns. A decoder panic propagates to the caller, which logs it with
// decodepanic; the slot is released either way.
func WithDecoded(ctx context.Context, r io.ReadSeeker, use func(image.Image) error) error {
	if err := decodeSlot.Acquire(ctx, 1); err != nil {
		return err
	}
	defer decodeSlot.Release(1)
	start, err := r.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	config, _, err := image.DecodeConfig(r)
	if err != nil {
		return err
	}
	if err := CheckDecodeBudget(config); err != nil {
		return err
	}
	if _, err := r.Seek(start, io.SeekStart); err != nil {
		return err
	}
	src, err := Decode(r)
	if err != nil {
		return err
	}
	return use(src)
}

// Decode decodes r as imaging.Decode does with opts, and refuses a paletted
// picture with a pixel outside its palette. Every in-process decode whose
// pixels reach imaging goes through it (OVERVIEW invariant 18).
//
// imaging looks a paletted picture's pixels up in its palette without a bound
// check (CVE-2023-36308, which no imaging release fixes). It does so in
// goroutines of its own, where no decode guard can recover the panic, so the
// process ends. The decoders registered today refuse such a pixel or extend
// the palette to cover it; this check keeps the crash closed for any decoder.
// The AutoOrientation option has turned nothing yet when the check runs:
// imaging reads the orientation from JPEG files only, and they never decode to
// a paletted picture.
func Decode(r io.Reader, opts ...imaging.DecodeOption) (image.Image, error) {
	src, err := imaging.Decode(r, opts...)
	if err != nil {
		return nil, err
	}
	if outsidePalette(src) {
		return nil, errOutsidePalette
	}
	return src, nil
}

// outsidePalette reports whether img is a paletted picture with a pixel past
// the end of its palette.
func outsidePalette(img image.Image) bool {
	paletted, ok := img.(*image.Paletted)
	return ok && len(paletted.Palette) < 256 && len(paletted.Pix) > 0 &&
		int(slices.Max(paletted.Pix)) >= len(paletted.Palette)
}

// UprightJPEG scales an image to fit edge, turns it upright and encodes a
// JPEG of the given quality on a white background. Scaling happens before
// the orientation transform so that only the small image is copied; images
// already within edge keep their size. The standard library's encoder writes
// no EXIF, XMP or ICC segments, so none of the original's metadata survives.
func UprightJPEG(src image.Image, orientation, edge, quality int) ([]byte, int, int, error) {
	scaled := Orient(imaging.Fit(src, edge, edge, imaging.Lanczos), orientation)
	bounds := scaled.Bounds()
	flattened := imaging.Overlay(imaging.New(bounds.Dx(), bounds.Dy(), color.White), scaled, image.Point{}, 1)
	var buffer bytes.Buffer
	if err := imaging.Encode(&buffer, flattened, imaging.JPEG, imaging.JPEGQuality(quality)); err != nil {
		return nil, 0, 0, err
	}
	return buffer.Bytes(), bounds.Dx(), bounds.Dy(), nil
}

// FullJPEG encodes an image at its own size as a JPEG of the given quality,
// in its stored orientation, which callers apply when they show it. Like
// UprightJPEG it writes none of the original's metadata. An opaque image is
// encoded as it is, without the copies scaling and turning would make, so
// that a large photo fits a small memory limit; one with transparency is
// first flattened on white.
func FullJPEG(src image.Image, quality int) ([]byte, error) {
	if opaque, ok := src.(interface{ Opaque() bool }); !ok || !opaque.Opaque() {
		bounds := src.Bounds()
		src = imaging.Overlay(imaging.New(bounds.Dx(), bounds.Dy(), color.White), src, image.Point{}, 1)
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, src, &jpeg.Options{Quality: quality}); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}

// Orient applies an EXIF orientation; imaging rotates counter-clockwise.
func Orient(img *image.NRGBA, orientation int) *image.NRGBA {
	switch orientation {
	case 2:
		return imaging.FlipH(img)
	case 3:
		return imaging.Rotate180(img)
	case 4:
		return imaging.FlipV(img)
	case 5:
		return imaging.Transpose(img)
	case 6:
		return imaging.Rotate270(img)
	case 7:
		return imaging.Transverse(img)
	case 8:
		return imaging.Rotate90(img)
	default:
		return img
	}
}

// EXIF is what a picture's EXIF says that A-NAS keeps at import.
type EXIF struct {
	// Orientation is the EXIF orientation, 1 (upright) to 8.
	Orientation int
	// TakenAt is when the picture was taken, zero when the EXIF does not say.
	TakenAt time.Time
	// LocationRemoved marks GPS tags whose values were all overwritten with
	// zero bytes. Android does this to a photo it hands an app without the
	// media location permission, a browser included, so the original the NAS
	// receives no longer says where it was taken. A camera without a fix
	// leaves the GPS date unset or real, not zeroed.
	LocationRemoved bool
	// Located says the GPS tags give a position; Latitude and Longitude are
	// then its degrees, north and east positive. A camera without a fix that
	// still writes both as zero is not located.
	Located             bool
	Latitude, Longitude float64
}

// ValidLocation reports whether latitude and longitude, in degrees, are a
// position a camera recorded: finite, in range and not both zero, which is a
// camera that wrote GPS tags without a fix.
func ValidLocation(latitude, longitude float64) bool {
	if math.IsNaN(latitude) || math.IsNaN(longitude) || math.IsInf(latitude, 0) || math.IsInf(longitude, 0) {
		return false
	}
	return (latitude != 0 || longitude != 0) && math.Abs(latitude) <= 90 && math.Abs(longitude) <= 180
}

// ReadEXIF returns the orientation and capture time of a picture, as
// ReadPictureEXIF does.
func ReadEXIF(r io.ReadSeeker, location *time.Location, site string) (orientation int, takenAt time.Time) {
	read := ReadPictureEXIF(r, location, site)
	return read.Orientation, read.TakenAt
}

// ReadPictureEXIF reads a picture's EXIF. Missing or malformed EXIF yields
// orientation 1 and a zero time, including when the parser panics on hostile
// input; site names the caller in that panic's log line.
//
// The capture time is DateTimeOriginal; without one, DateTimeDigitized, then
// IFD0's DateTime, which an editing app that drops the others still writes
// when it saves the picture. A time recorded without its offset is the
// device's wall clock and is read in location.
func ReadPictureEXIF(r io.ReadSeeker, location *time.Location, site string) (read EXIF) {
	read.Orientation = 1
	defer func() {
		if recovered := recover(); recovered != nil {
			decodepanic.Log(site, recovered)
			read = EXIF{Orientation: 1}
		}
	}()
	parsed, err := imagemeta.Decode(r)
	if err != nil {
		return read
	}
	if value := int(parsed.IFD0.Orientation); value >= 1 && value <= 8 {
		read.Orientation = value
	}
	for _, recorded := range []struct {
		at     time.Time
		offset *time.Location
	}{
		{parsed.ExifIFD.DateTimeOriginal, parsed.ExifIFD.OffsetTimeOriginal},
		{parsed.ExifIFD.CreateDate, parsed.ExifIFD.OffsetTimeDigitized},
		{parsed.IFD0.ModifyDate, parsed.IFD0.OffsetTime},
	} {
		at := recorded.at
		if at.IsZero() || at.Year() < 1900 {
			continue
		}
		if recorded.offset == nil {
			at = time.Date(at.Year(), at.Month(), at.Day(), at.Hour(), at.Minute(), at.Second(), at.Nanosecond(), location)
		}
		read.TakenAt = at
		break
	}
	// imagemeta reads an all-zero GPSDateStamp as day 0 of month 0 of year 0,
	// which normalises to a year before 1; a missing one stays the zero time.
	gps := parsed.GPS
	read.LocationRemoved = gps.Latitude() == 0 && gps.Longitude() == 0 && gps.GPSTimestamp().Year() < 1
	read.Latitude, read.Longitude = gps.Latitude(), gps.Longitude()
	read.Located = ValidLocation(read.Latitude, read.Longitude)
	if !read.Located {
		read.Latitude, read.Longitude = 0, 0
	}
	return read
}
