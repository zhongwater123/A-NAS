package sharesapi

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/shares"
)

type backend struct{}

func (backend) Capture(ctx context.Context, u shares.User, ids []string, visit func(shares.Entry, io.Reader) error) error {
	return visit(shares.Entry{Path: "hello.txt", Size: 5}, strings.NewReader("hello"))
}
func (backend) Save(context.Context, shares.User, shares.Target, []shares.Entry, func(string) (io.ReadCloser, error), func(string, func() error) error, func(int64)) error {
	return nil
}
func fixture(t *testing.T) (*shares.Store, http.Handler, *atomic.Int64) {
	t.Helper()
	dir := t.TempDir()
	clock := new(atomic.Int64)
	clock.Store(time.Now().Unix())
	store, err := shares.Open(filepath.Join(dir, "db"), filepath.Join(dir, "content"), shares.Options{Backend: backend{}, Now: func() time.Time { return time.Unix(clock.Load(), 0) }, Active: func(context.Context, string) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, New(store, nil, func(context.Context) ([]accounts.Profile, error) {
		return []accounts.Profile{{ID: "a", Username: "Alice"}, {ID: "b", Username: "Bob"}, {ID: "c", Username: "Carol"}}, nil
	}), clock
}
func request(h http.Handler, user, method, url, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, url, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if user != "" {
		r = r.WithContext(accounts.WithUser(r.Context(), accounts.User{ID: user, Username: user}))
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func published(t *testing.T, s *shares.Store) shares.Share {
	t.Helper()
	v, err := s.Create(context.Background(), shares.User{ID: "a", Username: "Alice"}, shares.CreateRequest{RequestID: "create", SourceIDs: []string{"src"}, RecipientIDs: []string{"b", "c"}, Message: "你好 👩🏽‍💻"})
	if err != nil {
		t.Fatal(err)
	}
	return awaitPublished(t, s, v)
}

// awaitPublished waits until the share Alice created is published.
func awaitPublished(t *testing.T, s *shares.Store, v shares.Share) shares.Share {
	t.Helper()
	var err error
	for range 500 {
		v, err = s.Get(context.Background(), shares.User{ID: "a"}, v.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		if v.Status == "published" {
			return v
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatal("prepare timeout")
	return v
}
func TestAuthenticationAndMemberDirectory(t *testing.T) {
	_, h, _ := fixture(t)
	if w := request(h, "", "GET", PathPrefix, ""); w.Code != 401 {
		t.Fatalf("unauthenticated %d", w.Code)
	}
	w := request(h, "a", "GET", PathPrefix+"/members", "")
	if w.Code != 200 || strings.Contains(w.Body.String(), `"id":"a"`) {
		t.Fatalf("directory %d %s", w.Code, w.Body.String())
	}
	if w = request(h, "a", "POST", PathPrefix, `{"requestId":"bad","sourceIds":["src"],"recipientIds":["b"],"sender":{"id":"admin"}}`); w.Code != 400 {
		t.Fatalf("forged actor accepted %d", w.Code)
	}
}

// The unread counts cover every share, not the first page of the list the
// share window reads.
func TestUnreadCountsPastTheFirstPage(t *testing.T) {
	s, h, _ := fixture(t)
	for i := range shares.MaxPage + 1 {
		v, err := s.Create(context.Background(), shares.User{ID: "a", Username: "Alice"}, shares.CreateRequest{RequestID: fmt.Sprintf("create-%d", i), SourceIDs: []string{"src"}, RecipientIDs: []string{"b"}})
		if err != nil {
			t.Fatal(err)
		}
		awaitPublished(t, s, v)
	}
	w := request(h, "b", "GET", PathPrefix+"?direction=received", "")
	var page struct {
		Items      []shares.Share `json:"items"`
		NextOffset *int           `json:"nextOffset"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil || len(page.Items) != shares.MaxPage || page.NextOffset == nil {
		t.Fatalf("first page %d %s", w.Code, w.Body.String())
	}
	for user, want := range map[string]string{"b": `{"received":101,"sent":0}`, "a": `{"received":0,"sent":0}`} {
		if w = request(h, user, "GET", PathPrefix+"/unread", ""); w.Code != 200 || strings.TrimSpace(w.Body.String()) != want {
			t.Fatalf("%s unread %d %s, want %s", user, w.Code, w.Body.String(), want)
		}
	}
	if w = request(h, "", "GET", PathPrefix+"/unread", ""); w.Code != 401 {
		t.Fatalf("unauthenticated unread %d", w.Code)
	}
}
func TestShareListPagesKeepOrderAndRecipientViews(t *testing.T) {
	s, h, clock := fixture(t)
	var ids []string
	for i := range 5 {
		if i == 4 {
			clock.Add(1)
		}
		share, err := s.Create(t.Context(), shares.User{ID: "a", Username: "Alice"}, shares.CreateRequest{
			RequestID: fmt.Sprintf("page-%d", i), SourceIDs: []string{"src"}, RecipientIDs: []string{"b", "c"},
		})
		if err != nil {
			t.Fatal(err)
		}
		awaitPublished(t, s, share)
		ids = append(ids, share.ID)
	}
	slices.Sort(ids[:4])
	want := append([]string{ids[4]}, ids[:4]...)

	check := func(user, direction string, recipients []string) {
		t.Helper()
		for _, tc := range []struct {
			offset   int64
			from, to int
			next     string
		}{
			{0, 0, 2, "2"},
			{2, 2, 4, "4"},
			{4, 4, 5, ""},
			{5, 5, 5, ""},
			{math.MaxInt64, 5, 5, ""},
		} {
			w := request(h, user, "GET", fmt.Sprintf("%s?direction=%s&offset=%d&limit=2", PathPrefix, direction, tc.offset), "")
			var page struct {
				Items []shares.Share  `json:"items"`
				Next  json.RawMessage `json:"nextOffset"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &page); w.Code != 200 || err != nil {
				t.Fatalf("%s offset %d: response %d %s (%v)", direction, tc.offset, w.Code, w.Body.String(), err)
			}
			if page.Items == nil || len(page.Items) != tc.to-tc.from || string(page.Next) != tc.next {
				t.Fatalf("%s offset %d: bad page %s", direction, tc.offset, w.Body.String())
			}
			for i, item := range page.Items {
				if item.ID != want[tc.from+i] || len(item.Entries) != 1 {
					t.Fatalf("%s offset %d row %d = %s (%d entries), want %s (1 entry)", direction, tc.offset, i, item.ID, len(item.Entries), want[tc.from+i])
				}
				var got []string
				for _, person := range item.Recipients {
					got = append(got, person.UserID)
				}
				if !slices.Equal(got, recipients) {
					t.Fatalf("%s offset %d recipients = %v, want %v", direction, tc.offset, got, recipients)
				}
			}
		}
	}
	check("b", "received", []string{"b"})
	check("a", "sent", []string{"b", "c"})
}

func TestSaveJobListIsScopedAndHidesTargets(t *testing.T) {
	s, h, _ := fixture(t)
	v := published(t, s)
	base := PathPrefix + "/" + v.ID
	body := `{"requestId":"save1","entryIds":["` + v.Entries[0].ID + `"],"target":{"rootId":"home","parentId":"private-target"}}`
	w := request(h, "b", "POST", base+"/save", body)
	if w.Code != 202 {
		t.Fatalf("save %d %s", w.Code, w.Body.String())
	}
	var job shares.Job
	if err := json.Unmarshal(w.Body.Bytes(), &job); err != nil {
		t.Fatal(err)
	}
	w = request(h, "b", "GET", base+"/jobs", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), job.ID) || strings.Contains(w.Body.String(), "private-target") {
		t.Fatalf("own jobs %d %s", w.Code, w.Body.String())
	}
	w = request(h, "c", "GET", base+"/jobs", "")
	if w.Code != 200 || strings.Contains(w.Body.String(), job.ID) {
		t.Fatalf("other recipient jobs %d %s", w.Code, w.Body.String())
	}
	if w = request(h, "a", "GET", PathPrefix+"/jobs/"+job.ID, ""); w.Code != 404 {
		t.Fatalf("sender sees job %d", w.Code)
	}
	w = request(h, "b", "GET", PathPrefix+"/jobs/"+job.ID, "")
	if w.Code != 200 {
		t.Fatalf("job status %d", w.Code)
	}
}
func TestPrivateThreadsViewedStateAndRangeExpiry(t *testing.T) {
	s, h, clock := fixture(t)
	v := published(t, s)
	base := PathPrefix + "/" + v.ID
	if w := request(h, "admin", "GET", base, ""); w.Code != 404 {
		t.Fatalf("admin %d", w.Code)
	}
	w := request(h, "b", "GET", base, "")
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var own shares.Share
	if err := json.Unmarshal(w.Body.Bytes(), &own); err != nil {
		t.Fatal(err)
	}
	if len(own.Recipients) != 1 || own.Recipients[0].ViewedAt != nil {
		t.Fatalf("prefetch viewed %+v", own)
	}
	if w = request(h, "b", "POST", base+"/view", ""); w.Code != 200 {
		t.Fatalf("view %d", w.Code)
	}
	if w = request(h, "b", "GET", base+"/messages?recipientId=c", ""); w.Code != 404 {
		t.Fatalf("other thread %d", w.Code)
	}
	if w = request(h, "b", "POST", base+"/messages", `{"recipientId":"b","requestId":"reply","text":"👍🏽"}`); w.Code != 201 {
		t.Fatalf("message %d %s", w.Code, w.Body.String())
	}
	url := base + "/entries/" + v.Entries[0].ID + "/content"
	r := httptest.NewRequest(http.MethodGet, url, nil)
	r.Header.Set("Range", "bytes=1-3")
	r = r.WithContext(accounts.WithUser(r.Context(), accounts.User{ID: "b"}))
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 206 || w.Body.String() != "ell" {
		t.Fatalf("range %d %q", w.Code, w.Body.String())
	}
	clock.Add(int64(7 * 24 * time.Hour / time.Second))
	if w = request(h, "b", "GET", url, ""); w.Code != 410 {
		t.Fatalf("expired %d", w.Code)
	}
}
