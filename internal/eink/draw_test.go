package eink

import (
	"bytes"
	"image"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// fonts loads Noto Sans CJK as the NAS has it, from the Debian package
// fonts-noto-cjk. Without it the drawing tests skip, unless
// ANAS_EINK_FONTS_REQUIRED=1, as CI sets (docs/development/testing.md).
func fonts(t *testing.T) *Fonts {
	t.Helper()
	f, err := LoadFonts(FontDir)
	if err != nil && os.Getenv("ANAS_EINK_FONTS_REQUIRED") != "1" {
		t.Skipf("%v (install fonts-noto-cjk to draw the screens)", err)
	}
	if err != nil {
		t.Fatalf("%v (install fonts-noto-cjk)", err)
	}
	return f
}

func blackIn(picture *image.Gray, area image.Rectangle) int {
	n := 0
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			if picture.GrayAt(x, y).Y < 0x80 {
				n++
			}
		}
	}
	return n
}

func TestBoardPicture(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 11, 27, 10, 5, 0, 0, time.Local)
	rows := []Row{
		{Text: "交停车费", When: "已过期 3 天", Urgent: true},
		{Text: "一件医疗的事", When: "还有 5 天"},
		{Text: "续租房合同十个字", When: "还有 45 天"},
	}
	picture := f.Board(rows, 2, "都处理完了", "buried", "", now)
	if picture.Bounds().Dx() != Width || picture.Bounds().Dy() != Height {
		t.Fatalf("picture is %v", picture.Bounds())
	}
	// The urgent row is white on black: mostly black.
	urgent := image.Rect(margin, rowTop+8, leftWidth-margin, rowTop+rowHeight-24)
	if black, all := blackIn(picture, urgent), urgent.Dx()*urgent.Dy(); black < all*3/4 {
		t.Errorf("the urgent row has %d of %d pixels black", black, all)
	}
	// The other rows are black on white, with words in them.
	plain := image.Rect(margin, rowTop+rowHeight+8, leftWidth-margin, rowTop+2*rowHeight-24)
	if black, all := blackIn(picture, plain), plain.Dx()*plain.Dy(); black == 0 || black > all/3 {
		t.Errorf("a plain row has %d of %d pixels black", black, all)
	}
	// The footer counts the rest; the companion stands in its own column.
	if blackIn(picture, image.Rect(margin, footerY-30, 200, footerY+8)) == 0 {
		t.Error("the footer does not count the rest")
	}
	if blackIn(picture, image.Rect(leftWidth, 0, Width, Height)) == 0 {
		t.Error("the companion is missing")
	}
	again := f.Board(rows, 2, "都处理完了", "buried", "", now)
	if !bytes.Equal(Pack(picture), Pack(again)) {
		t.Error("the same board drew two different pictures")
	}
	if bytes.Equal(Pack(picture), Pack(f.Board(rows, 2, "都处理完了", "buried", "", now.Add(time.Minute)))) {
		t.Error("the time of the update is not on the picture")
	}
}

// A title of ten characters beside the longest deadline is cut short with
// “…” and stops before the deadline.
func TestLongTitleStaysClearOfItsDeadline(t *testing.T) {
	f := fonts(t)
	when := "已过期 365 天"
	picture := f.Board([]Row{{Text: "一二三四五六七八九十", When: when}}, 0, "", "sleep", "", time.Date(2026, 11, 27, 10, 5, 0, 0, time.Local))
	whenX := leftWidth - margin - width(f.face(true, 40), when)
	if gap := image.Rect(whenX-20, rowTop, whenX-2, rowTop+rowHeight-16); blackIn(picture, gap) != 0 {
		t.Errorf("the title runs into the deadline: %d black pixels in %v", blackIn(picture, gap), gap)
	}
	if blackIn(picture, image.Rect(margin, rowTop, margin+120, rowTop+rowHeight-16)) == 0 {
		t.Error("the title is missing")
	}
	if _, words := f.fitLine(true, 56, 32, "一二三四五六七八九十", whenX-24-margin); words == "一二三四五六七八九十" || []rune(words)[len([]rune(words))-1] != '…' {
		t.Errorf("the title reads %q", words)
	}
	if _, words := f.fitLine(true, 56, 32, "交停车费", 400); words != "交停车费" {
		t.Errorf("a short title reads %q", words)
	}
}

// What a picture shows of its words is what Shown* say: two long titles,
// lines or moments that differ only past the “…” are shown alike and drawn
// alike, and short ones are shown whole.
func TestShownWordsAreWhatThePictureShows(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.Local)
	const head = "办理居住证续签需要带上户口本身份证原件复印件"
	a, b := head+"和两张一寸照片", head+"和三张二寸照片"
	cut := func(s string) bool {
		return strings.HasSuffix(s, "…") && strings.HasPrefix(head, strings.TrimSuffix(s, "…"))
	}

	rowsA := []Row{{Text: a, When: "还有 2 天"}, {Text: "交停车费", When: "今天截止", Urgent: true}}
	rowsB := []Row{{Text: b, When: "还有 2 天"}, rowsA[1]}
	shownA, shownB := f.ShownRows(rowsA), f.ShownRows(rowsB)
	if !cut(shownA[0].Text) || shownA[0] != shownB[0] || shownA[1] != rowsA[1] || rowsA[0].Text != a {
		t.Fatalf("rows shown as %+v and %+v", shownA, shownB)
	}
	if !bytes.Equal(Pack(f.Board(rowsA, 0, "", "idle", "", now)), Pack(f.Board(rowsB, 0, "", "idle", "", now))) {
		t.Error("rows shown alike are drawn differently")
	}

	pageA := MorningPage{Date: "12月3日", Weekday: "星期四", Lines: []string{a, "另有 2 件待办"}, Yesterday: "办完" + a}
	pageB := MorningPage{Date: "12月3日", Weekday: "星期四", Lines: []string{b, "另有 2 件待办"}, Yesterday: "办完" + b}
	morningA, morningB := f.ShownMorning(pageA), f.ShownMorning(pageB)
	if !cut(morningA.Lines[0]) || morningA.Lines[1] != "另有 2 件待办" || !strings.HasSuffix(morningA.Yesterday, "…") ||
		!slices.Equal(morningA.Lines, morningB.Lines) || morningA.Yesterday != morningB.Yesterday || pageA.Lines[0] != a {
		t.Fatalf("morning pages shown as %+v and %+v", morningA, morningB)
	}
	if !bytes.Equal(Pack(f.Morning(pageA, "9:00 后换回待办", "idle", "", now)), Pack(f.Morning(pageB, "9:00 后换回待办", "idle", "", now))) {
		t.Error("morning pages shown alike are drawn differently")
	}

	// The baby page is wider: its moment is cut further on.
	babyA := BabyPage{Name: "小米", Age: "1 岁 3 个月 5 天", Next: "还有 9 天满 2 岁"}
	babyB := babyA
	babyA.Moment = "一年前的今天：" + head + a
	babyB.Moment = "一年前的今天：" + head + b
	shownBabyA, shownBabyB := f.ShownBaby(babyA), f.ShownBaby(babyB)
	if !strings.HasSuffix(shownBabyA.Moment, "…") || shownBabyA != shownBabyB || shownBabyA.Name != "小米" || shownBabyA.Next != babyA.Next {
		t.Fatalf("baby pages shown as %+v and %+v", shownBabyA, shownBabyB)
	}
	if !bytes.Equal(Pack(f.Baby(babyA, "", now)), Pack(f.Baby(babyB, "", now))) {
		t.Error("baby pages shown alike are drawn differently")
	}
}

func TestEmptyBoardSaysSo(t *testing.T) {
	f := fonts(t)
	picture := f.Board(nil, 0, "都处理完了", "sleep", "", time.Date(2026, 11, 27, 10, 5, 0, 0, time.Local))
	if blackIn(picture, image.Rect(margin, 180, leftWidth-margin, 250)) == 0 {
		t.Error("an empty board is blank")
	}
}

func TestEveryPoseIsDrawn(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 11, 27, 10, 5, 0, 0, time.Local)
	column := image.Rect(leftWidth, 0, Width, Height)
	for _, pose := range []string{"sleep", "idle", "buried"} {
		inked := blackIn(f.Board(nil, 0, "都处理完了", pose, "", now), column)
		if inked == 0 {
			t.Errorf("pose %s draws nothing", pose)
		}
	}
	if blackIn(f.Board(nil, 0, "都处理完了", "", "", now), column) != 0 {
		t.Error("no pose still drew a companion")
	}
	if bytes.Equal(Pack(f.Board(nil, 0, "都处理完了", "sleep", "", now)), Pack(f.Board(nil, 0, "都处理完了", "idle", "", now))) {
		t.Error("asleep and waiting look the same")
	}
}

func TestBarPicture(t *testing.T) {
	f := fonts(t)
	bar := f.Bar(time.Date(2026, 11, 27, 22, 30, 0, 0, time.Local))
	if bar.Bounds().Dx() != BarWidth || bar.Bounds().Dy() != BarHeight {
		t.Fatalf("bar is %v", bar.Bounds())
	}
	packed := Pack(bar)
	if len(packed) != BarLen {
		t.Fatalf("bar packs to %d bytes, want %d", len(packed), BarLen)
	}
	// White words on black.
	if white := BarLen*8 - blackIn(bar, bar.Bounds()); white == 0 || white > BarLen*8/3 {
		t.Errorf("the bar has %d white pixels", white)
	}
}

func TestPack(t *testing.T) {
	picture := image.NewGray(image.Rect(0, 0, 16, 2))
	for x := range 16 {
		picture.Pix[x] = 0xff // first row white
	}
	picture.Pix[16] = 0xff // second row: only its first pixel white
	picture.Pix[17] = 0x7f // just below half: black
	got := Pack(picture)
	if want := []byte{0xff, 0xff, 0x80, 0x00}; !bytes.Equal(got, want) {
		t.Errorf("Pack = % x, want % x", got, want)
	}
	if len(Pack(image.NewGray(image.Rect(0, 0, Width, Height)))) != PictureLen {
		t.Error("a full picture does not pack to 48000 bytes")
	}
}

// TestDrawBoardSample writes samples when asked, to look at by eye:
// EINK_SAMPLE=/tmp/board.pgm go test ./internal/eink -run Sample writes the
// board there and the morning page next to it, as /tmp/board-morning.pgm.
func TestDrawBoardSample(t *testing.T) {
	path := os.Getenv("EINK_SAMPLE")
	if path == "" {
		t.Skip("set EINK_SAMPLE to write a sample picture")
	}
	f := fonts(t)
	board := f.Board([]Row{
		{Text: "交停车费", When: "已过期 3 天", Urgent: true},
		{Text: "一件医疗的事", When: "明天截止"},
		{Text: "交电费", When: "还有 5 天"},
	}, 2, "都处理完了", "buried", "", time.Now())
	morning := f.Morning(MorningPage{Date: "12月22日", Weekday: "周二", Term: "冬至",
		Lines: []string{"交停车费 已过期 3 天", "另有 4 件待办"}, Urgent: true,
		Yesterday: "办完交燃气费，新来 1 件"}, "9:00 后换回待办", "buried", "", time.Now())
	baby := f.Baby(BabyPage{Name: "小米", Age: "1 岁 3 个月 5 天", Next: "离 2 岁生日还有 268 天",
		Moment: "一年前的今天：第一次翻身"}, "NAS 需要管理员看一下", time.Now())
	for file, picture := range map[string]*image.Gray{path: board, strings.TrimSuffix(path, ".pgm") + "-morning.pgm": morning,
		strings.TrimSuffix(path, ".pgm") + "-baby.pgm": baby} {
		var pgm bytes.Buffer
		pgm.WriteString("P5\n800 480\n255\n")
		pgm.Write(picture.Pix)
		if err := os.WriteFile(file, pgm.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestMorningPicture(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 12, 22, 7, 0, 0, 0, time.Local)
	page := MorningPage{Date: "12月22日", Weekday: "周二", Term: "冬至", Lines: []string{"续车险 已过期 1 天", "另有 4 件待办"},
		Urgent: true, Yesterday: "办完交燃气费，新来 1 件"}
	picture := f.Morning(page, "9:00 后换回待办", "buried", "", now)
	// The solar term sits in a black tag at the top right of the left column.
	if tag := image.Rect(leftWidth-margin-40, 30, leftWidth-margin-4, 60); blackIn(picture, tag) < tag.Dx()*tag.Dy()/2 {
		t.Error("the solar term's tag is missing")
	}
	// The urgent first line is white on black; the second black on white.
	first := image.Rect(margin, morningLineTop+8, leftWidth-margin, morningLineTop+morningLinePitch-16)
	if black, all := blackIn(picture, first), first.Dx()*first.Dy(); black < all*3/4 {
		t.Errorf("the urgent line has %d of %d pixels black", black, all)
	}
	second := image.Rect(margin, morningLineTop+morningLinePitch+4, leftWidth-margin, morningLineTop+2*morningLinePitch-12)
	if black, all := blackIn(picture, second), second.Dx()*second.Dy(); black == 0 || black > all/3 {
		t.Errorf("the second line has %d of %d pixels black", black, all)
	}
	if blackIn(picture, image.Rect(margin, morningYesterday-30, leftWidth-margin, morningYesterday+8)) == 0 {
		t.Error("the yesterday line is missing")
	}
	if bytes.Equal(Pack(picture), Pack(f.Morning(page, "9:00 后换回待办", "buried", "", now.Add(time.Minute)))) {
		t.Error("the time of the update is not on the picture")
	}
	// Lines too long at the smallest size end in “…” inside the left column.
	long := MorningPage{Date: "12月22日", Weekday: "周二",
		Lines:     []string{"一二三四五六七八九十 已过期 365 天，再加二十个字也放不下的说明", "另有 4 件待办"},
		Yesterday: "办完一二三四五六七八九十，新来 99 件，还有更多更多更多更多的字"}
	right := leftWidth - margin
	for _, area := range []image.Rectangle{
		image.Rect(right+1, morningLineTop, leftWidth, morningLineTop+morningLinePitch),
		image.Rect(right+1, morningYesterday-32, leftWidth, morningYesterday+8),
	} {
		if n := blackIn(f.Morning(long, "9:00 后换回待办", "sleep", "", now), area); n != 0 {
			t.Errorf("a long line runs past the left column: %d black pixels in %v", n, area)
		}
	}
	plain := page
	plain.Term = ""
	if blackIn(f.Morning(plain, "9:00 后换回待办", "buried", "", now), image.Rect(leftWidth-margin-40, 30, leftWidth-margin-4, 60)) != 0 {
		t.Error("a day without a solar term still has a tag")
	}
}

func TestBabyPicture(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 11, 24, 10, 5, 0, 0, time.Local)
	page := BabyPage{Name: "小米", Age: "1 岁 3 个月 5 天", Next: "今天周岁！", Today: true, Moment: "一年前的今天：第一次翻身"}
	picture := f.Baby(page, "", now)
	// A milestone today is white on black.
	band := image.Rect(margin, babyNext+8, Width-margin, babyNext+68)
	if black, all := blackIn(picture, band), band.Dx()*band.Dy(); black < all/2 {
		t.Errorf("the milestone today has %d of %d pixels black", black, all)
	}
	plain := page
	plain.Today, plain.Next = false, "离 2 岁生日还有 268 天"
	if black, all := blackIn(f.Baby(plain, "", now), band), band.Dx()*band.Dy(); black == 0 || black > all/3 {
		t.Errorf("a milestone to come has %d of %d pixels black", black, all)
	}
	// Name, age and moment are written; the companion's column has words only.
	for _, area := range []image.Rectangle{image.Rect(margin, 40, 300, 100), image.Rect(margin, 160, 500, 220), image.Rect(margin, 350, 500, 400)} {
		if blackIn(picture, area) == 0 {
			t.Errorf("nothing written in %v", area)
		}
	}
	if bytes.Equal(Pack(picture), Pack(f.Baby(page, "", now.Add(time.Minute)))) {
		t.Error("the time of the update is not on the picture")
	}
	// A moment whose title has the full thirty characters ends in “…” before
	// the right edge.
	long := page
	long.Moment = "两年前的今天：" + strings.Repeat("一二三四五六七八九十", 3)
	if n := blackIn(f.Baby(long, "", now), image.Rect(Width-margin+1, babyMoment-40, Width, babyMoment+10)); n != 0 {
		t.Errorf("a long moment runs off the right edge: %d black pixels", n)
	}
	none := f.Baby(BabyPage{Age: "还没有添加宝宝", Next: "在家庭中心添加后这里会显示"}, "", now)
	if blackIn(none, image.Rect(margin, 160, 500, 220)) == 0 || blackIn(none, image.Rect(margin, babyRule, Width-margin, babyRule+3)) != 0 {
		t.Error("a page without a baby has no words, or a rule under no name")
	}
}

// A notice sits in a black tag at the bottom left, in place of the count of
// the rest on a board and of when the board comes back on the morning page.
func TestNoticeAtTheBottomLeft(t *testing.T) {
	f := fonts(t)
	now := time.Date(2026, 11, 27, 10, 5, 0, 0, time.Local)
	tag := image.Rect(margin, footerY-28, margin+120, footerY+6)
	rows := []Row{{Text: "交电费", When: "还有 5 天"}}
	with := f.Board(rows, 2, "都处理完了", "buried", "NAS 需要管理员看一下", now)
	if black, all := blackIn(with, tag), tag.Dx()*tag.Dy(); black < all/2 {
		t.Errorf("the notice has %d of %d pixels black", black, all)
	}
	if black, all := blackIn(f.Board(rows, 2, "都处理完了", "buried", "", now), tag), tag.Dx()*tag.Dy(); black > all/3 {
		t.Errorf("the count of the rest has %d of %d pixels black", black, all)
	}
	page := MorningPage{Date: "11月27日", Weekday: "周五", Lines: []string{"今天没有要办的事"}, Yesterday: "家里没有新事"}
	if black, all := blackIn(f.Morning(page, "9:00 后换回待办", "sleep", "NAS 需要管理员看一下", now), tag), tag.Dx()*tag.Dy(); black < all/2 {
		t.Errorf("the morning notice has %d of %d pixels black", black, all)
	}
	if black, all := blackIn(f.Baby(BabyPage{Name: "小米", Age: "1 岁"}, "NAS 需要管理员看一下", now), tag), tag.Dx()*tag.Dy(); black < all/2 {
		t.Errorf("the baby notice has %d of %d pixels black", black, all)
	}
}
