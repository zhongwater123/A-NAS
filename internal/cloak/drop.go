package cloak

import "time"

// California's Delete Request and Opt-out Platform (DROP): one verified
// request reaches every registered data broker. There is no API for
// consumers or agents, and its terms forbid using it for commercial
// purposes, so A-NAS only guides the person through it in their own browser
// and keeps what they record (docs/architecture/cloak.md).

// DropURL is where a Californian files.
const DropURL = "https://privacy.ca.gov/drop/"

// DROP stages a person records.
const (
	DropStarted   = "started"
	DropSubmitted = "submitted"
	DropStatus    = "status"
)

var dropStageState = map[string]string{
	DropStarted:   StateHumanTask,
	DropSubmitted: StateSubmitted,
	DropStatus:    StateAwaitingProcessing,
}

// GuideStep is one step a person takes in DROP.
type GuideStep struct {
	Step   int    `json:"step"`
	Do     string `json:"do"`
	Source string `json:"source,omitempty"`
}

// DropGuide is what VNAS walks a Californian through. Checked against
// CalPrivacy's pages on 2026-12-11 (how DROP works, the DROP FAQ, and how
// brokers process requests).
var DropGuide = []GuideStep{
	{1, "在自己的浏览器里打开 " + DropURL + "，点 Start / 开始。这一步只能本人做，NAS 不替你登录、不替你提交。", "https://privacy.ca.gov/drop/how-drop-works"},
	{2, "按页面要求核实你是加州居民（加州的身份核实，可能要证件或手机）。这是州政府的要求，NAS 碰不到。", "https://privacy.ca.gov/drop/how-drop-works"},
	{3, "填姓名、出生日期、邮编；可以再加你用过的邮箱、电话和别的名字（档案里有，可以对照着填）。只填你自己的，一次只给一个人提交。", "https://privacy.ca.gov/2026/10/drop-faq-blog/"},
	{4, "提交删除请求。之后经纪商每 45 天（2027-01-01 起每 30 天）来取一次请求，并在同样的期限内删完。", "https://privacy.ca.gov/drop-for-data-brokers/process-drop-requests/"},
	{5, "截下提交成功的页面或状态页，存进个人空间，告诉 VNAS“把 DROP 截图入账”，它会请你在卡片上确认。", ""},
	{6, "到了提醒的日子，回 DROP 看各家经纪商的处理情况，再截一张入账。DROP 不删公共记录里的资料，查人网站上可能还留着。", "https://privacy.ca.gov/2026/07/drop-data-broker-deletions-how-do-they-work/"},
}

// ab883 is when brokers' DROP cycle shrinks from 45 to 30 days (AB 883,
// signed 2026-09-27).
var ab883 = time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)

// dropCycle is how often brokers must collect and act on DROP requests on a
// given day.
func dropCycle(on time.Time) time.Duration {
	if day(on).Before(ab883) {
		return 45 * 24 * time.Hour
	}
	return 30 * 24 * time.Hour
}

// dropUnfinished is how long a started filing waits before a reminder.
const dropUnfinished = 7 * 24 * time.Hour

// nextDropCheck is when a person is reminded to look at their DROP status
// after recording a stage at at; zero when nothing is due.
func nextDropCheck(stage string, at time.Time) time.Time {
	switch stage {
	case DropStarted:
		return at.Add(dropUnfinished)
	case DropSubmitted, DropStatus:
		return at.Add(dropCycle(at))
	}
	return time.Time{}
}
