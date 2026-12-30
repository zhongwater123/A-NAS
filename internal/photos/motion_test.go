package photos_test

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

func motionProbe() ffmpegworker.Probe {
	return ffmpegworker.Probe{
		Format:  ffmpegworker.ProbeFormat{Name: "mov,mp4", Duration: 3},
		Streams: []ffmpegworker.ProbeStream{{Type: "video", Width: 320, Height: 240}},
	}
}

// liveProbe is the MOV of a Live Photo that carries identifier, or none when
// that is empty.
func liveProbe(identifier string) ffmpegworker.Probe {
	probe := motionProbe()
	if identifier != "" {
		probe.Format.Tags = map[string]string{"com.apple.quicktime.content.identifier": identifier}
	}
	return probe
}

func movieBytes() []byte {
	b := make([]byte, 64)
	binary.BigEndian.PutUint32(b, 24)
	copy(b[4:], "ftypqt  ")
	return b
}

func TestALivePhotoIsOnePhotoWithItsVideo(t *testing.T) {
	ctx := t.Context()
	s, _, root := videoService(t, motionProbe())
	private, shared := libraries(t, s, alice)
	still, clip := jpegBytes(t), movieBytes()
	asset, err := s.Import(ctx, alice, photos.ImportRequest{LibraryID: private.ID, Name: "IMG_1.JPG", Content: bytes.NewReader(still),
		MotionName: "IMG_1.MOV", MotionContent: bytes.NewReader(clip)})
	live := photos.Motion{Kind: "live-photo", Duration: 3}
	if err != nil || asset.Motion == nil || *asset.Motion != live || asset.LiveVideoMissing {
		t.Fatalf("Import() = %+v, %v; want one photo with its video", asset, err)
	}
	if _, err := s.OpenMotion(ctx, bob, asset.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("private motion leaked: %v", err)
	}
	copied, err := s.Copy(ctx, alice, asset.ID, shared.ID, "")
	if err != nil || copied.Motion == nil || *copied.Motion != live {
		t.Fatalf("Copy() = %+v, %v", copied, err)
	}
	processAll(t, s)
	db := catalog(t, root)
	var videoJobs int
	if err := db.QueryRow(`SELECT COUNT(*) FROM jobs j JOIN objects o ON o.id=j.object_id
WHERE o.media_type LIKE 'video/%'`).Scan(&videoJobs); err != nil || videoJobs != 0 {
		t.Fatalf("the video reached AI: %d jobs, %v", videoJobs, err)
	}

	purgeAsset(t, s, alice, asset.ID)
	requireContent(t, still)(s.Open(ctx, bob, copied.ID))
	requireContent(t, clip)(s.OpenMotion(ctx, bob, copied.ID))
	stream, err := s.PlayMotion(ctx, bob, copied.ID)
	if err != nil {
		t.Fatalf("PlayMotion() error = %v", err)
	}
	_ = stream.Close()
	if report, err := s.Reconcile(ctx); err != nil || report != (photos.ReconcileReport{}) {
		t.Fatalf("Reconcile() = %+v, %v; want nothing to repair", report, err)
	}
	purgeAsset(t, s, alice, copied.ID)
	nothingStored(t, root)
	var objects int
	if err := db.QueryRow("SELECT COUNT(*) FROM objects").Scan(&objects); err != nil || objects != 0 {
		t.Fatalf("leaked originals: %d, %v", objects, err)
	}
}

// appleJPEG is a photo as an iPhone writes it: big-endian EXIF with Apple's
// maker note, which has a Live Photo's content identifier.
func appleJPEG(t testing.TB, id string) []byte {
	return withEXIF(jpegBytes(t), exifTags{
		ifd0: []tiffTag{asciiTag(0x010f, "Apple")}, exif: []tiffTag{appleNote(t, id)}, bigEndian: true,
	})
}

// appleNote is the maker note, whose byte order is its own.
func appleNote(t testing.TB, id string) tiffTag {
	if len(id) < 1 || len(id) > 100 {
		t.Fatal("invalid fixture identifier")
	}
	note := []byte("Apple iOS\x00\x00\x01MM\x00\x01\x00\x11\x00\x02")
	note = binary.BigEndian.AppendUint32(note, uint32(len(id)+1))
	if len(id) < 4 {
		// A value this short stands in the entry itself.
		note = append(append(note, id...), make([]byte, 8-len(id))...)
	} else {
		note = append(binary.BigEndian.AppendUint32(note, 32), 0, 0, 0, 0)
		note = append(append(note, id...), 0)
	}
	return tiffTag{0x927c, 7, uint32(len(note)), note}
}

func FuzzAppleJPEGContentID(f *testing.F) {
	for _, id := range []string{"abc", liveID} {
		f.Add(appleJPEG(f, id))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		path := filepath.Join(t.TempDir(), "live.jpg")
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = file.Close() }()
		packets, _ := photos.JPEGAPP1(file, int64(len(data)), []byte("Exif\x00\x00"))
		for _, packet := range packets {
			if id := photos.AppleTIFFID(packet); len(id) > 128 || strings.ContainsFunc(id, func(r rune) bool { return r < 33 || r > 126 }) {
				t.Fatalf("content identifier %q", id)
			}
		}
	})
}

// heifBox is one box of a HEIC file.
func heifBox(kind string, body []byte) []byte {
	return slices.Concat(binary.BigEndian.AppendUint32(nil, uint32(8+len(body))), []byte(kind), body)
}

// heicOf is a HEIC photo with the EXIF of a JPEG.
func heicOf(jpeg []byte) []byte {
	tiff := jpeg[12 : 4+int(binary.BigEndian.Uint16(jpeg[4:6]))]
	return append(heicBytes(1), heifBox("Exif", append(make([]byte, 4), tiff...))...)
}

// A still and a MOV uploaded together become one Live Photo when Apple's
// identifiers match, or when an export dropped both. Anything else would show
// one moment with the video of another, or a video no phone plays as motion:
// it is refused and leaves nothing.
func TestAppleContentIdentifiersPairAndRejectMismatch(t *testing.T) {
	s, worker, root := videoService(t, motionProbe())
	private, _ := libraries(t, s, alice)
	lasting := func(seconds float64) ffmpegworker.Probe {
		probe := motionProbe()
		probe.Format.Duration = seconds
		return probe
	}
	silentPicture := motionProbe()
	silentPicture.Streams = nil
	littleEndian := withEXIF(jpegBytes(t), exifTags{exif: []tiffTag{appleNote(t, liveID)}})
	for _, tc := range []struct {
		name   string
		still  []byte
		movie  string
		probe  ffmpegworker.Probe
		refuse bool
	}{
		{name: "no identifiers", still: jpegBytes(t), movie: "live.MOV", probe: motionProbe()},
		{name: "short identifier", still: appleJPEG(t, "abc"), movie: "live.mov", probe: liveProbe("abc")},
		{name: "usual identifier", still: appleJPEG(t, liveID), movie: "live.mov", probe: liveProbe(liveID)},
		{name: "HEIC", still: heicOf(appleJPEG(t, liveID)), movie: "live.mov", probe: liveProbe(liveID)},
		{name: "little-endian", still: littleEndian, movie: "live.mov", probe: liveProbe(liveID)},
		{name: "little-endian HEIC", still: heicOf(littleEndian), movie: "live.mov", probe: liveProbe(liveID)},
		{name: "as long as allowed", still: jpegBytes(t), movie: "live.mov", probe: lasting(30)},
		{name: "another photo's video", still: appleJPEG(t, "abc"), movie: "live.mov", probe: liveProbe("bad"), refuse: true},
		{name: "only the still has one", still: appleJPEG(t, "abc"), movie: "live.mov", probe: liveProbe(""), refuse: true},
		{name: "only the video has one", still: jpegBytes(t), movie: "live.mov", probe: liveProbe("abc"), refuse: true},
		{name: "too long", still: jpegBytes(t), movie: "live.mov", probe: lasting(30.1), refuse: true},
		{name: "sound alone", still: jpegBytes(t), movie: "live.mov", probe: silentPicture, refuse: true},
		{name: "another name", still: jpegBytes(t), movie: "other.mov", probe: motionProbe(), refuse: true},
		{name: "no MOV", still: jpegBytes(t), movie: "live.mp4", probe: motionProbe(), refuse: true},
		{name: "two videos", still: mp4Bytes(1), movie: "live.mov", probe: motionProbe(), refuse: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			worker.probe = tc.probe
			asset, err := s.Import(t.Context(), alice, photos.ImportRequest{LibraryID: private.ID, Name: "live.jpg", Content: bytes.NewReader(tc.still),
				MotionName: tc.movie, MotionContent: bytes.NewReader(movieBytes())})
			if tc.refuse {
				if !errors.Is(err, photos.ErrInvalidMotion) {
					t.Fatalf("Import() error = %v, want ErrInvalidMotion", err)
				}
			} else {
				if err != nil || asset.Motion == nil {
					t.Fatalf("Import() = %+v, %v; want a Live Photo", asset, err)
				}
				purgeAsset(t, s, alice, asset.ID)
			}
			nothingStored(t, root)
			if page, err := s.Timeline(t.Context(), alice, private.ID, "", 10); err != nil || len(page.Assets) != 0 {
				t.Fatalf("timeline = %+v, %v; want no photo", page.Assets, err)
			}
		})
	}
}

// androidJPEG is a JPEG with an XMP packet and the clip it speaks of behind it.
func androidJPEG(t *testing.T, xmp string, clip []byte) []byte {
	photo := jpegBytes(t)
	payload := append([]byte("http://ns.adobe.com/xap/1.0/\x00"), xmp...)
	length := binary.BigEndian.AppendUint16(nil, uint16(len(payload)+2))
	return slices.Concat(photo[:2], []byte{0xff, 0xe1}, length, payload, photo[2:], clip)
}

// An Android motion photo has its clip in the same file: the original is
// kept byte for byte, and the clip plays as a Live Photo's does.
func TestAndroidMotionPhotoFormats(t *testing.T) {
	ctx, clip := t.Context(), movieBytes()
	s, _, root := videoService(t, motionProbe())
	private, _ := libraries(t, s, alice)
	const declares = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description` +
		` xmlns:G="http://ns.google.com/photos/1.0/camera/" xmlns:C="http://ns.google.com/photos/1.0/container/" xmlns:I="http://ns.google.com/photos/1.0/container/item/" `
	older := fmt.Sprintf(declares+`G:MicroVideo="1" G:MicroVideoOffset="%d" /></rdf:RDF></x:xmpmeta>`, len(clip))
	newer := fmt.Sprintf(declares+`G:MotionPhoto="1"><C:Directory><rdf:Seq><rdf:li><C:Item I:Semantic="Primary" I:Mime="image/jpeg" /></rdf:li>`+
		`<rdf:li><C:Item I:Semantic="MotionPhoto" I:Mime="video/mp4" I:Length="%d" /></rdf:li></rdf:Seq></C:Directory></rdf:Description></rdf:RDF></x:xmpmeta>`, len(clip))
	for _, tc := range []struct {
		name     string
		original []byte
		refuse   bool
	}{
		{name: "older.jpg", original: androidJPEG(t, older, clip)},
		{name: "newer.jpg", original: androidJPEG(t, newer, clip)},
		{name: "newer.heic", original: slices.Concat(heicBytes(1), heifBox("mime", []byte(newer)), heifBox("mpvd", clip))},
		{name: "cut off.jpg", original: androidJPEG(t, older, clip[:40]), refuse: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			asset, err := s.Import(ctx, alice, photos.ImportRequest{LibraryID: private.ID, Name: tc.name, Content: bytes.NewReader(tc.original)})
			if tc.refuse {
				if !errors.Is(err, photos.ErrInvalidMotion) {
					t.Fatalf("Import() error = %v, want ErrInvalidMotion", err)
				}
				nothingStored(t, root)
				return
			}
			if err != nil || asset.Motion == nil || *asset.Motion != (photos.Motion{Kind: "motion-photo", Duration: 3}) {
				t.Fatalf("Import() = %+v, %v; want a motion photo", asset, err)
			}
			requireContent(t, tc.original)(s.Open(ctx, alice, asset.ID))
			requireContent(t, clip)(s.OpenMotion(ctx, alice, asset.ID))
			purgeAsset(t, s, alice, asset.ID)
		})
	}
}
