package domain

import "github.com/zhongwater123/A-NAS/internal/videocutcompute"

// VenusMusicOf is the music of a film of 完整主歌加副歌, the span
// VenusFilmSpan gives, whatever the song's lengths are (VenusLengths leaves
// out one too long for it). False when the song has none.
func VenusMusicOf(structure videocutcompute.Structure) (VenusMusic, bool) {
	span, ok := VenusFilmSpan(structure)
	if !ok {
		return VenusMusic{}, false
	}
	return venusMusicForSpan(structure, span), true
}
