package family

import (
	"testing"
	"time"
)

func TestBabyPage(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	must(f.store.Join(ctx, mom, "妈妈"))
	wantEqual(t, "no baby", must(f.store.ScreenBaby(ctx)), BabyPage{Age: "还没有添加宝宝", Next: "在家庭中心添加后这里会显示"})
	f.now = *at("2026-12-24 10:00")
	baby := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "王米", Nickname: "小米", Sex: "female", BirthDate: "2025-08-19"}))
	for _, moment := range []struct{ on, title string }{
		{"2025-11-24", "以前的记录"},
		{"2025-11-24", "第一次翻身"},
		{"2025-11-24", "去医院"},
		{"2026-01-24", "第一次吃辅食"},
		{"2026-10-24", "打第二针疫苗"},
		{"2026-09-24", "第一次叫妈妈"},
		{"2026-09-01", "第一次跑"},
		{"2026-12-24", "今天的记录"},
	} {
		f.now = f.now.Add(time.Minute)
		must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindMilestone, OccurredOn: moment.on,
			Milestone: &MilestoneFields{Title: moment.title}}))
	}
	for _, tc := range []struct {
		today string
		want  BabyPage
	}{
		{"2026-11-24", BabyPage{Age: "1 岁 3 个月 5 天", Next: "离 2 岁生日还有 268 天", Moment: "一年前的今天：第一次翻身"}},
		// No year: the most recent month, and none about health.
		{"2026-12-24", BabyPage{Age: "1 岁 4 个月 5 天", Next: "离 2 岁生日还有 238 天", Moment: "3 个月前的今天：第一次叫妈妈"}},
		{"2026-11-25", BabyPage{Age: "1 岁 3 个月 6 天", Next: "离 2 岁生日还有 267 天"}},
		{"2025-08-01", BabyPage{Age: "还没出生", Next: "离满月还有 49 天"}},
		{"2025-08-19", BabyPage{Age: "出生第 1 天", Next: "离满月还有 31 天"}},
		{"2025-09-18", BabyPage{Age: "出生第 31 天", Next: "明天满月"}},
		{"2025-09-19", BabyPage{Age: "1 个月", Next: "今天满月！", Today: true}},
		{"2025-11-26", BabyPage{Age: "3 个月 7 天", Next: "今天满百天！", Today: true}},
		{"2026-08-19", BabyPage{Age: "1 岁", Next: "今天周岁！", Today: true}},
		{"2027-08-18", BabyPage{Age: "1 岁 11 个月 30 天", Next: "明天 2 岁生日"}},
		{"2028-09-01", BabyPage{Age: "3 岁", Next: "离 4 岁生日还有 352 天", Moment: "2 年前的今天：第一次跑"}},
	} {
		f.now = *at(tc.today + " 12:00")
		tc.want.Name = "小米"
		wantEqual(t, tc.today, must(f.store.ScreenBaby(ctx)), tc.want)
	}
}

// What is about health stays off the screen; a title that only shares a
// character with such a word does not.
func TestBabyHealthWords(t *testing.T) {
	for health, titles := range map[bool][]string{
		true:  {"打第二针", "肺炎住院三天", "第一次拉肚子", "吐奶好多", "从床上摔下来", "长到 9KG 了", "身长 75 厘米", "发高烧到 39 度"},
		false: {"苗苗第一次走路", "第一次吃烧麦", "第一次去电影院", "在院子里学走路", "第一次吐泡泡"},
	} {
		for _, title := range titles {
			if got := babyHealth(title); got != health {
				t.Errorf("babyHealth(%q) = %v, want %v", title, got, health)
			}
		}
	}
}

// With several babies the screen shows the one whose milestone is today, or
// one a day in turn, and never a deleted one.
func TestScreenBabyTakesTurns(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	must(f.store.Join(ctx, mom, "妈妈"))
	must(f.store.AddBaby(ctx, mom, BabyFields{Name: "王米", Sex: "female", BirthDate: "2025-08-19"}))
	bean := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "王豆", Sex: "male", BirthDate: "2026-10-25"}))
	shown := func() (names []string) {
		for _, day := range []string{"2026-11-23", "2026-11-24", "2026-11-25"} {
			f.now = *at(day + " 10:00")
			names = append(names, must(f.store.ScreenBaby(ctx)).Name)
		}
		return names
	}
	// 11-25 would be 王米's turn, but is 王豆's first full month.
	wantEqual(t, "shown", shown(), []string{"王米", "王豆", "王豆"})
	wantErr(t, f.store.DeleteBaby(ctx, mom, bean.ID, "王豆"), nil)
	wantEqual(t, "shown without 王豆", shown(), []string{"王米", "王米", "王米"})
}
