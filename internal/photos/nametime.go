package photos

import (
	"regexp"
	"strconv"
	"time"
)

var (
	// A date and time a phone, camera or app stamps into the file name:
	// IMG_20240613_142009.jpg, VID_20240613_142009.mp4,
	// PXL_20240613_142009123.jpg, IMG20240613142009.jpg,
	// Screenshot_2024-06-13-14-20-09-123.png, 微信图片_20240613142009.jpg.
	nameDateTime = regexp.MustCompile(`(?:^|\D)((?:19|20)\d\d)[-_.]?(\d\d)[-_.]?(\d\d)[-_ T.]?(\d\d)[-_.:]?(\d\d)[-_.:]?(\d\d)`)
	// WeChat names a saved picture by when it saved it, in Unix milliseconds:
	// mmexport1718259609000.jpg, wx_camera_1718259609000.jpg.
	nameUnixMilli = regexp.MustCompile(`(?:mmexport|wx_camera_)(\d{13})(?:\D|$)`)
)

// takenAtFromName reads when a photo or video was taken from its file name,
// for originals whose metadata does not say. A date and time are the
// device's wall clock, read in location. A name whose numbers are not a real
// time, or one later than now, gives the zero time.
func takenAtFromName(name string, location *time.Location, now time.Time) time.Time {
	var at time.Time
	if match := nameUnixMilli.FindStringSubmatch(name); match != nil {
		milli, err := strconv.ParseInt(match[1], 10, 64)
		if err != nil {
			return time.Time{}
		}
		at = time.UnixMilli(milli)
	} else if match := nameDateTime.FindStringSubmatch(name); match != nil {
		var parts [6]int
		for i := range parts {
			parts[i], _ = strconv.Atoi(match[i+1])
		}
		at = time.Date(parts[0], time.Month(parts[1]), parts[2], parts[3], parts[4], parts[5], 0, location)
		// time.Date normalises 2024-02-30 to March; such a name is not a time.
		if at.Year() != parts[0] || int(at.Month()) != parts[1] || at.Day() != parts[2] ||
			at.Hour() != parts[3] || at.Minute() != parts[4] || at.Second() != parts[5] {
			return time.Time{}
		}
	}
	if at.IsZero() || at.Year() < 1990 || at.After(now.Add(24*time.Hour)) {
		return time.Time{}
	}
	return at
}
