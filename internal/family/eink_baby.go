package family

import (
	"context"
	"strconv"
	"strings"
	"time"
)

// The baby page is what a baby screen shows
// (docs/specs/eink-screens-second-batch.md, “宝宝的今天”): how old a baby
// is, the next automatic milestone and what the family wrote down on this
// day in an earlier year or month. Age and milestones are the family
// center's own (dates.go, milestones.go). It reads babies and records and
// changes none.

// babyHealthWords mark a milestone title about health, which stays off a
// screen in a shared room, as medical to-dos do. Words rather than single
// characters where a character alone is common in other titles: 疫苗 and
// not 苗 (a baby called 苗苗), 发烧 and not 烧 (烧麦), 住院 and 医院 and
// not 院 (电影院, 院子), 呕吐 and not 吐 (吐泡泡), 受伤 and not 伤 (伤心).
// Latin letters are matched in lower case, so 9KG is caught as 9kg.
var babyHealthWords = []string{"针", "疫苗", "打苗", "接种", "发烧", "高烧", "低烧", "退烧", "发热", "体温", "病", "药", "医",
	"住院", "诊", "感冒", "咳", "疹", "炎", "泻", "拉肚子", "呕吐", "吐奶", "黄疸", "摔", "受伤", "伤口", "骨折", "手术",
	"儿保", "体检", "身高", "身长", "体重", "厘米", "公斤", "斤", "cm", "kg", "过敏", "输液"}

// The words of a baby screen without a baby.
const (
	babyNone     = "还没有添加宝宝"
	babyNoneHint = "在家庭中心添加后这里会显示"
)

// BabyPage is what a baby screen says: the baby's name, age, next
// milestone and a moment from this day in the past, empty when there is
// none. Today marks a milestone that is today.
type BabyPage struct {
	Name   string `json:"name"`
	Age    string `json:"age"`
	Next   string `json:"next"`
	Moment string `json:"moment"`
	Today  bool   `json:"today"`
}

// Key names what the page says, as Board.Key does.
func (p BabyPage) Key() string {
	return pictureKey(strings.Join([]string{"baby", p.Name, p.Age, p.Next, p.Moment, strconv.FormatBool(p.Today)}, "\n"))
}

// babyMoment is a milestone a member wrote down.
type babyMoment struct {
	date  time.Time
	title string
}

// ScreenBaby picks the baby a screen shows today and says its page: the
// one whose milestone is today, or else one a day in turn, in the family
// center's order. Deleted babies are left out.
func (s *Store) ScreenBaby(ctx context.Context) (BabyPage, error) {
	babies, err := s.babies(ctx, s.db, false)
	if err != nil {
		return BabyPage{}, err
	}
	today := s.today()
	baby, ok := pickBaby(babies, today)
	if !ok {
		return BabyPage{Age: babyNone, Next: babyNoneHint}, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT occurred_on, title FROM records
WHERE baby_id = ? AND kind = ? AND deleted_at IS NULL AND auto_key IS NULL AND title IS NOT NULL AND title <> ''
ORDER BY occurred_on, created_at, id`, baby.ID, KindMilestone)
	if err != nil {
		return BabyPage{}, err
	}
	defer func() { _ = rows.Close() }()
	var moments []babyMoment
	for rows.Next() {
		var on, title string
		if err := rows.Scan(&on, &title); err != nil {
			return BabyPage{}, err
		}
		if date, ok := parseDate(on); ok {
			moments = append(moments, babyMoment{date, title})
		}
	}
	if err := rows.Err(); err != nil {
		return BabyPage{}, err
	}
	birth, _ := parseDate(baby.BirthDate)
	return babyPage(babyName(baby), birth, moments, today), nil
}

func babyName(baby Baby) string {
	if baby.Nickname != "" {
		return baby.Nickname
	}
	return baby.Name
}

// pickBaby picks among babies with a birth date: the first whose milestone
// is today, or else one a day in turn.
func pickBaby(babies []Baby, today time.Time) (Baby, bool) {
	var born []Baby
	for _, baby := range babies {
		if _, ok := parseDate(baby.BirthDate); ok {
			born = append(born, baby)
		}
	}
	if len(born) == 0 {
		return Baby{}, false
	}
	for _, baby := range born {
		birth, _ := parseDate(baby.BirthDate)
		if next, ok := nextMilestone(birth, today); ok && next.Date.Equal(today) {
			return baby, true
		}
	}
	day := int(today.Sub(time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC)).Hours() / 24)
	return born[day%len(born)], true
}

// babyPage says a baby's page on today.
func babyPage(name string, birth time.Time, moments []babyMoment, today time.Time) BabyPage {
	page := BabyPage{Name: name, Age: babyAge(birth, today), Moment: babyMomentLine(moments, today)}
	if next, ok := nextMilestone(birth, today); ok {
		page.Next, page.Today = milestoneWords(next, today)
	}
	return page
}

// babyAge says how old a baby is: 出生第 5 天, 3 个月 12 天, 1 岁 2 个月 3 天;
// whole years and months without a zero, and no days from three years on.
func babyAge(birth, today time.Time) string {
	age, ok := ageOn(birth, today)
	if !ok {
		return "还没出生"
	}
	if age.Years == 0 && age.Months == 0 {
		return "出生第 " + strconv.Itoa(age.Days+1) + " 天"
	}
	var parts []string
	if age.Years > 0 {
		parts = append(parts, strconv.Itoa(age.Years)+" 岁")
	}
	if age.Months > 0 {
		parts = append(parts, strconv.Itoa(age.Months)+" 个月")
	}
	if age.Days > 0 && age.Years < 3 {
		parts = append(parts, strconv.Itoa(age.Days)+" 天")
	}
	return strings.Join(parts, " ")
}

// nextMilestone is the first of the family center's automatic milestones
// (autoMilestones) on or after today, birth itself left out: 满月, 百天,
// 周岁 or a birthday. A baby not born yet gets the first after birth too:
// autoMilestones stops at the first after the day it is given, which for
// such a baby would be birth itself.
func nextMilestone(birth, today time.Time) (AutoMilestone, bool) {
	from := today
	if birth.After(today) {
		from = birth
	}
	for _, milestone := range autoMilestones(birth, from) {
		if milestone.Key != "birth" && !milestone.Date.Before(today) {
			return milestone, true
		}
	}
	return AutoMilestone{}, false
}

// milestoneWords says how far off a milestone is: 今天周岁！, 明天满月,
// 离 2 岁生日还有 268 天; and whether it is today.
func milestoneWords(milestone AutoMilestone, today time.Time) (string, bool) {
	days := int(milestone.Date.Sub(today).Hours() / 24)
	title, say, gap := milestone.Title, milestone.Title, ""
	if title == "百天" {
		say = "满百天"
	}
	if title != "" && title[0] >= '0' && title[0] <= '9' {
		gap = " "
	}
	switch days {
	case 0:
		return "今天" + gap + say + "！", true
	case 1:
		return "明天" + gap + say, false
	}
	return "离" + gap + title + "还有 " + strconv.Itoa(days) + " 天", false
}

// babyMomentLine finds what was written down on this day: in an earlier
// year on the same date, or else in an earlier month on the same day of
// the month; the most recent of those, and none about health.
func babyMomentLine(moments []babyMoment, today time.Time) string {
	best, bestYears, bestMonths := "", 0, 0
	for _, moment := range moments {
		if !moment.date.Before(today) || babyHealth(moment.title) {
			continue
		}
		months := (today.Year()-moment.date.Year())*12 + int(today.Month()) - int(moment.date.Month())
		switch {
		case moment.date.Month() == today.Month() && moment.date.Day() == today.Day():
			years := months / 12
			if bestYears == 0 || years <= bestYears {
				best, bestYears = yearsAgo(years)+"的今天："+moment.title, years
			}
		case moment.date.Day() == today.Day() && bestYears == 0:
			if bestMonths == 0 || months <= bestMonths {
				best, bestMonths = strconv.Itoa(months)+" 个月前的今天："+moment.title, months
			}
		}
	}
	return best
}

func yearsAgo(years int) string {
	if years == 1 {
		return "一年前"
	}
	return strconv.Itoa(years) + " 年前"
}

func babyHealth(title string) bool {
	title = strings.ToLower(title)
	for _, word := range babyHealthWords {
		if strings.Contains(title, word) {
			return true
		}
	}
	return false
}
