package transfers

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"maps"
	"math"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpidle"
)

// connection is what a download is sent over, up to a browser that may stop
// taking it.
type connection struct {
	*httptest.ResponseRecorder
	// takes is how many bytes the browser takes, and pace how long each write
	// of them takes.
	takes int
	pace  time.Duration
	// cut is closed when the connection ends, which it does at its deadline.
	cut      chan struct{}
	once     sync.Once
	deadline *time.Timer
	// begun and midway, when set, run after the header and after the first
	// bytes.
	begun, midway func()
}

// idle is how long the service's server lets a write wait.
const idle = time.Minute

func connect(takes int) *connection {
	c := &connection{ResponseRecorder: httptest.NewRecorder(), takes: takes, cut: make(chan struct{})}
	c.deadline = time.AfterFunc(idle, c.end)
	return c
}

func (c *connection) WriteHeader(status int) {
	c.ResponseRecorder.WriteHeader(status)
	if c.begun != nil {
		c.begun()
	}
}

func (c *connection) Write(part []byte) (int, error) {
	time.Sleep(c.pace)
	count, _ := c.ResponseRecorder.Write(part[:min(len(part), c.takes-c.Body.Len())])
	if c.midway != nil {
		c.midway()
		c.midway = nil
	}
	if count < len(part) {
		<-c.cut
		return count, os.ErrDeadlineExceeded
	}
	return count, nil
}

func (c *connection) end() { c.once.Do(func() { close(c.cut) }) }

func (c *connection) SetWriteDeadline(at time.Time) error {
	c.deadline.Reset(time.Until(at))
	return nil
}

// from asks for what follows a position, as a browser that resumes does.
func from(position string) http.Header { return http.Header{"Range": {"bytes=" + position}} }

// fetch sends a download of alice's over a connection, as the server does.
func (f *fixture) fetch(c *connection, id string, header http.Header) (started bool, err error) {
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	maps.Copy(request.Header, header)
	httpidle.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started, err = f.service.ServeDownload(w, r, f.alice, id)
	}), idle).ServeHTTP(c, request)
	return started, err
}

// fetched sends a download to a browser that takes all of it.
func (f *fixture) fetched(t *testing.T, id string, header http.Header) *connection {
	t.Helper()
	c := connect(math.MaxInt)
	if started, err := f.fetch(c, id, header); err != nil || !started {
		t.Fatalf("ServeDownload() = %t, %v", started, err)
	}
	return c
}

// download prepares a download for alice.
func (f *fixture) download(t *testing.T, entryIDs ...string) Transfer {
	t.Helper()
	download, err := f.service.CreateDownload(t.Context(), f.alice, entryIDs)
	if err != nil {
		t.Fatal(err)
	}
	return download
}

func TestADownloadIsFollowedAndResumed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		folder := f.folder(t, "", "影片")
		download := f.download(t, f.put(t, folder.ID, "电影.mkv", "0123456789").ID)
		want := Transfer{
			ID: download.ID, Direction: Download, Kind: KindFile, Name: "电影.mkv",
			Location: Location{
				SpaceID: f.shared.ID, SpaceKind: accounts.SpaceKindShared, Folders: []files.Folder{{ID: folder.ID, Name: "影片"}},
			},
			TotalBytes: 10, State: StatePending, ContentURL: "/api/v1/transfers/" + download.ID + "/content",
			CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		wantSame(t, download, want)
		f.wantStored(t, want)

		for _, step := range []struct {
			name, asked string
			takes       int
			status      int
			body        string
			err         error
			state       State
			code        string
		}{
			{"a part", "bytes=0-3", math.MaxInt, http.StatusPartialContent, "0123", nil, StateInterrupted, ""},
			{"the rest", "bytes=4-", math.MaxInt, http.StatusPartialContent, "456789", nil, StateCompleted, ""},
			{"again, until the browser leaves", "", 3, http.StatusOK, "012", os.ErrDeadlineExceeded, StateFailed, "interrupted"},
			{"a part of the rest", "bytes=3-5", math.MaxInt, http.StatusPartialContent, "345", nil, StateInterrupted, ""},
		} {
			time.Sleep(time.Second)
			c := connect(step.takes)
			c.end()
			started, err := f.fetch(c, download.ID, http.Header{"Range": {step.asked}})
			if !started || !errors.Is(err, step.err) || c.Code != step.status || c.Body.String() != step.body {
				t.Fatalf("%s = %t, %v, %d %q", step.name, started, err, c.Code, c.Body.String())
			}
			disposition := c.Header().Get("Content-Disposition")
			if kind, parameters, err := mime.ParseMediaType(disposition); err != nil || kind != "attachment" || parameters["filename"] != "电影.mkv" {
				t.Fatalf("Content-Disposition = %q", disposition)
			}
			now := time.Now()
			want.State, want.UpdatedAt, want.Error, want.FinishedAt = step.state, now, nil, nil
			want.TransferredBytes = int64(strings.Index("0123456789", step.body) + len(step.body))
			if step.state.finished() {
				want.FinishedAt = &now
			}
			if step.code != "" {
				want.Error = &Failure{Code: step.code}
			}
			f.wantStored(t, want)
		}

		must(t, os.Remove(filepath.Join(f.root, "影片", "电影.mkv")))
		if started, err := f.fetch(connect(math.MaxInt), download.ID, nil); started || !errors.Is(err, files.ErrNotFound) {
			t.Fatalf("a file that is gone = %t, %v", started, err)
		}
		f.wantListed(t, download.ID, StateFailed, "not_found")
	})
}

func TestDownloadResumesOnlyTheFileItBeganWith(t *testing.T) {
	f := newFixture(t)
	const original, updated = "abcd123456", "WXYZ987654"
	download := f.download(t, f.put(t, "", "report.bin", original).ID)
	path := filepath.Join(f.root, "report.bin")
	saved := time.Date(2026, time.December, 28, 10, 0, 0, 0, time.UTC)
	must(t, os.Chtimes(path, saved, saved))
	etag := f.fetched(t, download.ID, from("0-3")).Header().Get("ETag")
	resume := from("4-")
	resume.Set("If-Range", etag)
	if same := f.fetched(t, download.ID, resume); same.Code != http.StatusPartialContent || same.Body.String() != original[4:] {
		t.Fatalf("the rest of the same file = %d %q", same.Code, same.Body.String())
	}

	// Saved again within the same second, with the same length, and the
	// folder listed since, so the catalog knows the new time too.
	must(t, os.WriteFile(path, []byte(updated), 0o600))
	must(t, os.Chtimes(path, saved, saved.Add(500*time.Millisecond)))
	f.onlyEntry(t)
	for _, validator := range []string{etag, saved.Format(http.TimeFormat)} {
		resume.Set("If-Range", validator)
		if got := f.fetched(t, download.ID, resume); got.Code != http.StatusOK || got.Body.String() != updated {
			t.Errorf("resuming the old file with %s = %d %q, want the whole new file", validator, got.Code, got.Body.String())
		}
	}
}

// unzip reads the files and folders of an archive. Of the list of what is
// missing it gives the names, below their introduction.
func unzip(t *testing.T, archive []byte) (contents map[string]string, modified map[string]time.Time) {
	t.Helper()
	reader, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	contents, modified = map[string]string{}, map[string]time.Time{}
	for _, member := range reader.File {
		file, err := member.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(file) // Checks the CRC too.
		if err != nil {
			t.Fatal(err)
		}
		if _, exists := contents[member.Name]; exists {
			t.Fatalf("%s is there twice", member.Name)
		}
		contents[member.Name], modified[member.Name] = string(content), member.Modified
		if member.Name == skippedListName {
			_, contents[member.Name], _ = strings.Cut(string(content), "\r\n\r\n")
		}
	}
	return contents, modified
}

func TestAFolderIsDownloadedAsAnArchive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		folder := f.folder(t, "", "相册")
		f.folder(t, folder.ID, "空")
		f.folder(t, folder.ID, "私密")
		f.put(t, folder.ID, "a.jpg", "aaaa")
		other := f.put(t, folder.ID, "b.jpg", "bb")
		taken := time.Date(2019, 5, 1, 8, 0, 0, 0, time.UTC)
		must(t, os.Chtimes(filepath.Join(f.root, "相册", "a.jpg"), taken, taken))
		download := f.download(t, folder.ID)
		want := Transfer{
			ID: download.ID, Direction: Download, Kind: KindArchive, Name: "相册.zip",
			Location:   Location{SpaceID: f.shared.ID, SpaceKind: accounts.SpaceKindShared, Folders: []files.Folder{}},
			TotalBytes: 6, State: StatePending, ContentURL: "/api/v1/transfers/" + download.ID + "/content",
			CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		wantSame(t, download, want)
		f.wantStored(t, want)

		// Each attempt packs the files again, and tells of its own gaps only.
		path, away := filepath.Join(f.root, "相册", "b.jpg"), filepath.Join(t.TempDir(), "b.jpg")
		for _, attempt := range []struct {
			mode    os.FileMode // of b.jpg and the folder 私密
			missing bool        // b.jpg goes before it is opened
			skipped []string
		}{
			{0, false, []string{"相册/b.jpg", "相册/私密/"}},
			{0o700, true, []string{"相册/b.jpg"}},
			{0o700, false, nil},
		} {
			if attempt.mode == 0 && os.Geteuid() == 0 {
				continue // Root reads them all the same.
			}
			must(t, errors.Join(os.Chmod(path, attempt.mode), os.Chmod(filepath.Join(f.root, "相册", "私密"), attempt.mode)))
			c := connect(math.MaxInt)
			if attempt.missing {
				// The archive lists its files before its header is sent.
				c.begun = func() { _ = os.Rename(path, away) }
			}
			started, err := f.fetch(c, download.ID, nil)
			if !started || err != nil || c.Code != http.StatusOK || c.Header().Get("Content-Type") != "application/zip" {
				t.Fatalf("ServeDownload() = %t, %v, %d %v", started, err, c.Code, c.Header())
			}
			members := map[string]string{"相册/": "", "相册/空/": "", "相册/私密/": "", "相册/a.jpg": "aaaa", "相册/b.jpg": "bb"}
			if attempt.missing {
				must(t, os.Rename(away, path))
			}
			if len(attempt.skipped) > 0 {
				delete(members, "相册/b.jpg")
				members[skippedListName] = strings.Join(attempt.skipped, "\r\n") + "\r\n"
			}
			contents, modified := unzip(t, c.Body.Bytes())
			if !maps.Equal(contents, members) || !modified["相册/a.jpg"].Equal(taken) {
				t.Fatalf("the archive holds %q, a.jpg from %s; want %q", contents, modified["相册/a.jpg"], members)
			}
			now := time.Now()
			want.State, want.TransferredBytes, want.Skipped, want.UpdatedAt, want.FinishedAt = StateCompleted, 6, len(attempt.skipped), now, &now
			f.wantStored(t, want)
		}
		if several := f.download(t, folder.ID, other.ID); several.Kind != KindArchive || several.Name != "相册 等 2 项.zip" || several.TotalBytes != 8 {
			t.Fatalf("a download of two entries = %+v", several)
		}
	})
}

// A file that changes while it is sent makes no download that looks whole.
func TestAFileThatChangesWhileItIsSent(t *testing.T) {
	original, revised := strings.Repeat("A", 128<<10), strings.Repeat("B", 128<<10)
	saved := time.Date(2026, time.December, 9, 12, 0, 0, 0, time.UTC)
	cutShort := func(path string) error {
		return errors.Join(os.Truncate(path, 64<<10), os.Chtimes(path, saved, saved))
	}
	for name, test := range map[string]struct {
		archive bool
		change  func(path string) error
		code    string
	}{
		"archive, another file in its place": {true, func(path string) error {
			return errors.Join(os.WriteFile(path+".next", []byte(revised), 0o600), os.Rename(path+".next", path))
		}, ""},
		"archive, written again": {true, func(path string) error {
			return errors.Join(os.WriteFile(path, []byte(revised), 0o600), os.Chtimes(path, saved, saved.Add(time.Second)))
		}, "archive_changed"},
		"archive, cut short": {true, cutShort, "archive_changed"},
		"file, cut short":    {false, cutShort, "internal_error"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			folder := f.folder(t, "", "batch")
			entry := f.put(t, folder.ID, "payload.bin", original)
			path := filepath.Join(f.root, "batch", "payload.bin")
			must(t, os.Chtimes(path, saved, saved))
			if test.archive {
				entry = folder
			}
			sent := func(c *connection) string {
				if !test.archive {
					return c.Body.String()
				}
				contents, _ := unzip(t, c.Body.Bytes())
				return contents["batch/payload.bin"]
			}
			download := f.download(t, entry.ID)
			c := connect(math.MaxInt)
			c.midway = func() {
				if err := test.change(path); err != nil {
					t.Error(err)
				}
			}
			started, err := f.fetch(c, download.ID, nil)
			got := f.listed(t, download.ID)
			if !started || (err == nil) != (test.code == "") {
				t.Fatalf("ServeDownload() = %t, %v", started, err)
			}
			if test.code == "" {
				if got.State != StateCompleted || sent(c) != original {
					t.Fatalf("the file that was open = %+v, want it whole", got)
				}
				return
			}
			if got.State != StateFailed || got.Error == nil || got.Error.Code != test.code || got.Skipped != 0 {
				t.Fatalf("download = %+v, %+v; want failed with %s", got, got.Error, test.code)
			}
			if test.archive {
				if _, err := zip.NewReader(bytes.NewReader(c.Body.Bytes()), int64(c.Body.Len())); !errors.Is(err, zip.ErrFormat) {
					t.Fatalf("the archive can be opened: %v", err)
				}
			}
			current, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			again := f.fetched(t, download.ID, nil)
			f.wantListed(t, download.ID, StateCompleted, "")
			size := int64(len(current))
			if got := f.listed(t, download.ID); got.TotalBytes != size || got.TransferredBytes != size || sent(again) != string(current) {
				t.Fatalf("fetched again = %+v, want the file as it is now", got)
			}
		})
	}
}

func TestADownloadNobodyFetchesEnds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		entry := f.put(t, "", "film.mkv", "0123456789")
		unstarted, partial := f.download(t, entry.ID), f.download(t, entry.ID)
		f.fetched(t, partial.ID, from("0-3"))
		partial.State, partial.TransferredBytes = StateInterrupted, 4
		time.Sleep(unstartedAfter - flushEvery)
		for _, step := range []struct {
			wait time.Duration
			ends *Transfer
			code string
		}{
			{0, nil, ""},
			{0, &unstarted, "not_started"},
			{partialAfter - unstartedAfter - 2*flushEvery, nil, ""},
			{0, &partial, "interrupted"},
		} {
			time.Sleep(step.wait)
			f.run(t, flushEvery)
			if step.ends != nil {
				step.ends.State, step.ends.Error = StateFailed, &Failure{Code: step.code}
			}
			f.wantStored(t, unstarted)
			f.wantStored(t, partial)
		}
	})
}

func TestADownloadThatCannotBeMadeIsNotRecorded(t *testing.T) {
	f := newFixture(t)
	most := slices.Repeat([]string{"file:missing", "file:lost"}, maxDownloadEntries/2)
	for name, test := range map[string]struct {
		entries []string
		err     error
	}{
		"nothing":  {nil, ErrInvalid},
		"too much": {append(slices.Clone(most), "file:missing"), ErrInvalid},
		"missing":  {most, files.ErrNotFound},
	} {
		wantError(t, name, errorOf(f.service.CreateDownload(t.Context(), f.alice, test.entries)), test.err)
	}
	f.wantList(t, f.alice)
}
