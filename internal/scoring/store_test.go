//go:build linux

package scoring

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/filesystem"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
)

type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type harness struct {
	store  *Store
	photos string
	clock  *clock
	random func() float64
	mu     sync.Mutex
	// full stands for a data volume at its reserve.
	full atomic.Bool
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{photos: t.TempDir(), clock: &clock{now: time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)}}
	h.random = func() float64 { return 0.99 }
	store, err := Open(t.TempDir(), Options{
		PhotosDir: h.photos, Photos: filesystem.NewRootFileSystem(h.photos, false), Now: h.clock.Now,
		Admits: func(string, int64) (bool, error) { return !h.full.Load(), nil },
		Random: func() float64 {
			h.mu.Lock()
			defer h.mu.Unlock()
			return h.random()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	h.store = store
	return h
}

func (h *harness) setRandom(random func() float64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.random = random
}

func picture(t *testing.T, width, height int, shade uint8, encode func(io.Writer, image.Image) error) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			img.Set(x, y, color.RGBA{shade, uint8(x), uint8(y), 255})
		}
	}
	var buffer bytes.Buffer
	if err := encode(&buffer, img); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func jpegPicture(t *testing.T, width, height int, shade uint8) []byte {
	return picture(t, width, height, shade, func(w io.Writer, img image.Image) error { return jpeg.Encode(w, img, nil) })
}

func write(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) importAll(t *testing.T) {
	t.Helper()
	for range 1000 {
		worked, err := h.store.importStep(context.Background(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if !worked {
			return
		}
	}
	t.Fatal("import did not finish")
}

// batchOf makes a batch of count distinct photos scoring dimensions, overall
// alone without any, and imports it.
func (h *harness) batchOf(t *testing.T, count, required int, dimensions ...string) Batch {
	t.Helper()
	source := fmt.Sprintf("批次%d-%d", count*100+required, len(dimensions))
	for i := range count {
		// PNG keeps every shade, so that no two photos are the same file.
		write(t, filepath.Join(h.photos, source, fmt.Sprintf("%03d.png", i)), picture(t, 16, 12, uint8(i), png.Encode))
	}
	if len(dimensions) == 0 {
		dimensions = []string{Overall}
	}
	batch, err := h.store.CreateBatch(context.Background(), "user:admin",
		BatchInput{Name: source, Source: source, Required: required, Dimensions: dimensions})
	if err != nil {
		t.Fatal(err)
	}
	h.importAll(t)
	batch, err = h.store.Batch(context.Background(), batch.ID)
	if err != nil || batch.State != "open" || batch.Photos != count {
		t.Fatalf("batch %+v, %v", batch, err)
	}
	return batch
}

func (h *harness) raters(t *testing.T, accounts ...string) {
	t.Helper()
	for _, account := range accounts {
		if err := h.store.SetRater(context.Background(), account, "user:admin", true); err != nil {
			t.Fatal(err)
		}
	}
}

var submissions int

// half turns a test's score of 1 to 10 into hundredths of 0.5 to 5.00.
func half(value int) *int {
	hundredths := value * 50
	return &hundredths
}

// score answers with value, 1 to 10, as half points.
func score(value int) Submission {
	submissions++
	return Submission{ID: fmt.Sprintf("submission-%06d", submissions), Kind: "score", Score: half(value), ViewMilliseconds: 2500}
}

// itemOf reads which photo a token stands for, which no rater learns.
func (h *harness) itemOf(t *testing.T, token string) int64 {
	t.Helper()
	var item int64
	if err := h.store.db.QueryRow("SELECT item_id FROM claims WHERE token = ?", token).Scan(&item); err != nil {
		t.Fatal(err)
	}
	return item
}

func TestImportRendersUprightPreviewsMergesCopiesAndSkipsWhatItCannotUse(t *testing.T) {
	h := newHarness(t)
	source := filepath.Join(h.photos, "风景第一批")
	lake := jpegPicture(t, 300, 200, 10)
	write(t, filepath.Join(source, "湖.jpg"), lake)
	write(t, filepath.Join(source, "山", "副本.jpg"), lake)
	write(t, filepath.Join(source, "雪.png"), picture(t, 40, 60, 90, png.Encode))
	write(t, filepath.Join(source, "说明.txt"), []byte("not a photo"))
	write(t, filepath.Join(source, "坏.jpg"), append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, bytes.Repeat([]byte{7}, 600)...))
	write(t, filepath.Join(source, ".隐藏.jpg"), jpegPicture(t, 8, 8, 1))
	write(t, filepath.Join(source, AnchorFolder, "3.5-日落.jpg"), jpegPicture(t, 30, 20, 200))
	write(t, filepath.Join(source, AnchorFolder, "日落.jpg"), jpegPicture(t, 30, 20, 201))
	if err := os.Mkdir(filepath.Join(h.photos, "_备用"), 0o755); err != nil {
		t.Fatal(err)
	}
	sources, err := h.store.Sources(context.Background())
	if err != nil || !slices.Equal(sources, []string{"风景第一批"}) {
		t.Fatalf("sources %v, %v", sources, err)
	}
	batch, err := h.store.CreateBatch(context.Background(), "user:admin", BatchInput{Name: "第一批", Source: "风景第一批", Required: 3, Rubric: "构图与光线", Dimensions: []string{Overall}})
	if err != nil || batch.State != "importing" {
		t.Fatalf("created %+v, %v", batch, err)
	}
	h.importAll(t)
	batch, err = h.store.Batch(context.Background(), batch.ID)
	if err != nil {
		t.Fatal(err)
	}
	if batch.State != "open" || batch.Files != 7 || batch.Imported != 4 || batch.Skipped != 3 || batch.Photos != 2 || batch.Anchors != 1 {
		t.Fatalf("batch after import %+v", batch)
	}
	if want := map[string]int{"anchor_name": 1, "undecodable": 1, "unsupported_type": 1}; !maps.Equal(batch.SkippedBy, want) {
		t.Fatalf("skipped by reason %v, want %v", batch.SkippedBy, want)
	}
	var reasons []string
	err = each(context.Background(), h.store.db, "SELECT path || ':' || reason FROM import_files WHERE status = 'skipped' ORDER BY path", nil,
		func(rows *sql.Rows) error {
			var reason string
			err := rows.Scan(&reason)
			reasons = append(reasons, reason)
			return err
		})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"_锚点/日落.jpg:anchor_name", "坏.jpg:undecodable", "说明.txt:unsupported_type"}; !slices.Equal(reasons, want) {
		t.Fatalf("skipped %v, want %v", reasons, want)
	}
	sum := sha256.Sum256(lake)
	preview, err := os.ReadFile(h.store.previewPath(hex.EncodeToString(sum[:])))
	if err != nil {
		t.Fatal(err)
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(preview))
	if err != nil || format != "jpeg" || config.Width != 300 || config.Height != 200 {
		t.Fatalf("preview %s %dx%d, %v; small photos keep their size", format, config.Width, config.Height, err)
	}
	if bytes.Contains(preview, []byte("Exif")) {
		t.Fatal("the preview kept EXIF")
	}
	anchors, err := h.store.Anchors(context.Background(), batch.ID)
	if err != nil || len(anchors) != 1 || anchors[0].Score != 350 {
		t.Fatalf("anchors %+v, %v", anchors, err)
	}
}

func TestPhotosAreCompletedBeforeNewOnesStartAndHeldPlacesCount(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 6, 2)
	h.raters(t, "a", "b", "c")
	ctx := context.Background()
	first, _, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(first) != MaxHeld {
		t.Fatalf("a holds %d, %v", len(first), err)
	}
	again, _, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(again) != MaxHeld || again[0].Token != first[0].Token {
		t.Fatalf("claiming again must return the held photos: %+v, %v", again, err)
	}
	var rated []int64
	for _, claim := range first {
		rated = append(rated, h.itemOf(t, claim.Token))
		if _, err := h.store.Submit(ctx, claim.Token, "a", score(6)); err != nil {
			t.Fatal(err)
		}
	}
	second, _, err := h.store.Claim(ctx, batch.ID, "b")
	if err != nil {
		t.Fatal(err)
	}
	for _, claim := range second {
		if !slices.Contains(rated, h.itemOf(t, claim.Token)) {
			t.Fatalf("b got a new photo while a's were not complete")
		}
	}
	// c finds a's photos taken by b's held places and gets new ones.
	third, _, err := h.store.Claim(ctx, batch.ID, "c")
	if err != nil {
		t.Fatal(err)
	}
	for _, claim := range third {
		if slices.Contains(rated, h.itemOf(t, claim.Token)) {
			t.Fatalf("c got a photo whose last place b holds")
		}
	}
}

func TestConcurrentRatersNeverGiveAPhotoMoreThanItsRaters(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 25, 3)
	var raters []string
	for i := range 8 {
		raters = append(raters, fmt.Sprintf("rater-%d", i))
	}
	h.raters(t, raters...)
	var wait sync.WaitGroup
	errs := make(chan error, len(raters))
	for i, rater := range raters {
		wait.Go(func() {
			for n := 0; ; n++ {
				claims, finished, err := h.store.Claim(context.Background(), batch.ID, rater)
				if err != nil {
					errs <- err
					return
				}
				if finished || len(claims) == 0 {
					return
				}
				submission := Submission{ID: fmt.Sprintf("concurrent-%d-%d", i, n), Kind: "score", Score: half(1 + n%10), ViewMilliseconds: 1}
				if _, err := h.store.Submit(context.Background(), claims[0].Token, rater, submission); err != nil {
					errs <- err
					return
				}
			}
		})
	}
	wait.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	var over, under, doubled int
	if err := h.store.db.QueryRow("SELECT count(*) FROM items WHERE anchor_score IS NULL AND covered > 3").Scan(&over); err != nil {
		t.Fatal(err)
	}
	if err := h.store.db.QueryRow("SELECT count(*) FROM items WHERE anchor_score IS NULL AND covered < 3").Scan(&under); err != nil {
		t.Fatal(err)
	}
	if err := h.store.db.QueryRow("SELECT count(*) FROM (SELECT 1 FROM ratings GROUP BY item_id, rater HAVING count(*) > 1)").Scan(&doubled); err != nil {
		t.Fatal(err)
	}
	if over != 0 || under != 0 || doubled != 0 {
		t.Fatalf("photos over %d, under %d, rated twice by one rater %d", over, under, doubled)
	}
}

func TestLeasesEndAndLateAnswersCountUnlessTheRaterAnsweredAgain(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 1, 1)
	h.raters(t, "a", "b")
	ctx := context.Background()
	held, _, _ := h.store.Claim(ctx, batch.ID, "a")
	if _, finished, _ := h.store.Claim(ctx, batch.ID, "b"); !finished {
		t.Fatal("b got the photo a holds")
	}
	h.clock.Advance(LeaseDuration + time.Second)
	taken, _, err := h.store.Claim(ctx, batch.ID, "b")
	if err != nil || len(taken) != 1 {
		t.Fatalf("b after a's lease: %+v, %v", taken, err)
	}
	if _, err := h.store.Submit(ctx, taken[0].Token, "b", score(4)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Submit(ctx, held[0].Token, "a", score(8)); err != nil {
		t.Fatalf("a's late answer: %v", err)
	}
	var covered int
	_ = h.store.db.QueryRow("SELECT covered FROM items").Scan(&covered)
	if covered != 2 {
		t.Fatalf("covered %d; a late answer is kept even past the batch's raters", covered)
	}

	h2 := newHarness(t)
	batch = h2.batchOf(t, 1, 2)
	h2.raters(t, "a")
	old, _, _ := h2.store.Claim(ctx, batch.ID, "a")
	h2.clock.Advance(LeaseDuration + time.Second)
	fresh, _, _ := h2.store.Claim(ctx, batch.ID, "a")
	if len(fresh) != 1 || fresh[0].Token == old[0].Token {
		t.Fatalf("a's photo did not come back after the lease: %+v", fresh)
	}
	if _, err := h2.store.Submit(ctx, fresh[0].Token, "a", score(5)); err != nil {
		t.Fatal(err)
	}
	if _, err := h2.store.Submit(ctx, old[0].Token, "a", score(5)); !errors.Is(err, ErrAlreadyRated) {
		t.Fatalf("second answer to the same photo: %v", err)
	}
}

func TestRetriesAreHarmlessAndOnlyTheLatestAnswerChanges(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 3, 1)
	h.raters(t, "a")
	ctx := context.Background()
	claims, _, _ := h.store.Claim(ctx, batch.ID, "a")
	first := score(3)
	for range 2 {
		result, err := h.store.Submit(ctx, claims[0].Token, "a", first)
		if err != nil || result.Rated != 1 {
			t.Fatalf("submit %+v, %v", result, err)
		}
	}
	if _, err := h.store.Submit(ctx, claims[1].Token, "a", first); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a submission id used for another photo: %v", err)
	}
	if _, err := h.store.Submit(ctx, claims[1].Token, "a", score(9)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", score(4)); !errors.Is(err, ErrLocked) {
		t.Fatalf("changing an answer that is not the latest: %v", err)
	}
	skip := Submission{ID: "change-latest-1", Kind: "skip", ViewMilliseconds: 100}
	if result, err := h.store.Submit(ctx, claims[1].Token, "a", skip); err != nil || result.Rated != 2 {
		t.Fatalf("changing the latest answer: %+v, %v", result, err)
	}
	var superseded, covered int
	_ = h.store.db.QueryRow("SELECT count(*) FROM ratings WHERE superseded_at IS NOT NULL").Scan(&superseded)
	_ = h.store.db.QueryRow("SELECT covered FROM items WHERE id = ?", h.itemOf(t, claims[1].Token)).Scan(&covered)
	if superseded != 1 || covered != 0 {
		t.Fatalf("superseded %d, covered %d after a score became a skip", superseded, covered)
	}
	for _, bad := range []Submission{
		{ID: "short", Kind: "score", Score: half(5)},
		{ID: "valid-id-1", Kind: "score", Score: half(11)},
		{ID: "valid-id-4", Kind: "score"},
		{ID: "valid-id-2", Kind: "skip", Score: half(3)},
		{ID: "valid-id-3", Kind: "love"},
	} {
		if _, err := h.store.Submit(ctx, claims[2].Token, "a", bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v accepted: %v", bad, err)
		}
	}
}

func TestRepeatsComeFromTheRatersOwnEarlierScoresAndDoNotCount(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, repeatAfter+5, 1)
	h.raters(t, "a")
	ctx := context.Background()
	scores := map[int64]int{}
	for i := range repeatAfter {
		claims, _, err := h.store.Claim(ctx, batch.ID, "a")
		if err != nil {
			t.Fatal(err)
		}
		scores[h.itemOf(t, claims[0].Token)] = 1 + i%10
		if _, err := h.store.Submit(ctx, claims[0].Token, "a", score(1+i%10)); err != nil {
			t.Fatal(err)
		}
	}
	// The rater still holds the two photos preloaded last; the next one
	// handed out is a repeat of an earlier score.
	h.setRandom(func() float64 { return 0 })
	claims, _, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(claims) != MaxHeld {
		t.Fatalf("claims %+v, %v", claims, err)
	}
	for _, claim := range claims[:2] {
		if _, earlier := scores[h.itemOf(t, claim.Token)]; earlier {
			t.Fatal("a preloaded photo is a repeat")
		}
		if _, err := h.store.Submit(ctx, claim.Token, "a", score(5)); err != nil {
			t.Fatal(err)
		}
	}
	repeat := claims[2]
	original, earlier := scores[h.itemOf(t, repeat.Token)]
	if !earlier {
		t.Fatal("the repeat is not one of the rater's earlier photos")
	}
	if _, err := h.store.Submit(ctx, repeat.Token, "a", score(original%10+1)); err != nil {
		t.Fatal(err)
	}
	stats, err := h.store.Stats(ctx, batch.ID)
	if err != nil || len(stats) != 1 {
		t.Fatalf("stats %+v, %v", stats, err)
	}
	want := math.Abs(float64(original%10+1-original)) / 2
	overall := stats[0].Dimensions[0]
	if stats[0].Repeats != 1 || overall.RepeatDifference == nil || *overall.RepeatDifference != want || stats[0].Scores != repeatAfter+2 {
		t.Fatalf("stats %+v", stats[0])
	}
	var covered int
	_ = h.store.db.QueryRow("SELECT covered FROM items WHERE id = ?", h.itemOf(t, repeat.Token)).Scan(&covered)
	if covered != 1 {
		t.Fatalf("a repeat counted towards the photo's raters: %d", covered)
	}
}

// The rater's list calls a batch finished when nothing is left to score in
// it: the photos the rater holds are still left.
func TestABatchIsNotFinishedWhileItsRaterHoldsPhotos(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 2, 1)
	h.raters(t, "a")
	ctx := context.Background()
	finished := func() bool {
		t.Helper()
		open, err := h.store.OpenBatches(ctx, "a")
		if err != nil || len(open) != 1 {
			t.Fatalf("open batches %+v, %v", open, err)
		}
		return open[0].Finished
	}
	claims, done, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(claims) != 2 || done {
		t.Fatalf("claims %+v, finished %v, %v", claims, done, err)
	}
	if finished() {
		t.Fatal("finished with both photos held and none scored")
	}
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", score(6)); err != nil {
		t.Fatal(err)
	}
	if finished() {
		t.Fatal("finished with a photo still held")
	}
	if _, err := h.store.Submit(ctx, claims[1].Token, "a", score(7)); err != nil {
		t.Fatal(err)
	}
	if !finished() {
		t.Fatal("not finished after the last photo")
	}
}

func TestOnlyChosenRatersRateAndClosedBatchesHandOutNothing(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 4, 1)
	ctx := context.Background()
	if _, _, err := h.store.Claim(ctx, batch.ID, "stranger"); !errors.Is(err, ErrNotRater) {
		t.Fatalf("claim by a non-rater: %v", err)
	}
	if _, err := h.store.OpenBatches(ctx, "stranger"); !errors.Is(err, ErrNotRater) {
		t.Fatalf("batches for a non-rater: %v", err)
	}
	h.raters(t, "a")
	held, _, _ := h.store.Claim(ctx, batch.ID, "a")
	closed := "closed"
	if _, err := h.store.UpdateBatch(ctx, batch.ID, BatchPatch{State: &closed}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Submit(ctx, held[0].Token, "a", score(2)); err != nil {
		t.Fatalf("a held photo is still answered after closing: %v", err)
	}
	claims, _, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(claims) != 2 {
		t.Fatalf("closing hands out nothing new: %+v, %v", claims, err)
	}
	if err := h.store.SetRater(ctx, "a", "user:admin", false); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", score(2)); !errors.Is(err, ErrNotRater) {
		t.Fatalf("a removed rater answered: %v", err)
	}
	if err := h.store.DeleteBatch(ctx, batch.ID); !errors.Is(err, ErrInUse) {
		t.Fatalf("deleting a rated batch: %v", err)
	}
}

func TestStatsCompareEachRaterWithTheOthers(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 30, 3)
	h.raters(t, "steady", "copy", "contrary")
	ctx := context.Background()
	// steady and copy agree; contrary answers unrelated to them.
	answers := map[string]func(int) int{
		"steady":   func(n int) int { return 1 + n%10 },
		"copy":     func(n int) int { return 1 + n%10 },
		"contrary": func(n int) int { return 1 + (n*7+n/10*3)%10 },
	}
	for rater, answer := range answers {
		for {
			claims, finished, err := h.store.Claim(ctx, batch.ID, rater)
			if err != nil {
				t.Fatal(err)
			}
			if finished {
				break
			}
			item := h.itemOf(t, claims[0].Token)
			if _, err := h.store.Submit(ctx, claims[0].Token, rater, score(answer(int(item)))); err != nil {
				t.Fatal(err)
			}
		}
	}
	stats, err := h.store.Stats(ctx, batch.ID)
	if err != nil {
		t.Fatal(err)
	}
	byRater := map[string]RaterStats{}
	for _, st := range stats {
		byRater[st.Rater] = st
	}
	steady, contrary := byRater["steady"].Dimensions[0], byRater["contrary"].Dimensions[0]
	if byRater["steady"].Scores != 30 || steady.AgreementPhotos != 30 || steady.Agreement == nil || contrary.Agreement == nil {
		t.Fatalf("stats %+v", stats)
	}
	if *steady.Agreement <= *contrary.Agreement {
		t.Fatalf("agreement steady %.2f, contrary %.2f", *steady.Agreement, *contrary.Agreement)
	}
	if byRater["steady"].MedianViewMilliseconds != 2500 || byRater["steady"].FastShare != 0 || steady.LongestRun < 1 {
		t.Fatalf("steady %+v", byRater["steady"])
	}
}

// withScores answers the first dimension with value, 1 to 10, and the others
// with the half points in scores.
func withScores(value int, scores map[string]int) Submission {
	submission := score(value)
	submission.Scores = scores
	return submission
}

func TestBatchesScoreTheirDimensionsInTheChosenOrderAndFixThemAtTheFirstAnswer(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	nine := []string{Overall, "composition", "light_color", Sharpness, "narrative", "preference", "custom_1", "custom_2", "custom_3"}
	for _, bad := range [][]string{nil, {"colour"}, {Overall, Overall}, nine} {
		if _, err := h.store.CreateBatch(ctx, "user:admin", BatchInput{Name: "坏", Source: "坏", Required: 1, Dimensions: bad}); !errors.Is(err, ErrInvalid) {
			t.Errorf("dimensions %v accepted: %v", bad, err)
		}
	}
	// Sharpness first: ratings keep it in their score, overall among the others.
	batch := h.batchOf(t, 3, 1, Sharpness, Overall, "composition")
	if !slices.Equal(batch.Dimensions, []string{Sharpness, Overall, "composition"}) {
		t.Fatalf("dimensions %v are not in the chosen order", batch.Dimensions)
	}
	single := h.batchOf(t, 2, 1, "composition")
	h.raters(t, "a")
	open, err := h.store.OpenBatches(ctx, "a")
	if err != nil || len(open) != 2 || !slices.Contains(open[0].Dimensions, Sharpness) && !slices.Contains(open[1].Dimensions, Sharpness) {
		t.Fatalf("the rater's batches %+v, %v", open, err)
	}
	claims, _, _ := h.store.Claim(ctx, batch.ID, "a")
	for _, bad := range []Submission{
		score(5),
		withScores(5, map[string]int{Overall: 200}),
		withScores(5, map[string]int{Overall: 200, "composition": 300, Sharpness: 100}),
		withScores(5, map[string]int{Overall: 200, "narrative": 300}),
		withScores(5, map[string]int{Overall: 200, "composition": 501}),
		{ID: "skip-with-scores", Kind: "skip", Scores: map[string]int{Overall: 200}},
	} {
		if _, err := h.store.Submit(ctx, claims[0].Token, "a", bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v accepted: %v", bad, err)
		}
	}
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", withScores(6, map[string]int{Overall: 220, "composition": 410})); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Submit(ctx, claims[1].Token, "a", Submission{ID: "skip-plain-0001", Kind: "skip"}); err != nil {
		t.Fatalf("a skip needs no scores: %v", err)
	}
	recent, err := h.store.RecentScores(ctx, batch.ID, "a")
	if err != nil || len(recent) != 1 || recent[0].Score != 300 || !maps.Equal(recent[0].Scores, map[string]int{Overall: 220, "composition": 410}) {
		t.Fatalf("recent %+v, %v", recent, err)
	}
	stats, err := h.store.Stats(ctx, batch.ID)
	if err != nil || len(stats) != 1 || len(stats[0].Dimensions) != 3 {
		t.Fatalf("stats %+v, %v", stats, err)
	}
	if d := stats[0].Dimensions; d[0].Dimension != Sharpness || d[0].Mean != 3 || d[1].Dimension != Overall || d[1].Mean != 2.2 || d[2].Mean != 4.1 {
		t.Fatalf("dimension stats %+v", d)
	}
	name := "改名"
	if _, err := h.store.UpdateBatch(ctx, batch.ID, BatchPatch{Name: &name, Dimensions: []string{Sharpness, Overall, "composition"}}); err != nil {
		t.Fatalf("renaming with the same dimensions: %v", err)
	}
	for _, other := range [][]string{{Overall, Sharpness, "composition"}, {Sharpness}} {
		if _, err := h.store.UpdateBatch(ctx, batch.ID, BatchPatch{Dimensions: other}); !errors.Is(err, ErrInUse) {
			t.Fatalf("changing the dimensions of an answered batch to %v: %v", other, err)
		}
	}
	if _, err := h.store.UpdateBatch(ctx, single.ID, BatchPatch{Dimensions: []string{}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("leaving a batch without dimensions: %v", err)
	}
	changed, err := h.store.UpdateBatch(ctx, single.ID, BatchPatch{Dimensions: []string{"preference", Overall}})
	if err != nil || !slices.Equal(changed.Dimensions, []string{"preference", Overall}) || changed.Answers != 0 {
		t.Fatalf("changing the dimensions before any answer: %+v, %v", changed, err)
	}
}

func TestCustomDimensionsAreNamedOnceAndExportedWithTheirDescription(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	for _, bad := range []struct{ name, description string }{
		{"", ""}, {"   ", ""}, {"九个字的打分项名称", ""}, {"换\n行", ""}, {"色彩", strings.Repeat("长", 41)},
	} {
		if _, err := h.store.CreateDimension(ctx, "user:admin", bad.name, bad.description); !errors.Is(err, ErrInvalid) {
			t.Errorf("dimension %q, %q accepted: %v", bad.name, bad.description, err)
		}
	}
	harmony, err := h.store.CreateDimension(ctx, "user:admin", " 色彩和谐 ", " 颜色是否协调 ")
	if err != nil || harmony != (Dimension{ID: "custom_1", Name: "色彩和谐", Description: "颜色是否协调", Custom: true}) {
		t.Fatalf("made %+v, %v", harmony, err)
	}
	// 总分 is what overall was called before.
	for _, taken := range []string{"色彩和谐", "构图", "总分"} {
		if _, err := h.store.CreateDimension(ctx, "user:admin", taken, ""); !errors.Is(err, ErrNameTaken) {
			t.Errorf("%s again: %v", taken, err)
		}
	}
	reflection, err := h.store.CreateDimension(ctx, "user:admin", "水面倒影", "")
	if err != nil || reflection.ID != "custom_2" {
		t.Fatalf("made %+v, %v", reflection, err)
	}
	catalogue, err := h.store.Catalogue(ctx)
	if err != nil || len(catalogue) != len(BuiltIn)+2 || catalogue[len(BuiltIn)] != harmony || catalogue[len(BuiltIn)+1] != reflection {
		t.Fatalf("catalogue %+v, %v", catalogue, err)
	}

	batch := h.batchOf(t, 2, 1, harmony.ID, "composition")
	h.raters(t, "a")
	claims, _, _ := h.store.Claim(ctx, batch.ID, "a")
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", withScores(4, map[string]int{"composition": 150})); err != nil {
		t.Fatal(err)
	}
	manifest, table := exported(t, h, batch.ID, ExportOptions{Fields: []string{"composition", harmony.ID}})
	records, err := csv.NewReader(bytes.NewReader(bytes.TrimPrefix(table, []byte("\xef\xbb\xbf")))).ReadAll()
	if err != nil || len(records) != 2 {
		t.Fatalf("records %q, %v", records, err)
	}
	if header := []string{"image_id", "image_path", "rater", "custom_1", "composition"}; !slices.Equal(records[0], header) || records[1][3] != "2.00" || records[1][4] != "1.50" {
		t.Fatalf("export %q", records)
	}
	if d := manifest.Batch.Dimensions[0]; d != (exportDimension{ID: "custom_1", Name: "色彩和谐", Description: "颜色是否协调"}) ||
		manifest.Columns[3].Name != "色彩和谐" || !strings.HasPrefix(manifest.Columns[3].Description, "颜色是否协调。") {
		t.Fatalf("manifest %+v", manifest)
	}
	if err := h.store.Export(ctx, batch.ID, ExportOptions{Fields: []string{Overall}}, io.Discard, nil, "test"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("exporting overall of a batch without it: %v", err)
	}
}

func TestScalesTakeTheirOwnScores(t *testing.T) {
	for _, c := range []struct {
		scale     Scale
		fits, not []int
	}{
		{Hundredths, []int{0, 347, 500}, nil},
		{Tenths, []int{0, 350, 500}, []int{347, 5}},
		{Whole, []int{0, 300, 500}, []int{350, 50}},
		{Three, []int{100, 300, 500}, []int{0, 200, 400, 350}},
		{Five, []int{100, 200, 300, 400, 500}, []int{0, 50, 250, 350}},
	} {
		for _, score := range c.fits {
			if !c.scale.fits(score) {
				t.Errorf("%s refuses %d", c.scale, score)
			}
		}
		for _, score := range c.not {
			if c.scale.fits(score) {
				t.Errorf("%s takes %d", c.scale, score)
			}
		}
	}
	// Levels name 情绪 from calm to intense, the rest from poor to good.
	if got := Five.describe(Emotion); got != "五档：1 很平静，2 安静，3 中间，4 有张力，5 激烈" {
		t.Errorf("情绪 on five levels: %s", got)
	}
	if got := Five.describe("custom_1"); got != "五档：1 很差，2 较差，3 一般，4 好，5 很好" {
		t.Errorf("a custom 打分项 on five levels: %s", got)
	}
	if got := Three.describe(Emotion); got != "三档：1 平静，3 中间，5 激烈" {
		t.Errorf("情绪 on three levels: %s", got)
	}
	if got := Three.describe(Overall); got != "三档：1 差，3 中，5 好" {
		t.Errorf("总体 on three levels: %s", got)
	}
	// A number line has 情绪 from 1.
	if got := Hundredths.describe(Emotion); got != "1 到 5，两位小数：1 平静，5 激烈" {
		t.Errorf("情绪 on the number line: %s", got)
	}
	if got := Whole.describe(Overall); got != "0 到 5 的整数" {
		t.Errorf("总体 on whole points: %s", got)
	}
}

func TestEmotionStartsAtOneOnTheNumberLineToo(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	first := h.batchOf(t, 1, 1, Emotion)
	later := h.batchOf(t, 2, 1, Overall, Emotion)
	h.raters(t, "a")
	firstClaims, _, _ := h.store.Claim(ctx, first.ID, "a")
	laterClaims, _, _ := h.store.Claim(ctx, later.ID, "a")
	// score(1) is 0.50 and score(2) 1.00; Scores are in hundredths.
	if _, err := h.store.Submit(ctx, firstClaims[0].Token, "a", score(1)); !errors.Is(err, ErrInvalid) {
		t.Errorf("情绪 0.50 first: %v", err)
	}
	if _, err := h.store.Submit(ctx, laterClaims[0].Token, "a", withScores(6, map[string]int{Emotion: 99})); !errors.Is(err, ErrInvalid) {
		t.Errorf("情绪 0.99 after 总体: %v", err)
	}
	if _, err := h.store.Submit(ctx, firstClaims[0].Token, "a", score(2)); err != nil {
		t.Fatalf("情绪 1.00 first: %v", err)
	}
	// 总体 still starts at 0.
	if _, err := h.store.Submit(ctx, laterClaims[0].Token, "a", withScores(0, map[string]int{Emotion: 100})); err != nil {
		t.Fatalf("总体 0 with 情绪 1.00: %v", err)
	}
}

func TestTheHandbooksDimensionsComeFirst(t *testing.T) {
	ids := make([]string, len(BuiltIn))
	for i, dimension := range BuiltIn {
		ids[i] = dimension.ID
		if i < 7 && dimension.Description == "" {
			t.Errorf("%s has no description", dimension.ID)
		}
	}
	want := []string{"composition", "light_color", "narrative", "subject", Overall, "quality", Emotion, Sharpness, "preference"}
	if !slices.Equal(ids, want) || BuiltIn[4].Name != "总体" {
		t.Fatalf("built-in %v, %s fifth", ids, BuiltIn[4].Name)
	}
}

func TestAVersionFiveDatabaseKeepsItsCustomNamesUniqueWithTheHandbooksNewNames(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlitedb.Open(filepath.Join(dir, "scoring.db"), sqlitedb.Options{Durable: true})
	if err != nil {
		t.Fatal(err)
	}
	const at = "2026-11-24T09:00:00.000000000Z"
	statements := []string{schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, "PRAGMA user_version = 5"}
	for number, name := range []string{"主体", "叙事性", "叙事性（自定义）", "光影", "色彩"} {
		statements = append(statements, fmt.Sprintf(`INSERT INTO custom_dimensions (id, number, name, description, created_by, created_at)
			VALUES ('custom_%d', %d, '%s', '', 'user:admin', '%s')`, number+1, number+1, name, at))
	}
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	_ = db.Close()
	photos := t.TempDir()
	store, err := Open(dir, Options{PhotosDir: photos, Photos: filesystem.NewRootFileSystem(photos, false)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	catalogue, err := store.Catalogue(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, dimension := range catalogue[len(BuiltIn):] {
		names = append(names, dimension.ID+" "+dimension.Name)
	}
	want := []string{"custom_1 主体（自定义）", "custom_2 叙事性（custom_2）", "custom_3 叙事性（自定义）", "custom_4 光影（自定义）", "custom_5 色彩"}
	if !slices.Equal(names, want) {
		t.Fatalf("custom 打分项 %q", names)
	}
	// The names the built-in ones had are not for a new custom one.
	for _, former := range []string{"光影色彩", "叙事意境"} {
		if _, err := store.CreateDimension(context.Background(), "user:admin", former, ""); !errors.Is(err, ErrNameTaken) {
			t.Errorf("a custom 打分项 named %s", former)
		}
	}
}

func TestBatchesScoreOnTheirScaleFixedByTheFirstAnswer(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	for _, bad := range []BatchInput{{Scale: "stars"}, {Scale: Whole, HideDecimals: true}, {Scale: Three, HideDecimals: true}, {Scale: Five, HideDecimals: true}} {
		bad.Name, bad.Source, bad.Required, bad.Dimensions = "坏", "坏", 1, []string{Overall}
		if _, err := h.store.CreateBatch(ctx, "user:admin", bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%q hiding decimals %v accepted: %v", bad.Scale, bad.HideDecimals, err)
		}
	}
	batch := h.batchOf(t, 3, 1, Overall, "composition")
	if batch.Scale != Hundredths || batch.HideDecimals {
		t.Fatalf("a new batch is on %q, hiding %v", batch.Scale, batch.HideDecimals)
	}
	tenths, three, whole, hide := Tenths, Three, Whole, true
	batch, err := h.store.UpdateBatch(ctx, batch.ID, BatchPatch{Scale: &tenths, HideDecimals: &hide})
	if err != nil || batch.Scale != Tenths || !batch.HideDecimals {
		t.Fatalf("on tenths, hidden: %+v, %v", batch, err)
	}
	// Three levels have no decimals to hide.
	batch, err = h.store.UpdateBatch(ctx, batch.ID, BatchPatch{Scale: &three})
	if err != nil || batch.Scale != Three || batch.HideDecimals {
		t.Fatalf("on three levels: %+v, %v", batch, err)
	}
	h.raters(t, "a")
	open, err := h.store.OpenBatches(ctx, "a")
	if err != nil || len(open) != 1 || open[0].Scale != Three || open[0].HideDecimals {
		t.Fatalf("the rater's batches %+v, %v", open, err)
	}
	claims, _, _ := h.store.Claim(ctx, batch.ID, "a")
	// score(6) is 3.00, 中; 2.00 and 2.50 are no level.
	for _, off := range []Submission{withScores(6, map[string]int{"composition": 200}), withScores(5, map[string]int{"composition": 100})} {
		if _, err := h.store.Submit(ctx, claims[0].Token, "a", off); !errors.Is(err, ErrInvalid) {
			t.Errorf("%d and %v accepted on three levels: %v", *off.Score, off.Scores, err)
		}
	}
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", withScores(6, map[string]int{"composition": 500})); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.UpdateBatch(ctx, batch.ID, BatchPatch{Scale: &whole}); !errors.Is(err, ErrInUse) {
		t.Fatalf("changing the scale after an answer: %v", err)
	}
	if _, err := h.store.UpdateBatch(ctx, batch.ID, BatchPatch{Scale: &three}); err != nil {
		t.Fatalf("the same scale again: %v", err)
	}
	manifest, table := exported(t, h, batch.ID, ExportOptions{Fields: []string{Overall, "composition"}})
	records, err := csv.NewReader(bytes.NewReader(bytes.TrimPrefix(table, []byte("\xef\xbb\xbf")))).ReadAll()
	if err != nil || len(records) != 2 || records[1][3] != "3" || records[1][4] != "5" {
		t.Fatalf("records %q, %v", records, err)
	}
	if manifest.Batch.Scale != Three || manifest.Batch.HideDecimals || !strings.HasSuffix(manifest.Columns[3].Description, "三档：1 差，3 中，5 好；跳过和标记没有分数") {
		t.Fatalf("manifest %+v", manifest)
	}
}

func TestAVersionTwoDatabaseKeepsItsScores(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlitedb.Open(filepath.Join(dir, "scoring.db"), sqlitedb.Options{Durable: true})
	if err != nil {
		t.Fatal(err)
	}
	const at = "2026-11-13T09:00:00.000000000Z"
	sha := strings.Repeat("a", 64)
	for _, statement := range []string{schemaV1, schemaV2, "PRAGMA user_version = 2",
		`INSERT INTO batches (id, name, source, required, rubric, dimensions, state, created_by, created_at)
		VALUES ('b1', '第二版', '旧', 1, '', 'overall,composition', 'open', 'user:admin', '` + at + `')`,
		`INSERT INTO contents (sha256, width, height, preview_width, preview_height) VALUES ('` + sha + `', 3000, 2000, 2048, 1365)`,
		`INSERT INTO items (id, batch_id, sha256, covered, shuffle) VALUES (1, 'b1', '` + sha + `', 1, 7)`,
		`INSERT INTO claims (token, item_id, batch_id, rater, issued_at, expires_at, submitted) VALUES ('t1', 1, 'b1', 'a', '` + at + `', '` + at + `', 1)`,
		`INSERT INTO ratings (id, claim_token, submission, item_id, batch_id, rater, kind, score, view_ms, created_at)
		VALUES (1, 't1', 'old-000001', 1, 'b1', 'a', 'score', 320, 1000, '` + at + `')`,
		`INSERT INTO rating_scores (rating_id, dimension, score) VALUES (1, 'composition', 280)`} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	_ = db.Close()
	photos := t.TempDir()
	store, err := Open(dir, Options{PhotosDir: photos, Photos: filesystem.NewRootFileSystem(photos, false), Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	stats, err := store.Stats(context.Background(), "b1")
	if err != nil || len(stats) != 1 || stats[0].Dimensions[0].Mean != 3.2 || stats[0].Dimensions[1].Mean != 2.8 {
		t.Fatalf("stats %+v, %v", stats, err)
	}
	// Overall may now be among the scores after the first.
	if _, err := store.db.Exec("INSERT INTO rating_scores (rating_id, dimension, score) VALUES (1, 'overall', 100)"); err != nil {
		t.Fatalf("overall after the first: %v", err)
	}
	// Every earlier batch was scored on the number line with two decimals.
	if batch, err := store.Batch(context.Background(), "b1"); err != nil || batch.Scale != Hundredths || batch.HideDecimals {
		t.Fatalf("an earlier batch is on %q, hiding %v: %v", batch.Scale, batch.HideDecimals, err)
	}
	if _, err := store.db.Exec("UPDATE batches SET hide_decimals = 1, scale = 'three'"); err == nil {
		t.Fatal("three levels with their decimals hidden")
	}
	// Version 5 rebuilt batches for five levels and kept its photos and scores,
	// overall now being the 1 added above.
	if _, err := store.db.Exec("UPDATE batches SET scale = 'five'"); err != nil {
		t.Fatalf("five levels: %v", err)
	}
	if rebuilt, err := store.Stats(context.Background(), "b1"); err != nil || len(rebuilt) != 1 || rebuilt[0].Dimensions[0].Mean != 1 || rebuilt[0].Dimensions[1].Mean != 2.8 {
		t.Fatalf("after the rebuild %+v, %v", rebuilt, err)
	}
	var version int
	if err := store.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != len(schema.Steps) {
		t.Fatalf("version %d, %v", version, err)
	}
}

func TestAVersionFourDatabaseIsCopiedAndKeepsItsCustomNamesUnique(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlitedb.Open(filepath.Join(dir, "scoring.db"), sqlitedb.Options{Durable: true})
	if err != nil {
		t.Fatal(err)
	}
	const at = "2026-11-17T09:00:00.000000000Z"
	statements := []string{schemaV1, schemaV2, schemaV3, schemaV4, "PRAGMA user_version = 4"}
	for number, name := range []string{"画质", "情绪", "情绪（自定义）", "色彩"} {
		statements = append(statements, fmt.Sprintf(`INSERT INTO custom_dimensions (id, number, name, description, created_by, created_at)
			VALUES ('custom_%d', %d, '%s', '', 'user:admin', '%s')`, number+1, number+1, name, at))
	}
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	_ = db.Close()
	photos := t.TempDir()
	now := func() time.Time { return time.Date(2026, 11, 24, 9, 0, 0, 0, time.UTC) }
	room := false
	options := Options{
		PhotosDir: photos, Photos: filesystem.NewRootFileSystem(photos, false), Now: now,
		Admits: func(path string, incoming int64) (bool, error) {
			if path != dir || incoming <= 0 {
				t.Fatalf("unexpected backup budget for %q: %d bytes", path, incoming)
			}
			return room, nil
		},
	}
	if _, err := Open(dir, options); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("upgrade without space for a backup: %v", err)
	}
	if entries, err := os.ReadDir(filepath.Join(dir, "backups")); err != nil || len(entries) != 0 {
		t.Fatalf("backups after refused upgrade: %v, %v", entries, err)
	}
	room = true
	store, err := Open(dir, options)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	// The custom ones named like a new built-in one keep their IDs under new
	// names, by their ID when the first choice is taken.
	catalogue, err := store.Catalogue(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, dimension := range catalogue[len(BuiltIn):] {
		names = append(names, dimension.ID+" "+dimension.Name)
	}
	if want := []string{"custom_1 画质（自定义）", "custom_2 情绪（custom_2）", "custom_3 情绪（自定义）", "custom_4 色彩"}; !slices.Equal(names, want) {
		t.Fatalf("custom 打分项 %q", names)
	}
	// The database as it was is copied first, for going back to a build of
	// version 4, which refuses a newer one.
	copied, err := sqlitedb.Open(filepath.Join(dir, "backups", "scoring-2026-11-24-v4.db"), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = copied.Close() }()
	var version int
	var name string
	if err := copied.QueryRow("SELECT name FROM custom_dimensions WHERE id = 'custom_1'").Scan(&name); err != nil || name != "画质" {
		t.Fatalf("the copy's custom_1 %q, %v", name, err)
	}
	if err := copied.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 4 {
		t.Fatalf("the copy's version %d, %v", version, err)
	}
}

func TestAVersionOneDatabaseScoresOverallAlone(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlitedb.Open(filepath.Join(dir, "scoring.db"), sqlitedb.Options{Durable: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{schemaV1, "PRAGMA user_version = 1",
		`INSERT INTO batches (id, name, source, required, rubric, state, created_by, created_at)
		VALUES ('b1', '旧批次', '旧', 3, '', 'open', 'user:admin', '2026-11-12T09:00:00.000000000Z')`} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	_ = db.Close()
	photos := t.TempDir()
	store, err := Open(dir, Options{PhotosDir: photos, Photos: filesystem.NewRootFileSystem(photos, false), Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	batch, err := store.Batch(context.Background(), "b1")
	if err != nil || !slices.Equal(batch.Dimensions, []string{Overall}) {
		t.Fatalf("the old batch %+v, %v", batch, err)
	}
	var version int
	if err := store.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != len(schema.Steps) {
		t.Fatalf("version %d, %v", version, err)
	}
}

func TestImportTakesPhotosOfAnySize(t *testing.T) {
	h := newHarness(t)
	source := filepath.Join(h.photos, "大小")
	write(t, filepath.Join(source, "横.jpg"), jpegPicture(t, 120, 80, 1))
	write(t, filepath.Join(source, "小.png"), picture(t, 1, 1, 2, png.Encode))
	batch, err := h.store.CreateBatch(context.Background(), "user:admin", BatchInput{Name: "大小", Source: "大小", Required: 1, Dimensions: []string{Overall}})
	if err != nil {
		t.Fatal(err)
	}
	h.importAll(t)
	batch, err = h.store.Batch(context.Background(), batch.ID)
	if err != nil || batch.Photos != 2 || len(batch.SkippedBy) != 0 {
		t.Fatalf("batch %+v, %v", batch, err)
	}
	previews, _ := filepath.Glob(filepath.Join(h.store.dir, "previews", "*", "*.jpg"))
	if len(previews) != 2 {
		t.Fatalf("previews %v", previews)
	}
}

// exported unpacks an export.
func exported(t *testing.T, h *harness, batchID string, options ExportOptions) (exportManifest, []byte) {
	t.Helper()
	var buffer bytes.Buffer
	people := map[string]Person{"a": {Username: "alice", Nickname: "小艾"}}
	if err := h.store.Export(context.Background(), batchID, options, &buffer, people, "test"); err != nil {
		t.Fatal(err)
	}
	archive, err := zip.NewReader(bytes.NewReader(buffer.Bytes()), int64(buffer.Len()))
	if err != nil {
		t.Fatal(err)
	}
	contents := map[string][]byte{}
	for _, file := range archive.File {
		reader, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		contents[file.Name], _ = io.ReadAll(reader)
		_ = reader.Close()
	}
	var manifest exportManifest
	if err := json.Unmarshal(contents["manifest.json"], &manifest); err != nil {
		t.Fatal(err)
	}
	table := contents[manifest.File.Name]
	sum := sha256.Sum256(table)
	if manifest.Format != ExportFormat || len(contents) != 2 || hex.EncodeToString(sum[:]) != manifest.File.SHA256 {
		t.Fatalf("manifest %+v does not check its table", manifest)
	}
	return manifest, table
}

func TestExportHasARowPerAnswerWithTheChosenColumns(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 3, 1, Overall, "composition")
	h.raters(t, "a")
	ctx := context.Background()
	claims, _, _ := h.store.Claim(ctx, batch.ID, "a")
	first := withScores(3, map[string]int{"composition": 210})
	first.ViewMilliseconds = 4000
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", first); err != nil {
		t.Fatal(err)
	}
	// Changed: the current answer spent its own time and the first one's.
	again := withScores(7, map[string]int{"composition": 260})
	again.ViewMilliseconds = 1250
	if _, err := h.store.Submit(ctx, claims[0].Token, "a", again); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Submit(ctx, claims[1].Token, "a", Submission{ID: "export-skip-01", Kind: "flag", ViewMilliseconds: 800}); err != nil {
		t.Fatal(err)
	}
	summary, err := h.store.ExportSummary(ctx, batch.ID)
	if err != nil || summary != (ExportSummary{Scores: 1, Skips: 1, Superseded: 1}) {
		t.Fatalf("summary %+v, %v", summary, err)
	}

	manifest, table := exported(t, h, batch.ID, ExportOptions{Fields: []string{"duration", "composition", "nickname", Overall}})
	if !bytes.HasPrefix(table, []byte("\xef\xbb\xbf")) || manifest.File.Name != "ratings.csv" || manifest.Rows.Count != 1 {
		t.Fatalf("csv %q, manifest %+v", table, manifest)
	}
	records, err := csv.NewReader(bytes.NewReader(bytes.TrimPrefix(table, []byte("\xef\xbb\xbf")))).ReadAll()
	if err != nil || len(records) != 2 {
		t.Fatalf("records %q, %v", records, err)
	}
	header := []string{"image_id", "image_path", "rater", "nickname", Overall, "composition", "duration_s"}
	if !slices.Equal(records[0], header) {
		t.Fatalf("header %q, want %q", records[0], header)
	}
	if row := records[1]; len(row[0]) != 64 || !strings.HasSuffix(row[1], ".png") || row[2] != "alice" || row[3] != "小艾" ||
		row[4] != "3.50" || row[5] != "2.60" || row[6] != "5.25" {
		t.Fatalf("row %q", row)
	}
	if len(manifest.Columns) != len(header) || manifest.Columns[6].Name != "单图耗时" || manifest.Batch.Dimensions[1].Name != "构图" {
		t.Fatalf("manifest %+v", manifest)
	}

	manifest, table = exported(t, h, batch.ID, ExportOptions{Format: "jsonl", Fields: []string{"kind", "links"}, Include: []string{"superseded", "skips"}})
	lines := strings.Split(strings.TrimSpace(string(table)), "\n")
	if manifest.Rows.Count != 3 || len(lines) != 3 || !slices.Equal(manifest.Rows.Include, []string{"skips", "superseded"}) {
		t.Fatalf("rows %+v: %s", manifest.Rows, table)
	}
	if !strings.HasPrefix(lines[0], `{"image_id":"`) || !strings.Contains(lines[0], `"image_path":["`) ||
		!strings.Contains(lines[0], `"kind":"score","repeat":false,"superseded":true,"rating_id":1,"replaces":null`) ||
		!strings.Contains(lines[1], `"superseded":false,"rating_id":2,"replaces":1`) || !strings.Contains(lines[2], `"kind":"flag"`) {
		t.Fatalf("jsonl %s", table)
	}

	for _, bad := range []ExportOptions{{Format: "xml"}, {Fields: []string{Sharpness}}, {Fields: []string{"colour"}}, {Include: []string{"everything"}}} {
		if err := h.store.Export(ctx, batch.ID, bad, io.Discard, nil, "test"); !errors.Is(err, ErrInvalid) {
			t.Errorf("export %+v: %v", bad, err)
		}
	}
}

func TestTheFullViewIsTheOriginalWithoutMetadataForTheRaterAlone(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	write(t, filepath.Join(h.photos, "清晰", "a.jpg"), jpegPicture(t, 300, 200, 1))
	write(t, filepath.Join(h.photos, "清晰", "b.jpg"), jpegPicture(t, 200, 300, 2))
	sharp, err := h.store.CreateBatch(ctx, "user:admin", BatchInput{Name: "清晰", Source: "清晰", Required: 1, Dimensions: []string{Overall, Sharpness}})
	if err != nil {
		t.Fatal(err)
	}
	plain := h.batchOf(t, 1, 1)
	h.importAll(t)
	h.raters(t, "a", "b")
	claims, _, err := h.store.Claim(ctx, sharp.ID, "a")
	if err != nil || len(claims) != 2 {
		t.Fatalf("claims %+v, %v", claims, err)
	}
	view, err := h.store.ClaimFull(ctx, claims[0].Token, "a")
	if err != nil || view.Orientation != 1 {
		t.Fatalf("full view %+v, %v", view, err)
	}
	data, err := os.ReadFile(view.Name)
	if err != nil {
		t.Fatal(err)
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || format != "jpeg" || config.Width*config.Height != 300*200 || bytes.Contains(data, []byte("Exif")) {
		t.Fatalf("full view %s %+v, %v", format, config, err)
	}
	if again, err := h.store.ClaimFull(ctx, claims[0].Token, "a"); err != nil || again != view {
		t.Fatalf("the second look is not the cached render: %+v, %v", again, err)
	}
	if _, err := h.store.ClaimFull(ctx, claims[0].Token, "b"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("b looked at a's photo: %v", err)
	}
	// Every batch has the 100% view, not only one that scores sharpness.
	other, _, _ := h.store.Claim(ctx, plain.ID, "a")
	if _, err := h.store.ClaimFull(ctx, other[0].Token, "a"); err != nil {
		t.Fatalf("a batch of overall alone: %v", err)
	}
	// The other photo's original changed after the import.
	var path string
	if err := h.store.db.QueryRow("SELECT path FROM item_paths WHERE item_id = ?", h.itemOf(t, claims[1].Token)).Scan(&path); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(h.photos, "清晰", path), jpegPicture(t, 200, 300, 9))
	if _, err := h.store.ClaimFull(ctx, claims[1].Token, "a"); !errors.Is(err, ErrOriginalChanged) {
		t.Fatalf("a changed original: %v", err)
	}
}

func TestBackupsAreDailyAndKeepTheLatestFourteen(t *testing.T) {
	h := newHarness(t)
	for range 20 {
		if err := h.store.BackupIfDue(context.Background()); err != nil {
			t.Fatal(err)
		}
		if err := h.store.BackupIfDue(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.clock.Advance(24 * time.Hour)
	}
	entries, err := os.ReadDir(filepath.Join(h.store.dir, "backups"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != backupsKept || entries[0].Name() != "scoring-2026-11-18.db" {
		t.Fatalf("backups %d, first %s", len(entries), entries[0].Name())
	}
}

// Close ends the background work Start began and returns only once it has
// ended. A backup still copying after Close wrote into the store while its
// owner removed it (TestWithoutTheScoringFolderTheSourcesSayItIsMissing,
// 2026-12-02).
func TestCloseStopsTheBackgroundWorkAndWaitsForIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		photos := t.TempDir()
		var first sync.Once
		copying, release := make(chan struct{}), make(chan struct{})
		store, err := Open(t.TempDir(), Options{
			PhotosDir: photos, Photos: filesystem.NewRootFileSystem(photos, false),
			// The first space check is the backup's, which Start begins at
			// once; the store has no batch to import.
			Admits: func(string, int64) (bool, error) {
				first.Do(func() { close(copying) })
				<-release
				return true, nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		// The context never ends: Close alone stops the work.
		store.Start(context.Background())
		<-copying
		closed := make(chan error, 1)
		go func() { closed <- store.Close() }()
		synctest.Wait()
		select {
		case err := <-closed:
			t.Fatalf("Close returned during the backup: %v", err)
		default:
		}
		close(release)
		// The bubble's clock moves only while every goroutine in it waits,
		// so the hour passes only when Close never returns.
		select {
		case err := <-closed:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(time.Hour):
			t.Fatal("Close did not stop the background work")
		}
	})
}

func TestOnlyAnUnratedBatchIsDeletedAndItsPreviewsGo(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, 2, 1)
	previews, _ := filepath.Glob(filepath.Join(h.store.dir, "previews", "*", "*.jpg"))
	if len(previews) != 2 {
		t.Fatalf("previews %v", previews)
	}
	if err := h.store.DeleteBatch(context.Background(), batch.ID); err != nil {
		t.Fatal(err)
	}
	previews, _ = filepath.Glob(filepath.Join(h.store.dir, "previews", "*", "*.jpg"))
	if len(previews) != 0 {
		t.Fatalf("previews left %v", previews)
	}
	if _, err := h.store.Batch(context.Background(), batch.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted batch: %v", err)
	}
}

func TestTheRulerShowsTheRatersLatestTwelveScoresWithSmallThumbnails(t *testing.T) {
	h := newHarness(t)
	batch := h.batchOf(t, Recent+3, 1)
	h.raters(t, "a", "b")
	ctx := context.Background()
	var tokens []string
	for i := range Recent + 2 {
		claims, _, err := h.store.Claim(ctx, batch.ID, "a")
		if err != nil {
			t.Fatal(err)
		}
		submission := score(1 + i%10)
		if i == 4 {
			submission = Submission{ID: "recent-skip-0001", Kind: "skip", ViewMilliseconds: 10}
		}
		if _, err := h.store.Submit(ctx, claims[0].Token, "a", submission); err != nil {
			t.Fatal(err)
		}
		if submission.Kind == "score" {
			tokens = append(tokens, claims[0].Token)
		}
	}
	recent, err := h.store.RecentScores(ctx, batch.ID, "a")
	if err != nil || len(recent) != Recent {
		t.Fatalf("recent %d, %v", len(recent), err)
	}
	if recent[len(recent)-1].Token != tokens[len(tokens)-1] || recent[0].Token != tokens[len(tokens)-Recent] {
		t.Fatal("the ruler does not hold the latest scores, oldest first")
	}
	if recent[len(recent)-1].Score != 13%10*50+50 || recent[0].Width != 16 || recent[0].Height != 12 {
		t.Fatalf("latest %+v, first %+v", recent[len(recent)-1], recent[0])
	}
	if others, err := h.store.RecentScores(ctx, batch.ID, "b"); err != nil || len(others) != 0 {
		t.Fatalf("b sees %d of a's scores, %v", len(others), err)
	}
	name, err := h.store.ClaimThumbnail(ctx, recent[0].Token, "a")
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if config, format, err := image.DecodeConfig(bytes.NewReader(data)); err != nil || format != "jpeg" || config.Width > ThumbnailEdge {
		t.Fatalf("thumbnail %s %+v, %v", format, config, err)
	}
	if _, err := h.store.ClaimThumbnail(ctx, recent[0].Token, "b"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("b opened a's thumbnail: %v", err)
	}
	cover, err := h.store.BatchCover(ctx, batch.ID)
	if err != nil {
		t.Fatal(err)
	}
	var first string
	if err := h.store.db.QueryRow(`SELECT sha256 FROM items WHERE batch_id = ? AND anchor_score IS NULL ORDER BY shuffle LIMIT 1`, batch.ID).Scan(&first); err != nil {
		t.Fatal(err)
	}
	if cover != h.store.thumbnailPath(first) {
		t.Fatalf("cover %s is not the first photo in the batch's order", cover)
	}
	if _, err := h.store.BatchCover(ctx, "no-such-batch"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cover of a batch that does not exist: %v", err)
	}
}

// Every write of the module keeps the data volume's reserve (spec, 边界与失败;
// #487 R1): at the line nothing is claimed, answered, imported, created,
// rendered or backed up, and it all goes on once space is freed.
func TestAtTheReserveTheModuleScoresImportsAndRendersNothing(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	batch := h.batchOf(t, 2, 1)
	h.raters(t, "a")
	held, _, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(held) != 2 {
		t.Fatalf("claims %+v, %v", held, err)
	}
	write(t, filepath.Join(h.photos, "第二批", "a.png"), picture(t, 16, 12, 200, png.Encode))
	waiting, err := h.store.CreateBatch(ctx, "user:admin", BatchInput{Name: "第二批", Source: "第二批", Required: 1, Dimensions: []string{Overall}})
	if err != nil {
		t.Fatal(err)
	}

	h.full.Store(true)
	answer := score(6)
	if _, err := h.store.Submit(ctx, held[0].Token, "a", answer); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("an answer at the reserve: %v", err)
	}
	if _, _, err := h.store.Claim(ctx, batch.ID, "a"); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("a claim at the reserve: %v", err)
	}
	if _, err := h.store.ClaimFull(ctx, held[0].Token, "a"); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("a full-size render at the reserve: %v", err)
	}
	if _, err := h.store.ClaimThumbnail(ctx, held[0].Token, "a"); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("a thumbnail at the reserve: %v", err)
	}
	// What is already on the volume is still shown.
	if _, err := h.store.ClaimPreview(ctx, held[0].Token, "a"); err != nil {
		t.Fatalf("a preview at the reserve: %v", err)
	}
	another := BatchInput{Name: "第三批", Source: "第二批", Required: 1, Dimensions: []string{Overall}}
	if _, err := h.store.CreateBatch(ctx, "user:admin", another); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("a new batch at the reserve: %v", err)
	}
	if worked, err := h.store.importStep(ctx, nil); worked || !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("an import at the reserve: %v, %v", worked, err)
	}
	if paused, err := h.store.Batch(ctx, waiting.ID); err != nil || paused.State != "importing" || !paused.WaitingForSpace || paused.Files != 0 {
		t.Fatalf("the waiting batch %+v, %v", paused, err)
	}
	if err := h.store.BackupIfDue(ctx); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("a backup at the reserve: %v", err)
	}
	if backups, _ := os.ReadDir(filepath.Join(h.store.dir, "backups")); len(backups) != 0 {
		t.Fatalf("backups written at the reserve: %v", backups)
	}
	var answers int
	_ = h.store.db.QueryRow("SELECT count(*) FROM ratings").Scan(&answers)
	if answers != 0 {
		t.Fatalf("%d answers kept at the reserve", answers)
	}

	h.full.Store(false)
	if result, err := h.store.Submit(ctx, held[0].Token, "a", answer); err != nil || result.Rated != 1 {
		t.Fatalf("the same answer once space is freed: %+v, %v", result, err)
	}
	h.importAll(t)
	if done, err := h.store.Batch(ctx, waiting.ID); err != nil || done.State != "open" || done.WaitingForSpace || done.Photos != 1 {
		t.Fatalf("the import once space is freed: %+v, %v", done, err)
	}
}

// A rater sees the photo behind a claim while holding it or with an answer
// for it, and only while chosen (spec, 边界与失败; #487 R2).
func TestOnlyAHeldOrAnsweredClaimShowsItsPhoto(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	batch := h.batchOf(t, 3, 1)
	h.raters(t, "a")
	held, _, err := h.store.Claim(ctx, batch.ID, "a")
	if err != nil || len(held) != 3 {
		t.Fatalf("claims %+v, %v", held, err)
	}
	if _, err := h.store.Submit(ctx, held[0].Token, "a", score(4)); err != nil {
		t.Fatal(err)
	}
	looks := map[string]func(token string) error{
		"preview": func(token string) error {
			_, err := h.store.ClaimPreview(ctx, token, "a")
			return err
		},
		"thumbnail": func(token string) error {
			_, err := h.store.ClaimThumbnail(ctx, token, "a")
			return err
		},
		"full": func(token string) error {
			_, err := h.store.ClaimFull(ctx, token, "a")
			return err
		},
	}
	for name, look := range looks {
		for _, claim := range held[:2] {
			if err := look(claim.Token); err != nil {
				t.Fatalf("%s of a held or answered claim: %v", name, err)
			}
		}
	}

	h.clock.Advance(LeaseDuration + time.Minute)
	for name, look := range looks {
		if err := look(held[1].Token); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s after the lease ended unanswered: %v", name, err)
		}
		if err := look(held[0].Token); err != nil {
			t.Fatalf("%s of the answered claim after its lease: %v", name, err)
		}
	}
	// A late answer is still taken, and its photo shown again.
	if _, err := h.store.Submit(ctx, held[2].Token, "a", score(5)); err != nil {
		t.Fatal(err)
	}
	if err := looks["preview"](held[2].Token); err != nil {
		t.Fatalf("the preview of a late answer: %v", err)
	}

	if err := h.store.SetRater(ctx, "a", "user:admin", false); err != nil {
		t.Fatal(err)
	}
	for name, look := range looks {
		for _, claim := range held {
			if err := look(claim.Token); !errors.Is(err, ErrNotRater) {
				t.Fatalf("%s for a rater taken off: %v", name, err)
			}
		}
	}
}
