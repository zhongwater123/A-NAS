package memories

import (
	"regexp"
	"strings"
)

// The filters that keep a photo out of every memory before recall
// (memories_pipeline.s3_reason, memories_nsfw.S7_RULE): it stays in the
// library; only the memories leave it out.

// screenshotName is S3's file-name rule (memories_signals.SCREENSHOT_NAME).
var screenshotName = regexp.MustCompile(`(?i)screenshot|screen[ _-]?shot|截屏|截图|屏幕截图`)

// ScreenAspect is S3's page shape: a picture this much taller than wide
// without a capture time is a screen.
const ScreenAspect = 2.0

// ClassifierLine is S7's line for each nudity classifier's P(nsfw).
const ClassifierLine = 0.5

// Screenshot is S3's metadata rule (memories_signals.screenshot): a
// screenshot's file name, any PNG, or a page much taller than wide without
// a capture time.
func Screenshot(name, mediaType string, timed bool, width, height int) bool {
	if screenshotName.MatchString(name) {
		return true
	}
	if mediaType == "image/png" || (mediaType == "" && strings.HasSuffix(strings.ToLower(name), ".png")) {
		return true
	}
	if timed {
		return false
	}
	short, long := min(width, height), max(width, height)
	return short > 0 && float64(long)/float64(short) >= ScreenAspect
}
