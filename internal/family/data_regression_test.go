package family

import (
	"cmp"
	"context"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/activity"
)

// What the author cannot see of a record survives their edits. A photo record
// also keeps its day, here one whose midnight a clock change skips, west of
// UTC; a journal goes to the day its author gives.
func TestUpdatePreservesInvisiblePhotos(t *testing.T) {
	zone, err := time.LoadLocation("America/Sao_Paulo")
	if err != nil {
		t.Fatal(err)
	}
	previous := time.Local
	time.Local = zone
	t.Cleanup(func() { time.Local = previous })
	for _, tc := range []struct {
		kind      Kind
		photos    []string
		day, kept string
	}{
		{KindPhotos, nil, "2018-11-04", "first,second,hidden"},
		{KindPhotos, []string{"second"}, "2018-11-04", "second,hidden"},
		{KindJournal, nil, "2018-11-01", "first,second,hidden"},
		{KindJournal, []string{"second"}, "2018-11-01", "second,hidden"},
	} {
		t.Run(string(tc.kind)+" "+tc.kept, func(t *testing.T) {
			f := newFixture(t)
			ctx := t.Context()
			baby := f.family(t)
			for _, id := range []string{"first", "second", "hidden"} {
				f.photos.photos[id] = Photo{ID: id, Shared: true, ImportedAt: time.Date(2018, 11, 4, 12, 0, 0, 0, zone)}
			}
			record := must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: tc.kind, OccurredOn: "2018-11-02", Text: "before",
				Photos: []string{"first", "second", "hidden"}}))
			f.photos.trash("hidden", true)
			updated := must(f.store.UpdateRecord(ctx, mom, record.ID, RecordInput{OccurredOn: "2018-11-01", Text: "after",
				Photos: tc.photos, Version: record.Version}))
			if updated.Text != "after" || updated.OccurredOn != tc.day || updated.HiddenPhotos != 1 {
				t.Fatalf("updated = %+v", updated)
			}
			f.photos.trash("hidden", false)
			if got := photoIDs(must(f.store.Record(ctx, mom, record.ID))); got != tc.kept {
				t.Fatalf("photos once the hidden one is back = %s, want %s", got, tc.kept)
			}
		})
	}
}

// during is a stretch of an upload's body in which something else happens.
type during func()

func (d during) Read([]byte) (int, error) {
	d()
	return 0, io.EOF
}

// The purge removes what a crash left among the recordings, and neither an
// upload under way, however long it has stood still, nor a stored recording.
func TestPurgeRemovesOnlyAbandonedRecordings(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	baby := f.family(t)
	ages := map[string]time.Duration{".upload-crashed": 25 * time.Hour, ".upload-recent": 23 * time.Hour, "rec_orphan": 0}
	for name := range ages {
		if err := os.WriteFile(filepath.Join(f.store.recordings, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	files := func() []string {
		var names []string
		for _, entry := range must(os.ReadDir(f.store.recordings)) {
			names = append(names, entry.Name())
		}
		return names
	}
	purge := during(func() {
		for _, name := range files() {
			age, ok := ages[name]
			if !ok {
				age = 48 * time.Hour // the upload itself
			}
			made := f.now.Add(-age)
			wantErr(t, os.Chtimes(filepath.Join(f.store.recordings, name), made, made), nil)
		}
		wantErr(t, f.store.Purge(ctx), nil)
	})
	record := must(f.store.AddRecording(ctx, mom, baby.ID, RecordingInput{ContentType: "audio/webm"},
		io.MultiReader(strings.NewReader("aud"), purge, strings.NewReader("io"))))
	wantErr(t, f.store.Purge(ctx), nil)
	wantEqual(t, "recordings on disk", files(), []string{".upload-recent", record.ID})
	file, _, err := f.store.OpenRecording(ctx, dad, record.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	if data := must(io.ReadAll(file)); string(data) != "audio" {
		t.Fatalf("recording = %q", data)
	}
}

// A recording is refused while the largest one would not fit, and once its
// bytes have used up the reserve; neither leaves anything behind.
func TestRecordingsKeepTheReserveOfTheVolume(t *testing.T) {
	for name, refused := range map[string]int64{"before the upload": MaxRecordingBytes, "after it": 0} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			ctx := t.Context()
			baby := f.family(t)
			f.store.admits = func(_ string, incoming int64) (bool, error) { return incoming != refused, nil }
			_, err := f.store.AddRecording(ctx, mom, baby.ID, RecordingInput{ContentType: "audio/webm"}, strings.NewReader("audio"))
			wantErr(t, err, ErrNoSpace)
			entries := must(os.ReadDir(f.store.recordings))
			if records := must(f.store.Records(ctx, mom, baby.ID, "", "")).Records; len(entries)+len(records) != 0 {
				t.Fatalf("left %v and %+v", entries, records)
			}
		})
	}
}

func TestTheWallPagesThroughEveryLetterNewestFirst(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	baby := f.family(t)
	record := must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindJournal, OccurredOn: "2026-10-28", Text: "会笑了"}))
	must(f.store.Comment(ctx, mom, record.ID, CommentInput{Text: "under a record, not on the wall"}))
	var letters []Comment
	for i := range 205 { // the wall once ended at 200
		if i%2 == 0 { // two letters share each moment
			f.now = f.now.Add(time.Second)
		}
		letters = append(letters, must(f.store.WallComment(ctx, mom, baby.ID, CommentInput{RequestKey: strconv.Itoa(i), Text: strconv.Itoa(i)})))
	}
	must(f.store.WallComment(ctx, mom, baby.ID, CommentInput{RequestKey: "0", Text: "0"})) // a retry
	slices.SortFunc(letters, func(a, b Comment) int {
		return cmp.Or(b.CreatedAt.Compare(a.CreatedAt), strings.Compare(b.ID, a.ID))
	})
	texts := func(comments []Comment) (texts []string) {
		for _, comment := range comments {
			texts = append(texts, comment.Text)
		}
		return texts
	}
	page := must(f.store.Wall(ctx, dad, baby.ID, ""))
	got := page.Items
	for page.Next != "" && len(got) <= len(letters) {
		if len(page.Items) != PageSize {
			t.Fatalf("a page of %d letters", len(page.Items))
		}
		page = must(f.store.Wall(ctx, dad, baby.ID, page.Next))
		got = append(got, page.Items...)
	}
	wantEqual(t, "letters", texts(got), texts(letters))
	_, err := f.store.Wall(ctx, mom, baby.ID, "invalid")
	wantErr(t, err, ErrInvalid)
	_, err = f.store.Wall(ctx, tenant, baby.ID, "")
	wantErr(t, err, ErrNotMember)
}

// Accounts read their own events alone, whomever they ask about, for
// AuditDays.
func TestFamilyActivityScopeAndRetention(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.family(t)
	events := func(actor Actor) []activity.Event {
		return must(f.store.Activity(ctx, actor, activity.Query{Limit: 50, Subject: &activity.Subject{ActorIDs: []string{dad.AccountID}}}))
	}
	before := events(mom)
	if len(before) == 0 || slices.ContainsFunc(before, func(e activity.Event) bool {
		return e.ActorUserID != mom.AccountID || activity.CategoryOf(e.Action) != activity.CategoryFamily
	}) {
		t.Fatalf("mom's events = %+v", before)
	}
	f.now = f.now.AddDate(0, 0, AuditDays)
	wantErr(t, f.store.Purge(ctx), nil)
	wantEqual(t, "mom's events after AuditDays", events(mom), before)
	f.now = f.now.AddDate(0, 0, 1)
	must(f.store.Join(ctx, tenant, "舅舅"))
	wantErr(t, f.store.Purge(ctx), nil)
	if old, recent := events(mom), events(tenant); len(old) != 0 || len(recent) != 1 {
		t.Fatalf("events a day later = %+v and %+v", old, recent)
	}
}

// retriedPhotos answers the first question only after the page has sent its
// request again, and that has been served.
type retriedPhotos struct {
	Photos
	retry func()
}

func (p *retriedPhotos) Lookup(ctx context.Context, actor Actor, ids []string) (map[string]Photo, error) {
	if retry := p.retry; retry != nil {
		p.retry = nil
		retry()
	}
	return p.Photos.Lookup(ctx, actor, ids)
}

func TestARetryThatOvertakesItsRequestAddsNoSecondRecord(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	baby := f.family(t)
	f.photos.add("a", at("2026-10-28 10:00"), true)
	add := func() Record {
		return must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"a"}, RequestKey: "k"}))
	}
	var retried Record
	f.store.photos = &retriedPhotos{Photos: f.photos, retry: func() { retried = add() }}
	wantEqual(t, "the request the retry overtook", add(), retried)
}
