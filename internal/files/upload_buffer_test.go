package files

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/capacity"
)

const (
	uploadTestWindow   = 1 << 20
	uploadTestWebChunk = 8 << 20
	uploadTestTail     = 16 << 10
)

func TestWriteUploadPreservesEarlyReturns(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, tc := range []struct {
		name     string
		size     int64
		position int64
		offset   int64
		closed   bool
		want     error
	}{
		{name: "empty"},
		{name: "complete", size: 4, position: 4, offset: 4},
		{name: "incomplete and canceled", size: 5, position: 4, offset: 4, want: context.Canceled},
		{name: "bad offset comes before cancellation", size: 5, position: 4, offset: 0, want: ErrUploadOffset},
		{name: "closed comes before bad offset", size: 5, position: 4, offset: 0, closed: true, want: ErrUploadIncomplete},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &Service{disableCapacityReserve: true}
			upload := &PendingUpload{Size: tc.size}
			if !tc.closed {
				upload = newUploadBufferFile(t, t.TempDir(), tc.size)
				if err := upload.file.Truncate(tc.position); err != nil {
					t.Fatal(err)
				}
			}
			upload.written.Store(tc.position)
			part := uploadBufferReadFunc(func([]byte) (int, error) {
				t.Fatal("a rejected or complete upload read its body")
				return 0, io.EOF
			})
			n, err := s.WriteUpload(ctx, upload, tc.offset, part)
			if n != 0 || !errors.Is(err, tc.want) || upload.Offset() != tc.position {
				t.Fatalf("write = (%d, %v), offset %d; want (0, %v), offset %d", n, err, upload.Offset(), tc.want, tc.position)
			}
		})
	}
}

func TestWriteUploadResumesAfterShortRead(t *testing.T) {
	for _, tc := range []struct {
		name         string
		readErr      error
		cancelOnRead bool
		want         error
	}{
		{name: "short EOF", readErr: io.EOF},
		{name: "bytes and broken read", readErr: io.ErrUnexpectedEOF, want: io.ErrUnexpectedEOF},
		{name: "canceled after bytes", cancelOnRead: true, want: context.Canceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			s := &Service{disableCapacityReserve: true}
			upload := newUploadBufferFile(t, t.TempDir(), 10)
			called := false
			part := uploadBufferReadFunc(func(dst []byte) (int, error) {
				if called {
					t.Fatal("read continued after EOF, failure, or cancellation")
				}
				called = true
				if tc.cancelOnRead {
					cancel()
				}
				return copy(dst, "ABC"), tc.readErr
			})
			if n, err := s.WriteUpload(ctx, upload, 0, part); n != 3 || !errors.Is(err, tc.want) || upload.Offset() != 3 {
				t.Fatalf("first write = (%d, %v), offset %d, want 3, %v, offset 3", n, err, upload.Offset(), tc.want)
			}
			rest := strings.NewReader("defghij-not-in-the-file")
			if n, err := s.WriteUpload(context.Background(), upload, 3, rest); n != 7 || err != nil || upload.Offset() != 10 {
				t.Fatalf("resumed write = (%d, %v), offset %d", n, err, upload.Offset())
			}
			if rest.Len() != len("-not-in-the-file") {
				t.Fatalf("read beyond declared size: %d bytes remain", rest.Len())
			}
			requireUploadBufferBytes(t, upload, []byte("ABCdefghij"))
		})
	}
}

func TestWriteUploadKeepsCapacityCheckBeforeWriting(t *testing.T) {
	for _, tc := range []struct {
		name string
		want error
	}{
		{"missing volume", ErrVolumeUnavailable},
		{"reserve rejects the write", ErrInsufficientSpace},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			s := &Service{volumeRoot: dir}
			if errors.Is(tc.want, ErrVolumeUnavailable) {
				s.volumeRoot = filepath.Join(dir, "missing")
			} else {
				admitted, err := capacity.Admits(dir, 2)
				if err != nil {
					t.Fatal(err)
				}
				if admitted {
					t.Skip("emergency reserve is not reached on the temporary filesystem; never fill it in a test")
				}
			}
			upload := newUploadBufferFile(t, dir, 3)
			if _, err := upload.file.WriteAt([]byte{'A'}, 0); err != nil {
				t.Fatal(err)
			}
			upload.written.Store(1)
			part := strings.NewReader("bc")
			n, err := s.WriteUpload(context.Background(), upload, 1, part)
			if n != 0 || !errors.Is(err, tc.want) || upload.Offset() != 1 || part.Len() != 0 {
				t.Fatalf("capacity refusal: wrote %d at offset %d, error %v, unread %d (want zero writes after reading, error %v)",
					n, upload.Offset(), err, part.Len(), tc.want)
			}
			requireUploadBufferBytes(t, upload, []byte("A"))
		})
	}
}

func TestWriteUploadHonorsReadBounds(t *testing.T) {
	for _, tc := range []struct {
		name    string
		size    int
		prefix  int
		windows []int
	}{
		{"small", 16 << 10, 0, []int{16 << 10}},
		{"just below 1 MiB", uploadTestWindow - 1, 0, []int{uploadTestWindow - 1}},
		{"exactly 1 MiB", uploadTestWindow, 0, []int{uploadTestWindow}},
		{"just over 1 MiB", uploadTestWindow + 1, 0, []int{uploadTestWindow, 1}},
		{"8 MiB browser chunk then 16 KiB tail", uploadTestWebChunk + uploadTestTail, uploadTestWebChunk, []int{uploadTestTail}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s := &Service{disableCapacityReserve: true}
			upload := newUploadBufferFile(t, t.TempDir(), int64(tc.size))
			payload := bytes.Repeat([]byte{'A'}, tc.size)
			if tc.prefix != 0 {
				prefix := bytes.NewReader(payload[:tc.prefix])
				if n, err := s.WriteUpload(ctx, upload, 0, prefix); err != nil || n != int64(tc.prefix) || upload.Offset() != n {
					t.Fatalf("first browser chunk = (%d, %v), offset %d", n, err, upload.Offset())
				}
				for j := tc.prefix; j < tc.size; j++ {
					payload[j] = 'B'
				}
			}
			r := bytes.NewReader(append(payload[tc.prefix:], '!'))
			var windows []int
			part := uploadBufferReadFunc(func(dst []byte) (int, error) {
				windows = append(windows, len(dst))
				return r.Read(dst)
			})
			n, err := s.WriteUpload(ctx, upload, int64(tc.prefix), part)
			if err != nil || n != int64(tc.size-tc.prefix) || upload.Offset() != int64(tc.size) || r.Len() != 1 {
				t.Fatalf("last write = (%d, %v), offset %d, unread %d", n, err, upload.Offset(), r.Len())
			}
			if !slices.Equal(windows, tc.windows) {
				t.Fatalf("read buffer windows = %v, want %v", windows, tc.windows)
			}
			requireUploadBufferBytes(t, upload, payload)
		})
	}
}

type uploadBufferReadFunc func([]byte) (int, error)

func (r uploadBufferReadFunc) Read(dst []byte) (int, error) { return r(dst) }

func newUploadBufferFile(t testing.TB, dir string, size int64) *PendingUpload {
	t.Helper()
	file, err := os.CreateTemp(dir, "upload-part-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return &PendingUpload{file: file, Size: size}
}

func requireUploadBufferBytes(t *testing.T, upload *PendingUpload, want []byte) {
	t.Helper()
	got, err := os.ReadFile(upload.file.Name())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("contents do not match: %d bytes read, expected %d", len(got), len(want))
	}
}

// Benchmark allocations in the real file service's write path. Reusing the
// disposable files keeps account setup, transfer records, networking, and final
// fsync out of the measurement. This is not an end-to-end upload benchmark.
func BenchmarkWriteUploadBuffer(b *testing.B) {
	for _, tc := range []struct {
		name   string
		sizes  []int
		repeat int
		prefix int
	}{
		{"small_batch_96", []int{4 << 10, 8 << 10, 16 << 10, 32 << 10, 64 << 10, 136 << 10}, 16, 0},
		{"full_8MiB_chunk", []int{uploadTestWebChunk}, 1, 0},
		{"16KiB_tail_after_8MiB", []int{uploadTestTail}, 1, uploadTestWebChunk},
	} {
		b.Run(tc.name, func(b *testing.B) {
			ctx := context.Background()
			s := &Service{disableCapacityReserve: true}
			dir := b.TempDir()
			data := make([]byte, max(slices.Max(tc.sizes), tc.prefix))
			offset := int64(tc.prefix)
			var source bytes.Reader
			var uploads []*PendingUpload
			var bytesPerOp int64
			for range tc.repeat {
				for _, size := range tc.sizes {
					upload := newUploadBufferFile(b, dir, offset+int64(size))
					if offset != 0 {
						source.Reset(data[:tc.prefix])
						if n, err := s.WriteUpload(ctx, upload, 0, &source); n != offset || err != nil {
							b.Fatalf("setup prefix: wrote %d, error %v", n, err)
						}
					}
					uploads = append(uploads, upload)
					bytesPerOp += int64(size)
				}
			}
			b.SetBytes(bytesPerOp)
			b.ReportAllocs()
			for b.Loop() {
				for _, upload := range uploads {
					upload.written.Store(offset)
					remaining := upload.Size - offset
					source.Reset(data[:remaining])
					if n, err := s.WriteUpload(ctx, upload, offset, &source); n != remaining || err != nil {
						b.Fatalf("write: wrote %d, want %d, error %v", n, remaining, err)
					}
				}
			}
		})
	}
}
