package domain

// The style a member chose is words for the planning model, not a rule of
// its own (2026-12-02, #778; docs/specs/venus-start-prepare.md, 剪辑风格):
// a preset is a sentence. The member's own words (styleText) are kept but
// not said while the page offers no 自定义 (用户 2026-12-11, #1076): a
// project's settings name them, and no member can see or clear them.

// venusStyleWords are the presets' sentences, without a full stop: the
// planning joins them with ；. 人物优先 and 风景优先 ask for more of a
// kind, never for that kind alone. 时间顺序 says nothing here: it keeps the
// shooting order (VenusStylePlanning), and the default instruction starts with
// 按拍摄时间顺序. 智能推荐 says nothing: the model chooses as it would.
var venusStyleWords = map[string]string{
	VenusStylePeople:  "多用有人物的镜头，风景镜头照样可以用",
	VenusStyleScenery: "多用风景镜头，有人物的镜头照样可以用",
}

// VenusStylePrompt is what the planning prompt says of the chosen style:
// the preset's sentence. 自定义, kept by a project from before 12-11, says
// nothing, as 智能推荐 does, and so do the member's words: when 自定义
// comes back they follow the sentence again, joined by ；
// (docs/decisions/2026-12-03-venus-style-shot-order.md).
func VenusStylePrompt(settings VenusSettings) string {
	return venusStyleWords[settings.Style]
}

// VenusPlanning is what the planning of a project made now is asked: what
// its style asks, or, of a style not open, what 智能推荐 does
// (VenusOpenStyle). The project keeps the style it chose.
func VenusPlanning(settings VenusSettings) JobSettings {
	settings.Style = VenusOpenStyle(settings.Style)
	return VenusStylePlanning(settings)
}

// VenusStylePlanning is what a style asks of the planning, open or not, in the
// terms a VideoCut job already takes (JobSettings, ai/anas_videocut/ops/
// brief.py): the style's words are the member's ask, put after the default
// instruction, and only 时间顺序 keeps the shooting order that instruction
// starts with. The other styles leave the order to the model, which is then
// told to keep each place's shots together (order in
// ai/anas_videocut/prompts/plan-cutting.md). Both are words in the prompt, not
// rules of their own (#778). The job that plans a Venus film takes these
// two fields; the song and the rest are the job's.
func VenusStylePlanning(settings VenusSettings) JobSettings {
	return JobSettings{Ask: VenusStylePrompt(settings), Chronological: settings.Style == VenusStyleChronological}
}
