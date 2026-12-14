package familyservice

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
)

// The screens' memory is asked for with no session, and read back with its
// cover; a refusal or none is no memory.
func TestScreenMemoryAsksWithoutASession(t *testing.T) {
	answer, status := `{"memory":{"libraryId":"l","key":"on_this_day:10-08:2024","kind":"on_this_day","day":"2026-10-08",`+
		`"title":"两年前的今天","why":"那天的照片","coverId":"a1","photos":8,"cover":"AQI="}}`, http.StatusOK
	photos := Photos{API: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != photosapi.ScreenMemoryPath || r.Method != http.MethodGet {
			t.Errorf("asked %s %s", r.Method, r.URL.Path)
		}
		if accounts.SessionToken(r.Context()) != "" {
			t.Error("the question carries a session")
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(answer))
	})}
	ctx := context.Background()
	memory, err := photos.ScreenMemory(ctx)
	if err != nil || memory == nil || memory.Key != "on_this_day:10-08:2024" || memory.CoverID != "a1" || memory.Photos != 8 ||
		string(memory.Cover) != "\x01\x02" || memory.Title != "两年前的今天" || memory.Why != "那天的照片" {
		t.Fatalf("%+v, %v", memory, err)
	}
	answer = `{"memory":null}`
	if memory, err := photos.ScreenMemory(ctx); err != nil || memory != nil {
		t.Errorf("none: %+v, %v", memory, err)
	}
	answer, status = `{"error":{"code":"forbidden"}}`, http.StatusForbidden
	if _, err := photos.ScreenMemory(ctx); err == nil {
		t.Error("a refusal read as an answer")
	}
}

// A baby's memory is picked with the reader's session: the photo service
// answers by its Policy for that reader.
func TestSelectSpanAsksWithTheReadersSession(t *testing.T) {
	answer, status := `{"memory":{"picks":["a","b","c"],"coverId":"b"}}`, http.StatusOK
	var asked photos.SpanRequest
	client := Photos{API: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != photosapi.SelectSpanPath || r.Method != http.MethodPost || accounts.SessionToken(r.Context()) != "mom-session" {
			t.Errorf("asked %s %s with session %q", r.Method, r.URL.Path, accounts.SessionToken(r.Context()))
		}
		if err := json.NewDecoder(r.Body).Decode(&asked); err != nil {
			t.Error(err)
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(answer))
	})}
	ctx := context.Background()
	mom := family.Actor{AccountID: "u-mom", Session: "mom-session"}
	from, to := time.Date(2026, 9, 29, 0, 0, 0, 0, time.UTC), time.Date(2026, 10, 29, 0, 0, 0, 0, time.UTC)
	picked, err := client.SelectSpan(ctx, mom, []string{"a", "b", "c", "d"}, from, to)
	if err != nil || picked == nil || !slices.Equal(picked.Picks, []string{"a", "b", "c"}) || picked.CoverID != "b" {
		t.Fatalf("%+v, %v", picked, err)
	}
	if !slices.Equal(asked.AssetIDs, []string{"a", "b", "c", "d"}) || asked.From != "2026-09-29" || asked.To != "2026-10-29" {
		t.Fatalf("asked %+v", asked)
	}
	answer = `{"memory":null}`
	if picked, err := client.SelectSpan(ctx, mom, []string{"a"}, from, to); err != nil || picked != nil {
		t.Errorf("none: %+v, %v", picked, err)
	}
	answer, status = `{"error":{"code":"forbidden"}}`, http.StatusForbidden
	if _, err := client.SelectSpan(ctx, mom, []string{"a"}, from, to); err == nil {
		t.Error("a refusal read as an answer")
	}
}
