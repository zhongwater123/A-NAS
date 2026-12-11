package family

import (
	"context"
	"testing"
	"time"
)

func TestBabyPage(t *testing.T) {
	day := func(value string) time.Time {
		date, ok := parseDate(value)
		if !ok {
			t.Fatalf("bad date %s", value)
		}
		return date
	}
	f := newFixture(t)
	ctx := context.Background()
	f.now = day("2026-12-24")
	must(f.store.Join(ctx, mom, "妈妈"))
	baby := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "小米", Sex: "female", BirthDate: "2025-08-19"}))
	for _, moment := range []struct{ on, title string }{
		{"2025-11-24", "以前的记录"},
		{"2025-11-24", "第一次翻身"},
		{"2025-11-24", "去医院"},
		{"2026-01-24", "第一次吃辅食"},
		{"2026-10-24", "打第二针疫苗"},
		{"2026-09-24", "第一次叫妈妈"},
		{"2026-12-24", "今天的记录"},
	} {
		f.now = f.now.Add(time.Minute)
		must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindMilestone, OccurredOn: moment.on,
			Milestone: &MilestoneFields{Title: moment.title}}))
	}
	for _, test := range []struct {
		today string
		want  BabyPage
	}{
		{"2026-11-24", BabyPage{Name: "小米", Age: "1 岁 3 个月 5 天", Next: "离 2 岁生日还有 268 天", Moment: "一年前的今天：第一次翻身"}},
		// No year: the most recent month, and none about health.
		{"2026-12-24", BabyPage{Name: "小米", Age: "1 岁 4 个月 5 天", Next: "离 2 岁生日还有 238 天", Moment: "3 个月前的今天：第一次叫妈妈"}},
		{"2026-11-25", BabyPage{Name: "小米", Age: "1 岁 3 个月 6 天", Next: "离 2 岁生日还有 267 天"}},
		{"2025-08-19", BabyPage{Name: "小米", Age: "出生第 1 天", Next: "离满月还有 31 天"}},
		{"2025-09-18", BabyPage{Name: "小米", Age: "出生第 31 天", Next: "明天满月"}},
		{"2025-09-19", BabyPage{Name: "小米", Age: "1 个月", Next: "今天满月！", Today: true}},
		{"2025-11-26", BabyPage{Name: "小米", Age: "3 个月 7 天", Next: "今天满百天！", Today: true}},
		{"2026-08-19", BabyPage{Name: "小米", Age: "1 岁", Next: "今天周岁！", Today: true}},
		{"2027-08-18", BabyPage{Name: "小米", Age: "1 岁 11 个月 30 天", Next: "明天 2 岁生日"}},
		{"2028-09-01", BabyPage{Name: "小米", Age: "3 岁", Next: "离 4 岁生日还有 352 天"}},
		{"2025-08-01", BabyPage{Name: "小米", Age: "还没出生", Next: "离满月还有 49 天"}},
	} {
		f.now = day(test.today).Add(12 * time.Hour)
		got := must(f.store.ScreenBaby(ctx))
		if got != test.want {
			t.Errorf("%s: got %+v, want %+v", test.today, got, test.want)
		}
	}
}

// What is about health stays off the screen; a title that only shares a
// character with such a word does not.
func TestBabyHealthWords(t *testing.T) {
	for title, health := range map[string]bool{
		"打第二针疫苗":    true,
		"肺炎住院三天":    true,
		"第一次拉肚子":    true,
		"吐奶好多":      true,
		"从床上摔下来":    true,
		"体重 9KG":    true,
		"身长 75 厘米":  true,
		"发高烧到 39 度": true,
		"苗苗第一次走路":   false,
		"第一次吃烧麦":    false,
		"第一次去电影院":   false,
		"在院子里学走路":   false,
		"第一次吐泡泡":    false,
	} {
		if got := babyHealth(title); got != health {
			t.Errorf("babyHealth(%q) = %v, want %v", title, got, health)
		}
	}
}

// A store with no baby says so; with several it shows one a day in turn,
// the one whose milestone is today first, and never a deleted one.
func TestScreenBaby(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	must(f.store.Join(ctx, mom, "妈妈"))
	if page := must(f.store.ScreenBaby(ctx)); page != (BabyPage{Age: "还没有添加宝宝", Next: "在家庭中心添加后这里会显示"}) {
		t.Fatalf("no baby: %+v", page)
	}
	f.now = time.Date(2026, 11, 24, 10, 0, 0, 0, time.Local)
	rice := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "王米", Nickname: "小米", Sex: "female", BirthDate: "2025-08-19"}))
	bean := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "王豆", Sex: "male", BirthDate: "2026-10-24"}))
	must(f.store.AddRecord(ctx, mom, rice.ID, RecordInput{Kind: KindMilestone, OccurredOn: "2025-11-24",
		Milestone: &MilestoneFields{Title: "第一次翻身"}}))

	// 11-24 is 王豆's first full month: 王豆 today.
	if page := must(f.store.ScreenBaby(ctx)); page.Name != "王豆" || !page.Today {
		t.Fatalf("on a milestone day: %+v", page)
	}
	seen := map[string]bool{}
	for day := 25; day <= 26; day++ {
		f.now = time.Date(2026, 11, day, 10, 0, 0, 0, time.Local)
		page := must(f.store.ScreenBaby(ctx))
		seen[page.Name] = true
		if again := must(f.store.ScreenBaby(ctx)); again != page {
			t.Fatalf("the page changed within a day: %+v, %+v", page, again)
		}
	}
	if !seen["小米"] || !seen["王豆"] {
		t.Fatalf("two days showed %v", seen)
	}
	if err := f.store.DeleteBaby(ctx, mom, bean.ID, "王豆"); err != nil {
		t.Fatal(err)
	}
	for day := 25; day <= 26; day++ {
		f.now = time.Date(2026, 11, day, 10, 0, 0, 0, time.Local)
		if page := must(f.store.ScreenBaby(ctx)); page.Name != "小米" {
			t.Fatalf("a deleted baby is shown: %+v", page)
		}
	}
	f.now = time.Date(2026, 11, 24, 10, 0, 0, 0, time.Local)
	if page := must(f.store.ScreenBaby(ctx)); page.Moment != "一年前的今天：第一次翻身" {
		t.Fatalf("the moment: %+v", page)
	}
}
