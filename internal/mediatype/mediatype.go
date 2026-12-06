// Package mediatype names the files A-NAS treats as videos and as music, so
// that the media center and music library index the same ones the file
// manager shows as videos and audio (#222).
package mediatype

import (
	_ "embed"
	"encoding/json"
	"path"
	"strings"
)

// The scanner, Web uploader and file preview read the same extension list.
//
//go:embed video-extensions.json
var extensionList []byte

var videoExtensions = func() map[string]bool {
	var extensions []string
	if err := json.Unmarshal(extensionList, &extensions); err != nil {
		panic(err)
	}
	known := make(map[string]bool, len(extensions))
	for _, extension := range extensions {
		known[extension] = true
	}
	return known
}()

// IsVideo reports whether name has a video's extension, in any case.
func IsVideo(name string) bool { return videoExtensions[strings.ToLower(path.Ext(name))] }

// The music library and the file manager read the same audio extensions,
// each with the format the library files it under.
//
//go:embed audio-formats.json
var audioList []byte

var audioFormats = func() map[string]string {
	var formats map[string]string
	if err := json.Unmarshal(audioList, &formats); err != nil {
		panic(err)
	}
	return formats
}()

// AudioFormat is the format of a music file by its extension, in any case,
// or "" when the music library does not index such files.
func AudioFormat(name string) string { return audioFormats[strings.ToLower(path.Ext(name))] }
