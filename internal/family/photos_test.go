package family

import (
	"testing"
	"time"
)

// channel lists a baby's records, newest first, with who added them, their
// text and their photos.
func (f *fixture) channel(t *testing.T, babyID string) []string {
	t.Helper()
	var lines []string
	for _, record := range must(f.store.Records(t.Context(), mom, babyID, "", "")).Records {
		lines = append(lines, record.OccurredOn+" "+record.AuthorName+record.Text+": "+photoIDs(record))
	}
	return lines
}

func TestAPhotoRecordBecomesOneRecordPerDay(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	baby := f.family(t)
	f.photos.add("morning", at("2026-09-20 10:00"), true)
	f.photos.add("evening", at("2026-09-20 18:00"), true)
	f.photos.add("train", at("2026-09-22 09:00"), true)
	// Without a capture time a photo dates from its upload; a camera clock
	// running ahead files it under today.
	f.photos.photos["saved"] = Photo{ID: "saved", ImportedAt: time.Date(2026, 9, 25, 21, 0, 0, 0, time.Local), Shared: true}
	f.photos.add("ahead", at("2027-01-01 08:00"), true)
	input := RecordInput{RequestKey: "trip", Kind: KindPhotos, Text: "回老家",
		Photos: []string{"morning", "train", "evening", "saved", "ahead"}}
	latest := must(f.store.AddRecord(ctx, grandma, baby.ID, input))
	if photoIDs(latest) != "ahead" {
		t.Fatalf("the latest record = %+v", latest)
	}
	wantEqual(t, "a retried request", must(f.store.AddRecord(ctx, grandma, baby.ID, input)), latest)
	wantEqual(t, "timeline", f.channel(t, baby.ID), []string{"2026-10-29 grandma回老家: ahead", "2026-09-25 grandma回老家: saved",
		"2026-09-22 grandma回老家: train", "2026-09-20 grandma回老家: morning,evening"})
}

func TestPhotosAlreadyInTheChannelAreLeftOut(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	baby := f.family(t)
	second := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "二宝", Sex: "male", BirthDate: "2026-10-01"}))
	for _, id := range []string{"a", "b", "c", "d"} {
		f.photos.add(id, at("2026-10-20 09:00"), true)
	}
	must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"a", "b"}}))
	must(f.store.AddRecord(ctx, mom, second.ID, RecordInput{Kind: KindPhotos, Photos: []string{"c"}}))
	f.now = f.now.Add(time.Minute)
	record := must(f.store.AddRecord(ctx, dad, baby.ID, RecordInput{Kind: KindPhotos,
		Photos: []string{"a", "c", "d"}, AlsoBabies: []string{second.ID}}))
	_, err := f.store.AddRecord(ctx, dad, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"a", "d"}})
	wantErr(t, err, ErrInChannel)
	wantEqual(t, "timeline", f.channel(t, baby.ID), []string{"2026-10-20 dad: c,d", "2026-10-20 mom: a,b"})
	wantEqual(t, "second baby's timeline", f.channel(t, second.ID), []string{"2026-10-20 dad: a,d", "2026-10-20 mom: c"})

	// A journal may show a photo the album has, which still has it once.
	must(f.store.AddRecord(ctx, dad, baby.ID, RecordInput{Kind: KindJournal, OccurredOn: "2026-10-20", Text: "看海", Photos: []string{"a"}}))
	if album := must(f.store.Album(ctx, dad, baby.ID, "")); len(album.Photos) != 4 {
		t.Fatalf("album = %+v; want each photo once", album.Photos)
	}
	// A picker hears which photos are in the album, in the order it asked. A
	// deleted record lets its photos in again.
	wantEqual(t, "album contains", must(f.store.AlbumContains(ctx, dad, baby.ID, []string{"c", "b", "x", "a", "b"})), []string{"c", "b", "a"})
	wantErr(t, f.store.DeleteRecord(ctx, dad, record.ID), nil)
	wantEqual(t, "album contains later", must(f.store.AlbumContains(ctx, dad, baby.ID, []string{"c", "b"})), []string{"b"})
	must(f.store.AddRecord(ctx, dad, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"c"}}))

	must(f.store.AlbumContains(ctx, dad, baby.ID, make([]string, MaxAlbumContains)))
	_, err = f.store.AlbumContains(ctx, dad, baby.ID, make([]string, MaxAlbumContains+1))
	wantErr(t, err, ErrInvalid)
	_, err = f.store.AlbumContains(ctx, tenant, baby.ID, []string{"a"})
	wantErr(t, err, ErrNotMember)
}
