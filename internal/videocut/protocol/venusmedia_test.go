package protocol

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A range with no end is answered a piece at a time; any other as asked.
func TestProxyInPieces(t *testing.T) {
	video := make([]byte, 2*proxyPiece+10)
	for i := range video {
		video[i] = byte(i % 251)
	}
	for _, test := range []struct {
		name, ask, says string
		status          int
		from, to        int
	}{
		{"the start", "bytes=0-", "bytes 0-2097151/4194314", http.StatusPartialContent, 0, proxyPiece},
		{"the middle", "bytes=100-", "bytes 100-2097251/4194314", http.StatusPartialContent, 100, 100 + proxyPiece},
		{"less than a piece left", "bytes=4194304-", "bytes 4194304-4194313/4194314", http.StatusPartialContent, 2 * proxyPiece, len(video)},
		{"an end", "bytes=0-4194303", "bytes 0-4194303/4194314", http.StatusPartialContent, 0, 2 * proxyPiece},
		{"the last bytes", "bytes=-10", "bytes 4194304-4194313/4194314", http.StatusPartialContent, 2 * proxyPiece, len(video)},
		{"no range", "", "", http.StatusOK, 0, len(video)},
		{"past the end", "bytes=4194314-", "bytes */4194314", http.StatusRequestedRangeNotSatisfiable, 0, 0},
		{"no number that large", "bytes=9223372036854775807-", "bytes */4194314", http.StatusRequestedRangeNotSatisfiable, 0, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/proxy", nil)
			if test.ask != "" {
				r.Header.Set("Range", test.ask)
			}
			w := httptest.NewRecorder()
			http.ServeContent(w, inPieces(r), "", time.Time{}, bytes.NewReader(video))
			if w.Code != test.status || w.Header().Get("Content-Range") != test.says {
				t.Fatalf("%d, Content-Range %q", w.Code, w.Header().Get("Content-Range"))
			}
			if w.Code != http.StatusRequestedRangeNotSatisfiable && !bytes.Equal(w.Body.Bytes(), video[test.from:test.to]) {
				t.Fatalf("%d bytes, not %d-%d", w.Body.Len(), test.from, test.to)
			}
			if r.Header.Get("Range") != test.ask {
				t.Fatalf("the request was changed: %q", r.Header.Get("Range"))
			}
		})
	}
}
