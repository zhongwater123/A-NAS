"""卡片描述用的提示词，作为数据（第六版 tag_beats.py 原文），和第一步目录每行的格式。

改描述的提示词只改这里，拼装请求的逻辑在 describe.py。规划的规则不在这里：在 prompts/ 的片段里。
"""

# The first step's catalog: what each line says, in the brief's lineFormat (ops/brief.py). The rules of planning are the
# fragments in prompts/, which root's planner puts in its messages.
LINE_FORMAT = "每行：卡片 id {where}起始时间 时长 | 场景 | 过程（这张卡片里依次发生的事）"

# 卡片描述（本机视觉模型）。
SHOT_SIZES = ["远景", "全景", "中景", "近景", "特写"]
SYSTEM_PROMPT = (
    "你是视频剪辑助理，负责描述素材片段。只根据画面内容回答，"
    "不要猜测画面里看不到的信息。所有文字用简体中文。"
)
# 方案 B's travel-vlog profile: what to look at.
TRAVEL = {
    "key": "travel-vlog", "name": "旅行 vlog",
    "focus": ("- 地点：每个画面在哪里。\n"
           "- 旅程感：出发、在路上、到达、交通工具、行李、地图和路牌。\n"
           "- 人物：出镜的人在做什么，表情和互动。\n"
           "- 亮点：景点的标志性画面、夜景、特别的体验。")}


SUMMARY_CHARS = 80   # a vlog card holds more than a film's: 40 characters left it out

# #416 (2026-11-08 evening): the summary written last. Asked first, it was written before the frames
# were gone through and left out what only some of them show: 01-013's puppet, 01-014's woman in white
# (order_exp.py). process (#416, 2026-11-09): a short ordered list of what happens, between the beats and
# the summary.
# camera (2026-11-16): where the camera is, asked first. Without the old prompt's indoor-or-outdoor question
# ("车厢是室内"), the 4B wrote boats out of the cruise and whale-watch cards and took pj-038's fjord, filmed
# from a boat at the water's level, for a drone; the plan then put it among the flight's shots. Asked from what
# is seen (three wordings tried on 12 cards, three runs each): every boat card 船上, the helicopter's 飞机或直升机里
# (they had been drones), no drone written anywhere; but a lake seen from the shore is still taken for a boat
# (5 of 6), its summary then a boat trip. Data: #626. 室内 (2026-11-16, Insta360):
# a breakfast shot through a restaurant's window had been 地面.
CAMERAS = ["地面", "室内", "车里", "船上", "飞机或直升机里", "无人机航拍", "水里", "看不出"]
PROMPT = (
    "下面 {count} 张图按时间先后取自同一段视频（共 {duration:.0f} 秒），每张图前标了编号和它在这段里的秒数。"
    "请输出 JSON：\n"
    "camera：先判断这一段是在哪里拍的：地面（室外）、室内（房间、餐厅、商店里）、车里、船上、飞机或直升机里、无人机航拍、水里，看不出写看不出。"
    "只按画面里看得见的东西判断：看得见车窗、车头、座椅是车里，在房间、餐厅、商店里隔着窗户拍是室内；看得见舷窗、窗框、玻璃反光或桨叶的影子是飞机或直升机里；"
    "看得见船舷、船头、甲板、栏杆或同船的人是船上；看得见岸、路、栈桥或站在地上的脚下是地面；"
    "只看到水面、山和天空，看不到这些的写看不出，不要猜；看不出时 summary 和 beats 也不要写在船上或航拍；\n"
    "beats：见下面的分组说明；\n"
    "{process}"
    "summary：写完 {before} 再写，按 beats 一句话概括这一段，不超过 {chars} 字，beats 里的关键人物和物件要写到；\n"
    # 2026-11-16: with camera asked first, the 4B copied it into scene (地面, 车里) for 51 of 品杰's 116 cards
    # and 25 of Insta360's 33.
    "scene 是这一段所在的地方，写具体的地点或环境（如街道、餐厅里、教堂前、湖边、峡湾），不要写机位（地面、车里、船上）。"
    "片头片尾字幕、制作人员名单、只有文字或黑屏的画面，what 要写明是字幕、文字或黑屏。\n"
    "这类素材是「{name}」。看片时注意：\n{focus}\n"
)
PROCESS = ("process：写完 beats 再写，按 beats 的先后，用短语写这一段里依次发生的事，"
           "短语个数不超过节拍数，每个短语不超过 10 个字，连着几个节拍是同一件事就合成一个短语；\n")

# One beat a key frame. 2026-11-10 (景别调研): the five shot sizes defined, and shot_size and what read from
# that one frame alone, not with a person seen in another frame.
GROUPED = (
    "这些图是程序在画面变化处取的关键帧，共 {groups} 张，每张是一个节拍，按时间先后排列：{layout}。"
    "beats 按图写，每张图正好一项，顺序和图一致。"
    "shot_size 只看这一张图判断，看画面的主角是环境还是人或物：远景是环境是主角，人很小或没有人（大片风景、城市天际线）；"
    "全景是人和环境都能看得到，人在环境里活动，背后的山、湖、街道仍占画面大部分；中景是人或物成了主角，环境退成背景；"
    "近景是人的上半身或一件物品占满大部分画面；特写是脸、手或物件的局部填满画面。"
    "what 只写这一张图里看得见的主体和动作，不超过 30 字。")
