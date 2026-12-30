package photos

import (
	"encoding/binary"
	"reflect"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/mediaplay"
)

// How a video plays is decided as in the media center (internal/mediaplay);
// the library describes its videos from what it read at import.
func TestVideosDescribeThemselvesForPlayback(t *testing.T) {
	phone := videoInfo{Container: "mov,mp4,m4a,3gp,3g2,mj2", Codec: "hevc", PixelFormat: "yuv420p10le", Audio: "aac"}
	source := func(threeGPP bool) mediaplay.Source {
		return mediaplay.Source{Container: phone.Container, ThreeGPP: threeGPP,
			Video: &mediaplay.Video{Codec: "hevc", PixelFormat: "yuv420p10le"}, Audio: []mediaplay.Audio{{Codec: "aac", Default: true}}}
	}
	silent := videoInfo{Container: "mpegts", Codec: "h264"}
	for _, tc := range []struct {
		info      videoInfo
		mediaType string
		want      mediaplay.Source
	}{
		{phone, "video/quicktime", source(false)},
		{phone, "video/3gpp", source(true)},
		{silent, "video/mp2t", mediaplay.Source{Container: "mpegts", Video: &mediaplay.Video{Codec: "h264"}}},
	} {
		if got := tc.info.playSource(tc.mediaType); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("playSource(%s) = %+v, want %+v", tc.mediaType, got, tc.want)
		}
	}
}

func TestVideoContainersAreToldApartByTheirFirstBytes(t *testing.T) {
	box := func(kind, brand string) []byte {
		b := make([]byte, sniffHeader)
		binary.BigEndian.PutUint32(b, 24)
		copy(b[4:], kind+brand)
		return b
	}
	transport := make([]byte, sniffHeader)
	transport[0], transport[188] = 0x47, 0x47
	m2ts := make([]byte, sniffHeader)
	m2ts[4], m2ts[196] = 0x47, 0x47
	for header, want := range map[string]string{
		string(box("ftyp", "qt  ")):                                "video/quicktime",
		string(box("ftyp", "isom")):                                "video/mp4",
		string(box("ftyp", "mp42")):                                "video/mp4",
		string(box("ftyp", "3gp4")):                                "video/3gpp",
		string(box("ftyp", "heic")):                                "image/heic",
		string(box("ftyp", "avif")):                                "",
		string(box("ftyp", "crx ")):                                "",
		string(box("moov", "")):                                    "video/quicktime",
		string(box("wide", "")):                                    "video/quicktime",
		"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm":     "video/webm",
		"\x1a\x45\xdf\xa3\xa3\x42\x86\x81\x01\x42\x82\x88matroska": "video/x-matroska",
		"RIFF\x00\x00\x00\x00AVI LIST":                             "video/x-msvideo",
		"RIFF\x00\x00\x00\x00WAVEfmt ":                             "",
		string(transport):                                          "video/mp2t",
		string(m2ts):                                               "video/mp2t",
		"GIF89a":                                                   "",
	} {
		if got := sniffMediaType([]byte(header)); got != want {
			t.Errorf("sniffMediaType(%q) = %q; want %q", header[:min(len(header), 16)], got, want)
		}
	}
}
