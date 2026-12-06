package mediatype

import (
	"encoding/json"
	"strings"
	"testing"
)

// The list is matched against a name's extension in lower case with its dot,
// here and in the Web uploader and file preview, which import it as it is: an
// entry written otherwise would match nothing anywhere.
func TestTheVideoListHoldsLowerCaseExtensions(t *testing.T) {
	t.Parallel()
	var extensions []string
	if err := json.Unmarshal(extensionList, &extensions); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, extension := range extensions {
		if !strings.HasPrefix(extension, ".") || extension != strings.ToLower(extension) || seen[extension] {
			t.Errorf("video-extensions.json has %q; want each extension once, lower case, with its dot", extension)
		}
		seen[extension] = true
	}
}

// The same holds for the audio list's keys; each names a format.
func TestTheAudioListHoldsLowerCaseExtensions(t *testing.T) {
	t.Parallel()
	var formats map[string]string
	if err := json.Unmarshal(audioList, &formats); err != nil {
		t.Fatal(err)
	}
	for extension, format := range formats {
		if !strings.HasPrefix(extension, ".") || extension != strings.ToLower(extension) || format == "" {
			t.Errorf("audio-formats.json has %q: %q; want a lower-case extension with its dot and a format", extension, format)
		}
	}
}

func TestMusicIsKnownByExtensionInAnyCase(t *testing.T) {
	t.Parallel()
	for name, want := range map[string]string{
		"song.FLAC": "flac", "live/track.oga": "ogg", "old.AIF": "aiff", "dsd/track.dff": "dff",
		"film.mp4": "", "notes.mp3.txt": "", "mp3": "",
	} {
		if got := AudioFormat(name); got != want {
			t.Errorf("AudioFormat(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestVideosAreKnownByExtensionInAnyCase(t *testing.T) {
	t.Parallel()
	for name, want := range map[string]bool{
		"film.MKV": true, "show/episode.ts": true, "old.rmvb": true, "dvd/VTS_01_1.VOB": true,
		"photo.jpg": false, "notes.ts.txt": false, "mkv": false,
	} {
		if got := IsVideo(name); got != want {
			t.Errorf("IsVideo(%q) = %v, want %v", name, got, want)
		}
	}
}
