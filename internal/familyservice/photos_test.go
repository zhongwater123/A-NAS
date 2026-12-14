package familyservice

import (
	"context"
	"net/http"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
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
