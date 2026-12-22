package transfers

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestArchiveChecksFilesWhileStreaming(t *testing.T) {
	for _, tc := range []struct {
		name      string
		wantAbort bool
	}{
		{"unchanged", false},
		{"rewritten_in_place_same_size", true},
		{"truncated_with_same_mtime", true},
		{"different_inode_replaces_path", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			original := bytes.Repeat([]byte{'A'}, 128<<10)
			revised := bytes.Repeat([]byte{'B'}, len(original))
			folder, err := f.files.CreateDirectory(f.ctx, f.alice, f.shared.ID, "", "batch")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.files.Upload(f.ctx, f.alice, f.shared.ID, folder.ID, "payload.bin", bytes.NewReader(original)); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(f.root, folder.Name, "payload.bin")
			beforeTime := f.clock()
			if err := os.Chtimes(path, beforeTime, beforeTime); err != nil {
				t.Fatal(err)
			}
			before, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			download, err := f.service.CreateDownload(f.ctx, f.alice, []string{folder.ID})
			if err != nil {
				t.Fatal(err)
			}

			w := &archivePayloadWriter{
				ResponseRecorder: httptest.NewRecorder(),
				marker:           original[:32],
				afterPayload: func() {
					// The ZIP is already receiving the original bytes, but the
					// file is large enough that the remaining chunks are unread.
					var editErr error
					switch tc.name {
					case "rewritten_in_place_same_size":
						editErr = os.WriteFile(path, revised, 0o600)
						newTime := before.ModTime().Add(2 * time.Second)
						if editErr == nil {
							editErr = os.Chtimes(path, newTime, newTime)
						}
					case "truncated_with_same_mtime":
						editErr = os.Truncate(path, before.Size()/2)
						if editErr == nil {
							editErr = os.Chtimes(path, before.ModTime(), before.ModTime())
						}
					case "different_inode_replaces_path":
						editErr = os.WriteFile(path+".next", revised, 0o600)
						if editErr == nil {
							editErr = os.Rename(path+".next", path)
						}
					}
					if editErr != nil {
						t.Fatal(editErr)
					}
				},
			}
			started, err := f.service.ServeDownload(w, httptest.NewRequest(http.MethodGet, download.ContentURL, nil), f.alice, download.ID)
			if !started || !w.sawPayload || w.Code != http.StatusOK || w.Header().Get("Content-Type") != "application/zip" {
				t.Fatalf("stream did not start before the edit: started=%t payload=%t HTTP=%d headers=%v error=%v",
					started, w.sawPayload, w.Code, w.Header(), err)
			}
			state := f.state(t, f.alice, download.ID)
			archive, zipErr := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
			if tc.wantAbort {
				if err == nil || state.State != StateFailed || state.FinishedAt == nil || state.Error == nil || state.Error.Code != "archive_changed" || state.Skipped != 0 {
					t.Errorf("stream must fail, not count as completed or skipped: error=%v state=%+v", err, state)
				}
				if !errors.Is(zipErr, zip.ErrFormat) {
					body, crc := readArchivePayload(t, archive, zipErr)
					t.Errorf("expected no usable central directory, got %d CRC-verified bytes (CRC %08x, first=%q last=%q)",
						len(body), crc, body[:1], body[len(body)-1:])
				}

				want, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				retry := f.serve(t, f.alice, download.ID, "")
				archive, err := zip.NewReader(bytes.NewReader(retry.Body.Bytes()), int64(retry.Body.Len()))
				body, _ := readArchivePayload(t, archive, err)
				if state := f.state(t, f.alice, download.ID); retry.Code != http.StatusOK || !bytes.Equal(body, want) ||
					state.State != StateCompleted || state.Error != nil || state.TransferredBytes != int64(len(want)) {
					t.Fatalf("the stable retry must finish with the current file: HTTP=%d archived=%d expected=%d state=%+v",
						retry.Code, len(body), len(want), state)
				}
				return
			}
			if err != nil || state.State != StateCompleted || state.TransferredBytes != int64(len(original)) || state.Skipped != 0 {
				t.Fatalf("stable opened file should finish: error=%v state=%+v", err, state)
			}
			body, _ := readArchivePayload(t, archive, zipErr)
			if !bytes.Equal(body, original) {
				t.Fatalf("stable opened file archived the wrong contents: got %d bytes, want the %d original bytes", len(body), len(original))
			}
		})
	}
}

// Trigger an ordinary edit after a real stored member has begun streaming,
// rather than depending on timers or firing on the ZIP headers.
type archivePayloadWriter struct {
	*httptest.ResponseRecorder
	marker       []byte
	sawPayload   bool
	afterPayload func()
}

func (w *archivePayloadWriter) Write(data []byte) (int, error) {
	n, err := w.ResponseRecorder.Write(data)
	if !w.sawPayload && bytes.Contains(data[:n], w.marker) {
		w.sawPayload = true
		w.afterPayload()
	}
	return n, err
}

func readArchivePayload(t *testing.T, archive *zip.Reader, err error) ([]byte, uint32) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	for _, member := range archive.File {
		if member.Name == "batch/payload.bin" {
			reader, err := member.Open()
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = reader.Close() }()
			body, err := io.ReadAll(reader) // Reading to EOF verifies the CRC.
			if err != nil || len(body) == 0 || member.Method != zip.Store {
				t.Fatalf("read stored member: bytes=%d method=%d error=%v", len(body), member.Method, err)
			}
			return body, member.CRC32
		}
	}
	t.Fatal("ZIP lacks the expected member")
	return nil, 0
}

func TestArchiveHeaderUsesOpenedFileTime(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "fresh")
	if err != nil {
		t.Fatal(err)
	}
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	var data bytes.Buffer
	zw := zip.NewWriter(&data)
	header := &zip.FileHeader{Name: "fresh", Modified: info.ModTime().Add(-time.Hour)}
	if _, err := copyArchiveFile(t.Context(), zw, header, file, func(int64) {}); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(data.Bytes()), int64(data.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if got := zr.File[0].Modified; got.Unix() != info.ModTime().Unix() {
		t.Fatalf("archived time %v, opened file time %v", got, info.ModTime())
	}
}

func TestArchiveMetadataFailureKeepsWriterUsable(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "gone")
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	var data bytes.Buffer
	zw := zip.NewWriter(&data)
	_, err = copyArchiveFile(t.Context(), zw, &zip.FileHeader{Name: "unreadable"}, file, func(int64) {})
	if !errors.Is(err, errArchiveMetadata) {
		t.Fatalf("metadata failure: %v", err)
	}
	if _, err := zw.Create("next"); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(data.Bytes()), int64(data.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if len(zr.File) != 1 || zr.File[0].Name != "next" {
		t.Fatalf("unexpected members: %v", zr.File)
	}
}
