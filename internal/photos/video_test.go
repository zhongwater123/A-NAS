package photos_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// videoDecoder reads every file as the video probe describes and renders
// any frame as a small JPEG; streams and frames are recorded.
type videoDecoder struct {
	probe   ffmpegworker.Probe
	mu      sync.Mutex
	frames  []float64
	streams []ffmpegworker.StreamRequest
}

func (v *videoDecoder) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return v.probe, nil
}
func (v *videoDecoder) Image(context.Context, *os.File, int) ([]byte, error) {
	return nil, ffmpegworker.ErrUnreadable
}
func (v *videoDecoder) Frame(_ context.Context, _ *os.File, at float64, _ int) ([]byte, error) {
	v.mu.Lock()
	v.frames = append(v.frames, at)
	v.mu.Unlock()
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 32, 18)), nil); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}
func (v *videoDecoder) Stream(_ context.Context, _ *os.File, request ffmpegworker.StreamRequest) (io.ReadCloser, error) {
	v.mu.Lock()
	v.streams = append(v.streams, request)
	v.mu.Unlock()
	return io.NopCloser(bytes.NewReader([]byte("fragmented mp4"))), nil
}

// phoneVideo is an iPhone video held upright: stored landscape and turned
// by its display matrix, recorded at 18:20:30 in UTC+8.
func phoneVideo() ffmpegworker.Probe {
	return ffmpegworker.Probe{
		Format: ffmpegworker.ProbeFormat{Name: "mov,mp4,m4a,3gp,3g2,mj2", Duration: 42.5,
			Tags: map[string]string{"com.apple.quicktime.creationdate": "2024-05-01T18:20:30+0800", "creation_time": "2024-05-01T10:20:31.000000Z"}},
		Streams: []ffmpegworker.ProbeStream{
			{Type: "video", Codec: "hevc", PixelFormat: "yuv420p", Width: 1920, Height: 1080, Rotation: -90},
			{Type: "audio", Codec: "aac"},
		},
	}
}

// mp4Bytes is the start of an MP4 file; the decoder never reads further.
func mp4Bytes(seed byte) []byte {
	b := make([]byte, 600)
	binary.BigEndian.PutUint32(b, 24)
	copy(b[4:], "ftypisom")
	b[len(b)-1] = seed
	return b
}

func videoService(t *testing.T, probe ffmpegworker.Probe) (*photos.Service, *videoDecoder, string) {
	t.Helper()
	decoder, root := &videoDecoder{probe: probe}, newCatalogRoot(t)
	return openPhotos(t, root, photos.Options{Media: decoder, DisableCapacityReserve: true}), decoder, root
}

func catalog(t *testing.T, root string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", filepath.Join(root, "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestAVideoIsAPhotoAssetThatPlaysAndHasAPoster(t *testing.T) {
	ctx := t.Context()
	s, decoder, root := videoService(t, phoneVideo())
	private, shared := libraries(t, s, alice)
	asset := importPhoto(t, s, alice, private.ID, "", "IMG_0042.MOV", mp4Bytes(1))
	if asset.Video == nil || asset.Video.Duration != 42.5 || asset.Motion != nil || asset.MediaType != "video/mp4" {
		t.Fatalf("video asset = %+v", asset)
	}
	if asset.Width != 1080 || asset.Height != 1920 {
		t.Fatalf("size %dx%d; want it upright, as the display matrix turns it", asset.Width, asset.Height)
	}
	if processAll(t, s) != 1 || !slices.Equal(decoder.frames, []float64{1}) {
		t.Fatalf("frames %v; want one a second in", decoder.frames)
	}
	readThumbnail(t, s, alice, asset.ID)
	poster, err := s.Preview(ctx, alice, asset.ID)
	if err != nil || poster.MediaType != "image/jpeg" {
		t.Fatalf("Preview() = %+v, %v; want the poster frame", poster, err)
	}
	_ = poster.Reader.Close()

	// The browser reads the original as MP4, or a converted stream.
	original, err := s.OpenVideo(ctx, alice, asset.ID)
	if err != nil || original.MediaType != "video/mp4" {
		t.Fatalf("OpenVideo() = %+v, %v", original, err)
	}
	requireContent(t, mp4Bytes(1))(original, err)
	for caps, want := range map[photos.BrowserCaps]string{{HEVC: true}: photos.PlayDirect, {}: photos.PlayTranscode} {
		playback, err := s.VideoPlayback(ctx, alice, asset.ID, caps)
		if err != nil || playback.Mode != want || playback.Duration != 42.5 {
			t.Fatalf("VideoPlayback(%+v) = %+v, %v; want %s", caps, playback, err, want)
		}
	}
	stream, err := s.StreamVideo(ctx, alice, asset.ID, photos.VideoStreamRequest{Start: 12})
	if err != nil {
		t.Fatalf("StreamVideo() error = %v", err)
	}
	_ = stream.Close()
	if got := decoder.streams[0]; got.Start != 12 || got.CopyVideo || got.Height != 1080 || got.AudioTrack != 0 {
		t.Fatalf("stream request %+v; want HEVC transcoded from 12 s for a browser without it", got)
	}
	still := importPhoto(t, s, alice, private.ID, "", "still.png", encodePNG(1))
	for _, tc := range []struct {
		who   photos.Principal
		asset string
		start float64
		want  error
	}{
		{alice, asset.ID, 42.5, photos.ErrInvalidStart},
		{alice, still.ID, 0, photos.ErrNotVideo},
		{bob, asset.ID, 0, photos.ErrNotFound},
		{photos.Principal{UserID: alice.UserID, Assistant: true}, asset.ID, 0, photos.ErrForbidden},
	} {
		if _, err := s.StreamVideo(ctx, tc.who, tc.asset, photos.VideoStreamRequest{Start: tc.start}); !errors.Is(err, tc.want) {
			t.Errorf("StreamVideo(%+v, from %v) = %v, want %v", tc.who, tc.start, err, tc.want)
		}
	}
	purgeAsset(t, s, alice, still.ID)

	// It is a photo asset in every other way.
	copied, err := s.Copy(ctx, alice, asset.ID, shared.ID, "")
	if err != nil || copied.Video == nil || copied.Thumbnail != photos.ThumbnailReady {
		t.Fatalf("Copy() = %+v, %v", copied, err)
	}
	album, err := s.CreateAlbum(ctx, alice, private.ID, "生日")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddToAlbum(ctx, alice, album.ID, asset.ID); err != nil {
		t.Fatalf("AddToAlbum(video) error = %v", err)
	}
	purgeAsset(t, s, alice, asset.ID)
	purgeAsset(t, s, alice, copied.ID)
	nothingStored(t, root)
	var objects, videos, derived int
	if err := catalog(t, root).QueryRow(`SELECT (SELECT COUNT(*) FROM objects), (SELECT COUNT(*) FROM videos),
(SELECT COUNT(*) FROM derived_files)`).Scan(&objects, &videos, &derived); err != nil {
		t.Fatal(err)
	}
	if objects != 0 || videos != 0 || derived != 0 {
		t.Fatalf("purged video left objects %d, videos %d, derived %d", objects, videos, derived)
	}
}

// Videos take no part in local AI: no job is ever queued for one, and a
// vector stored anyway, as an index that also covered videos would hold,
// shows up nowhere. Search finds a video by its name alone.
func TestVideosTakeNoPartInLocalAI(t *testing.T) {
	ctx := t.Context()
	embedder, root := &colorEmbedder{}, newCatalogRoot(t)
	s := openPhotos(t, root, photos.Options{Now: newClock().Now, DisableCapacityReserve: true,
		Media: &videoDecoder{probe: phoneVideo()}, AI: embedder, Labels: colourLabels(t, "colour-1")})
	private, _ := libraries(t, s, namedAlice)
	photo := importPhoto(t, s, namedAlice, private.ID, "", "red.png", red)
	other := importPhoto(t, s, namedAlice, private.ID, "", "crimson.png", solidPNG(250, 5, 5))
	video := importPhoto(t, s, namedAlice, private.ID, "", "red.mp4", mp4Bytes(6))
	processAll(t, s)
	// Turning people on again queues every photo with a thumbnail.
	for _, on := range []bool{false, true} {
		if _, err := s.SetPeople(ctx, namedAlice, private.ID, on); err != nil {
			t.Fatal(err)
		}
	}
	db := catalog(t, root)
	var forPhotos, forVideos int
	if err := db.QueryRow(`SELECT COALESCE(SUM(o.media_type = 'image/png'), 0), COALESCE(SUM(o.media_type <> 'image/png'), 0)
FROM jobs j JOIN objects o ON o.id = j.object_id`).Scan(&forPhotos, &forVideos); err != nil || forPhotos == 0 || forVideos != 0 {
		t.Fatalf("jobs of photos %d, of the video %d, %v; want jobs of the photos alone", forPhotos, forVideos, err)
	}
	index(t, s, embedder)
	if status, err := s.AIStatus(ctx, namedAlice); err != nil || status.Pending+status.Ready+status.Failed != 2 {
		t.Fatalf("AI status = %+v, %v; want the two photos counted", status, err)
	}
	if _, err := db.Exec(`INSERT INTO embeddings(object_id, derivation, model, vector, created_at)
SELECT (SELECT object_id FROM assets WHERE id = ?), derivation, model, vector, created_at FROM embeddings
WHERE object_id = (SELECT object_id FROM assets WHERE id = ?)`, video.ID, photo.ID); err != nil {
		t.Fatal(err)
	}

	assistant := photos.Principal{UserID: namedAlice.UserID, Username: "alice", Assistant: true}
	for _, p := range []photos.Principal{namedAlice, assistant} {
		if got := cluster(t, s, p, "red"); slices.Contains(got, "red.mp4") || len(got) != 2 {
			t.Fatalf("%+v red cluster = %v, want the two photos", p, got)
		}
		counts, ready, err := s.LabelCounts(ctx, p, "")
		if err != nil || !ready || len(counts) != 1 || counts[0].Photos != 2 {
			t.Fatalf("%+v label counts = %+v, %v, %v; want red with two photos", p, counts, ready, err)
		}
		similar, err := s.Similar(ctx, p, other.ID, photos.SimilarRequest{})
		if err != nil || !similar.Ready || len(similar.Assets) != 1 || similar.Assets[0].ID != photo.ID {
			t.Fatalf("%+v similar to crimson = %+v, %v; want the red photo alone", p, similar, err)
		}
		if _, err := s.Similar(ctx, p, video.ID, photos.SimilarRequest{}); !errors.Is(err, photos.ErrNotFound) {
			t.Fatalf("%+v similar to the video: %v, want ErrNotFound", p, err)
		}
		if found := names(search(t, s, p, "red.mp4").Assets); slices.Contains(found, "red.mp4") == p.Assistant {
			t.Fatalf("%+v search for the video's name = %v", p, found)
		}
		candidates, shown := []string{photo.ID, other.ID, video.ID}, []string{video.ID, photo.ID}
		if p.Assistant {
			candidates, shown = candidates[:2], shown[1:]
		}
		considered, err := photos.SearchCandidates(ctx, s, p, private.ID)
		if slices.Sort(considered); err != nil || !slices.Equal(considered, slices.Sorted(slices.Values(candidates))) {
			t.Fatalf("%+v search candidates = %v, %v; want %v", p, considered, err, candidates)
		}
		// Whatever an index returns, the page shows only what p may list.
		if got, err := photos.RecheckHits(ctx, s, p, []string{private.ID}, video.ID, photo.ID); err != nil || !slices.Equal(got, shown) {
			t.Fatalf("%+v recheck of the video and a photo = %v, %v; want %v", p, got, err, shown)
		}
	}
}

func TestTheAssistantDoesNotSeeVideos(t *testing.T) {
	ctx := t.Context()
	s, _, _ := videoService(t, phoneVideo())
	private, _ := libraries(t, s, alice)
	video := importPhoto(t, s, alice, private.ID, "", "生日.mp4", mp4Bytes(3))
	photo := importPhoto(t, s, alice, private.ID, "", "生日.png", pngBytes(t, 3))
	album, err := s.CreateAlbum(ctx, alice, private.ID, "生日")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{video.ID, photo.ID} {
		if _, err := s.AddToAlbum(ctx, alice, album.ID, id); err != nil {
			t.Fatal(err)
		}
		if _, err := s.AddTag(ctx, alice, id, "生日"); err != nil {
			t.Fatal(err)
		}
	}
	assistant := photos.Principal{UserID: alice.UserID, Assistant: true}
	// No pixels of a video reach a model: the assistant cannot find it, and
	// a video has no view and no metadata for anyone.
	view := func(p photos.Principal) error { _, err := s.View(ctx, p, video.ID); return err }
	metadata := func(p photos.Principal) error { _, err := s.Metadata(ctx, p, video.ID); return err }
	_, err = s.Get(ctx, assistant, video.ID)
	for _, tc := range []struct{ got, want error }{
		{err, photos.ErrNotFound},
		{view(assistant), photos.ErrNotFound}, {view(alice), photos.ErrNoView},
		{metadata(assistant), photos.ErrNotFound}, {metadata(alice), photos.ErrNoMetadata},
	} {
		if !errors.Is(tc.got, tc.want) {
			t.Errorf("a video by itself: %v, want %v", tc.got, tc.want)
		}
	}
	for what, list := range map[string]func(p photos.Principal) ([]photos.Asset, error){
		"timeline": func(p photos.Principal) ([]photos.Asset, error) {
			page, err := s.Timeline(ctx, p, private.ID, "", 10)
			return page.Assets, err
		},
		"album": func(p photos.Principal) ([]photos.Asset, error) {
			page, err := s.AlbumPhotos(ctx, p, album.ID, "", 10)
			return page.Assets, err
		},
		"tag": func(p photos.Principal) ([]photos.Asset, error) {
			page, err := s.TagPhotos(ctx, p, "生日", "", "", 10)
			return page.Assets, err
		},
		"search": func(p photos.Principal) ([]photos.Asset, error) {
			page, err := s.Search(ctx, p, photos.SearchRequest{Query: "生日"})
			return page.Assets, err
		},
		"directory": func(p photos.Principal) ([]photos.Asset, error) {
			listing, err := s.ListDirectory(ctx, p, private.ID, "", "", 10)
			return listing.Assets, err
		},
	} {
		if seen, err := list(alice); err != nil || !sameIDs(seen, video.ID, photo.ID) {
			t.Errorf("the member's %s = %+v, %v; want both", what, seen, err)
		}
		if seen, err := list(assistant); err != nil || !sameIDs(seen, photo.ID) {
			t.Errorf("the assistant's %s = %+v, %v; want the photo alone", what, seen, err)
		}
	}
	if months, err := s.TimelineMonths(ctx, assistant, private.ID); err != nil || len(months) != 1 || months[0].Photos != 1 || months[0].Videos != 0 {
		t.Errorf("assistant months = %+v, %v", months, err)
	}
	if months, err := s.TimelineMonths(ctx, alice, private.ID); err != nil || len(months) != 2 || months[0].Videos != 0 || months[1].Videos != 1 {
		t.Errorf("member months = %+v, %v; want the photo's and the video's", months, err)
	}
	if albums, err := s.Albums(ctx, assistant, private.ID); err != nil || len(albums) != 1 || albums[0].Photos != 1 || albums[0].CoverID != photo.ID {
		t.Errorf("assistant albums = %+v, %v", albums, err)
	}
	if tags, err := s.TagCounts(ctx, assistant, ""); err != nil || len(tags) != 1 || tags[0].Photos != 1 || tags[0].CoverID != photo.ID {
		t.Errorf("assistant tags = %+v, %v", tags, err)
	}
}

// Each asset rule is written once and read two ways: as SQL for listings and
// on a record for a single asset. The two must agree, or a listing would
// show what opening the asset refuses.
func TestAssetRulesReadTheSameInListingsAndOnOneAsset(t *testing.T) {
	ctx := t.Context()
	s, _, _ := videoService(t, phoneVideo())
	private, shared := libraries(t, s, alice)
	video := importPhoto(t, s, alice, private.ID, "", "clip.mp4", mp4Bytes(4))
	still := importPhoto(t, s, alice, private.ID, "", "still.png", pngBytes(t, 4))
	sharedVideo := importPhoto(t, s, bob, shared.ID, "", "shared.mp4", mp4Bytes(5))
	trashed := importPhoto(t, s, alice, private.ID, "", "gone.png", pngBytes(t, 5))
	if _, err := s.Trash(ctx, alice, trashed.ID); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		p    photos.Principal
		sees []string
	}{
		{alice, []string{video.ID, still.ID, sharedVideo.ID}},
		{photos.Principal{UserID: alice.UserID, Assistant: true}, []string{still.ID}},
	} {
		listed, opened, err := photos.AssetRuleForms(ctx, s, tc.p)
		if want := slices.Sorted(slices.Values(tc.sees)); err != nil || !slices.Equal(listed, want) || !slices.Equal(opened, want) {
			t.Fatalf("%+v: listings show %v, single assets %v, %v; want %v", tc.p, listed, opened, err, want)
		}
	}
}

func TestOnlyReadableVideosAreImported(t *testing.T) {
	s, worker, root := videoService(t, phoneVideo())
	private, _ := libraries(t, s, alice)
	for name, change := range map[string]func(*ffmpegworker.Probe){
		"sound alone":    func(p *ffmpegworker.Probe) { p.Streams = p.Streams[1:] },
		"no duration":    func(p *ffmpegworker.Probe) { p.Format.Duration = 0 },
		"unknown format": func(p *ffmpegworker.Probe) { p.Format.Name = "image2" },
		"only a cover":   func(p *ffmpegworker.Probe) { p.Streams[0].AttachedPic = true },
	} {
		worker.probe = phoneVideo()
		change(&worker.probe)
		if err := importVideoError(s, private.ID, mp4Bytes(4)); !errors.Is(err, photos.ErrUnsupportedType) {
			t.Errorf("%s: Import() error = %v, want ErrUnsupportedType", name, err)
		}
		nothingStored(t, root)
	}
	without, _, root := newService(t)
	private, _ = libraries(t, without, alice)
	if err := importVideoError(without, private.ID, mp4Bytes(5)); !errors.Is(err, ffmpegworker.ErrUnavailable) {
		t.Errorf("without the FFmpeg Worker: Import() error = %v", err)
	}
	nothingStored(t, root)
}

// importVideoError imports content under a video's name and returns the refusal.
func importVideoError(s *photos.Service, libraryID string, content []byte) error {
	_, err := s.Import(context.Background(), alice, photos.ImportRequest{LibraryID: libraryID, Name: "x.mp4", Content: bytes.NewReader(content)})
	return err
}

func TestVideosHaveASizeLimitOfTheirOwn(t *testing.T) {
	root := newCatalogRoot(t)
	s := openPhotos(t, root, photos.Options{Media: &videoDecoder{probe: phoneVideo()}, MaxImportBytes: 100, MaxVideoBytes: 1000, DisableCapacityReserve: true})
	private, _ := libraries(t, s, alice)
	largest := append(mp4Bytes(6), make([]byte, 400)...)
	if err := importVideoError(s, private.ID, append(largest, 0)); !errors.Is(err, photos.ErrTooLarge) {
		t.Fatalf("one byte over the limit: %v, want ErrTooLarge", err)
	}
	nothingStored(t, root)
	if err := importVideoError(s, private.ID, largest); err != nil {
		t.Fatalf("a video at its own limit and over the photo limit: %v", err)
	}
}

func TestImportReadsWhenAVideoWasTaken(t *testing.T) {
	s, worker, _ := videoService(t, phoneVideo())
	private, _ := libraries(t, s, alice)
	for _, tc := range []struct {
		name string
		tags map[string]string
		want time.Time
	}{
		{"Apple's local time first", phoneVideo().Format.Tags, time.Date(2024, 5, 1, 10, 20, 30, 0, time.UTC)},
		{"the container's UTC", map[string]string{"creation_time": "2024-05-01T10:20:31.000000Z"}, time.Date(2024, 5, 1, 10, 20, 31, 0, time.UTC)},
		{"never set", map[string]string{"creation_time": "1970-01-01T00:00:00.000000Z"}, time.Time{}},
	} {
		worker.probe.Format.Tags = tc.tags
		var got time.Time
		if asset := importPhoto(t, s, alice, private.ID, "", "clip.mp4", mp4Bytes(8)); asset.TakenAt != nil {
			got = *asset.TakenAt
		}
		if !got.Equal(tc.want) {
			t.Errorf("%s: taken at %v, want %v", tc.name, got, tc.want)
		}
	}
}
