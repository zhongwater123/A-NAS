package protocol

import "testing"

func TestFilmDownloadName(t *testing.T) {
	for in, want := range map[string]string{"  旅行  ": "旅行.mp4", "": "default.mp4", "a/b": "default.mp4", "a\\b": "default.mp4", "one\r\ntwo": "default.mp4"} {
		if got := filmDownloadName(in, "default"); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}
