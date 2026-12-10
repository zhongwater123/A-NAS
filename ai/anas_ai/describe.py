"""Describes a montage card from its key frames (docs/architecture/photo-ai.md, 剪辑中心的分析).

The prompts, the genre and the schema are the prototype's, taken unchanged
from commit 19f2d6db (ai/montage_v8/domain/prompts.py and describe.py) with
one sentence added: not to copy the numbers the frames show, and since
montage-card/v2 (#676) the beats are the caller's groups of key frames, not
one a frame, and since montage-card/v3 the answer lists the key frames
whose lens was blocked by accident (docs/specs/videocut-occlusion.md).
Their version is TEMPLATE; any change to them is another template, and so
another analysis.
The caller sends frames, never a prompt.

The reader's context holds the prompt and the answer. A card with more key
frames than leave the answer its MAX_TOKENS is described from some of them
(fitting, numbered; the reader counts, anas_ai.providers.LlamaReader.describe).
"""

import itertools
import json
import re
import sys

TEMPLATE = "montage-card/v3"
# The genre is fixed: the analysis is shared across projects and members.
GENRE = "TRAVEL"
FEWEST_FRAMES, MOST_FRAMES = 3, 20
# The answer's token budget, as the prototype's (adapters/vision.py).
MAX_TOKENS = 1800
TEMPERATURE = 0.2
# An answer that repeats itself or does not fit the schema is asked again
# with a stronger repeat penalty: the prototype's three tries.
REPEAT_PENALTIES = (1.1, 1.2, 1.3)

# --- The prototype's prompt data (ai/montage_v8/domain/prompts.py at 19f2d6db), unchanged. ---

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
    "beats：见下面的节拍说明；\n"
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

# 2026-11-10 (景别调研): the five shot sizes defined. montage-card/v2 (#676): the caller groups alike key frames
# into a beat, and what tells what happens across a beat's frames; tried on 120 cards and on 60 cards evened out
# to three frames (~/A-NAS-datasets 节拍打标), where it wrote the moves a lone key frame could not show.
GROUPED = (
    "这些图是程序在画面变化处取的关键帧，共 {count} 张，已经按画面分成 {groups} 个节拍，按时间先后排列：{layout}。"
    "beats 按节拍写，每个节拍正好一项，顺序和节拍一致。"
    "shot_size 看这个节拍里画面的主角是环境还是人或物：远景是环境是主角，人很小或没有人（大片风景、城市天际线）；"
    "全景是人和环境都能看得到，人在环境里活动，背后的山、湖、街道仍占画面大部分；中景是人或物成了主角，环境退成背景；"
    "近景是人的上半身或一件物品占满大部分画面；特写是脸、手或物件的局部填满画面。"
    "what 写这个节拍的几张图里连起来发生的事：看得见的主体和动作，不超过 30 字；这几张图里出现过的人和关键物件都要写到。"
    "相邻两个节拍的 what 要写出它们的不同（动作、人物、地方或景别），不要写成一样的话。")

# --- What montage-card/v1 added to the prototype. ---

# Decision 11 of docs/decisions/2026-11-17-montage-center-first-version.md:
# the description reaches a member's assistant, so it does not copy numbers.
# The photo library masks the numbers its rules know before storing it; this
# sentence is all that keeps out plates and short ticket numbers.
NO_NUMBERS = "画面里的证件号、票号、车牌等号码不要转写，写成“号码”即可。"
CARD_PROMPT = PROMPT.replace("what 要写明是字幕、文字或黑屏。\n", "what 要写明是字幕、文字或黑屏。" + NO_NUMBERS + "\n")
assert CARD_PROMPT != PROMPT  # noqa: S101  the sentence must have found its place

# --- What montage-card/v3 added: the key frames whose lens was blocked (docs/specs/videocut-occlusion.md). ---

# Asked after camera and before beats: asked last, it caught 4 of the 9 cards
# blocked over half on the development machine's 485 cards; asked here, all 9
# (docs/research/videocut-occlusion.md). Only the blocked frames are listed:
# nine cards in ten have none, and an item for every frame made the answer
# twice as long. What the answer blames that is part of the scene (a window,
# a shadow) is left to the catalog's words, not to more of this text: told
# that shadows are no occlusion, the model still answered 影子 and lost two
# cards it had caught.
OCCLUDED = ["边缘", "大部分"]
OCCLUSION_BY_CHARS = 20
OCCLUSION = (
    "occlusion：写完 camera 就写，在 beats 之前。逐张看图，判断照片是不是被意外挡住了镜头："
    "拍摄者没注意时，手指、手掌、衣服、包、头发等东西贴在镜头前，通常很模糊、离镜头极近，挡住了本来想拍的东西。"
    "下面这些是正常画面，不算遮挡：自拍时伸进画面的手臂或手、比的手势、拿着的东西；画面里人物自己的头发、帽子、身体；"
    "透过车窗、舷窗拍摄时看到的窗框；船身、栏杆等本来就在场景里的东西；天上的云和雾；玻璃上的反光和倒影。"
    "只把被意外挡住的图写进 occlusion，每项写 image（图的编号）、occluded 和 by；所有图都没被挡住就写 []。"
    "occluded 只能是“边缘”“大部分”之一：边缘=遮挡物只占画面一侧或一角；大部分=遮挡物占了画面一半以上。"
    "by 写遮挡物是什么。")
CARD_PROMPT_V3 = CARD_PROMPT.replace("这类素材是「", OCCLUSION + "这类素材是「")
assert CARD_PROMPT_V3.count(OCCLUSION) == 1  # noqa: S101  before the genre, as tested
PROFILES = {"TRAVEL": TRAVEL}


class InvalidAnswer(ValueError):
    """The answer is not JSON, or does not fit the schema."""


def schema(count, process=True, frames=None):
    """The answer's JSON Schema for count beats of frames key frames (the prototype's describe.schema, with occlusion).

    frames defaults to count, a key frame a beat.
    """
    frames = count if frames is None else frames

    def short(n):
        return {"type": "string", "minLength": 1, "maxLength": n}

    beats = {"type": "array", "minItems": count, "maxItems": count, "items": {"type": "object", "properties": {
        "shot_size": {"type": "string", "enum": SHOT_SIZES}, "what": short(45)}, "required": ["shot_size", "what"]}}
    steps = {"process": {"type": "array", "minItems": 1, "maxItems": count,
                         "items": {"type": "string", "maxLength": 20}}} if process else {}
    occlusion = {"type": "array", "maxItems": frames, "items": {"type": "object", "properties": {
        "image": {"type": "integer", "minimum": 1, "maximum": frames},
        "occluded": {"type": "string", "enum": OCCLUDED},
        "by": {"type": "string", "maxLength": OCCLUSION_BY_CHARS}}, "required": ["image", "occluded", "by"]}}
    props = {"camera": {"type": "string", "enum": CAMERAS}, "occlusion": occlusion, "beats": beats, **steps,
             "summary": short(SUMMARY_CHARS + 20), "scene": short(20)}
    return {"type": "object", "properties": props, "required": list(props)}


def request(offsets, groups, duration, process=True):
    """The prompt as (content, schema, spans).

    content holds ("text", text) and ("image", index) in order; spans are
    each beat's frames, counted from 1. The prototype's describe.request, with
    the frames given by their index among the request's descriptors instead
    of by path.
    """
    profile = PROFILES[GENRE]
    count = max(groups)
    spans = [[k for k, g in enumerate(groups, 1) if g == n] for n in range(1, count + 1)]
    layout = "；".join(f"第 {n} 个节拍：第 {s[0]}–{s[-1]} 张" if len(s) > 1 else f"第 {n} 个节拍：第 {s[0]} 张"
                      for n, s in enumerate(spans, 1))
    text = CARD_PROMPT_V3.format(count=len(offsets), duration=duration, process=PROCESS if process else "",
                              before="process" if process else "beats", chars=SUMMARY_CHARS, name=profile["name"],
                              focus=profile["focus"])
    text += "\n" + GROUPED.format(count=len(offsets), groups=count, layout=layout)
    content = [("text", text)]
    for k, seconds in enumerate(offsets, 1):
        content += [("text", f"第 {k} 张（第 {groups[k - 1]} 个节拍，第 {seconds:.0f} 秒）"), ("image", k - 1)]
    return content, schema(count, process, len(offsets)), spans


def parse(text, answer_schema, spans):
    """The answer in text, checked against answer_schema; InvalidAnswer otherwise.

    As the prototype's describe.check, each beat gets "frames", the first
    and last of its key frames, counted from 1. An occlusion item whose image
    is no key frame's number is dropped and the rest kept: llama-server's
    grammar keeps to the range, a remote describer may not, and one wrong
    number is no reason to lose the card's description.
    """
    fenced = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    try:
        answer = json.loads(fenced.group(1) if fenced else text)
    except ValueError as error:
        raise InvalidAnswer(f"not JSON: {error}") from error
    if isinstance(answer, dict) and isinstance(answer.get("occlusion"), list):
        most = answer_schema["properties"]["occlusion"]["items"]["properties"]["image"]["maximum"]
        items = [item for item in answer["occlusion"]
                 if not (isinstance(item, dict) and "image" in item and not image(item["image"], most))]
        answer["occlusion"] = items if len(items) <= most else heaviest(items)
    check(answer, answer_schema)
    if len(answer["beats"]) != len(spans):
        raise InvalidAnswer(f"{len(answer['beats'])} beats for {len(spans)} groups")
    for n, beat in enumerate(answer["beats"]):
        beat["frames"] = [spans[n][0], spans[n][-1]]
    return answer


def heaviest(items):
    """items with each key frame once, its heaviest item first written kept, in order.

    Only for a list longer than the frames: llama-server's grammar keeps to
    the schema's maxItems, a remote describer that writes one frame over and
    over may not, and the catalog would take the heavier anyway.
    """
    def weight(item):
        return OCCLUDED.index(item["occluded"]) if item.get("occluded") in OCCLUDED else -1

    best = {}
    for item in items:
        if not isinstance(item, dict) or "image" not in item:
            return items  # the check says what is wrong with it
        if item["image"] not in best or weight(item) > weight(best[item["image"]]):
            best[item["image"]] = item
    return [item for item in items if best.get(item["image"]) is item]


def image(value, most):
    """Whether value numbers one of most key frames, from 1."""
    return type(value) is int and 1 <= value <= most


def check(value, sub, where="answer"):
    """Raises InvalidAnswer where value breaks sub: required fields, types, item counts, lengths, enums and integer ranges.

    The prototype checked all but the lengths; llama-server's grammar keeps
    to them too, but an answer is checked here whatever produced it.
    """
    kind = sub.get("type")
    if kind == "object":
        if not isinstance(value, dict):
            raise InvalidAnswer(f"{where} is not an object")
        for key in sub.get("required", []):
            if key not in value:
                raise InvalidAnswer(f"{where} lacks {key}")
        for key, inner in sub.get("properties", {}).items():
            if key in value:
                check(value[key], inner, f"{where}.{key}")
    elif kind == "array":
        if not isinstance(value, list):
            raise InvalidAnswer(f"{where} is not an array")
        if not sub.get("minItems", 0) <= len(value) <= sub.get("maxItems", len(value)):
            raise InvalidAnswer(f"{where} has {len(value)} items")
        for n, item in enumerate(value):
            check(item, sub.get("items", {}), f"{where}[{n}]")
    elif kind == "string":
        if not isinstance(value, str):
            raise InvalidAnswer(f"{where} is not a string")
        if not sub.get("minLength", 0) <= len(value) <= sub.get("maxLength", len(value)):
            raise InvalidAnswer(f"{where} has {len(value)} characters")
        if "enum" in sub and value not in sub["enum"]:
            raise InvalidAnswer(f"{where} is not one of {sub['enum']}")
    elif kind == "integer":
        if type(value) is not int or not sub.get("minimum", value) <= value <= sub.get("maximum", value):
            raise InvalidAnswer(f"{where} is not an integer from {sub.get('minimum')} to {sub.get('maximum')}")


def fitting(offsets, groups, most):
    """The layout of the frames a card is described from when only most fit, as (kept, offsets, groups).

    A card with more key frames than fit is described from most of them,
    spread evenly from its first to its last; kept are their places among the
    card's frames, counted from 0. A beat that keeps none of its frames is
    left out, and the beats after it move up. A card that fits is unchanged.
    """
    count = len(offsets)
    if count <= most:
        return list(range(count)), offsets, groups
    kept = [(2 * k * (count - 1) + most - 1) // (2 * (most - 1)) for k in range(most)]
    beats = sorted({groups[i] for i in kept})
    return kept, [offsets[i] for i in kept], [beats.index(groups[i]) + 1 for i in kept]


def numbered(answer, kept):
    """answer counted among the card's key frames, of which kept were asked about.

    Each beat's "frames" and each occlusion item's "image" are renumbered,
    and "seen" lists the key frames the model saw, from 1: whether more than
    half of a card is blocked counts among them, not among frames it never
    saw (docs/specs/videocut-occlusion.md).
    """
    for beat in answer["beats"]:
        beat["frames"] = [kept[k - 1] + 1 for k in beat["frames"]]
    for item in answer["occlusion"]:
        item["image"] = kept[item["image"] - 1] + 1
    answer["seen"] = [k + 1 for k in kept]
    return answer


def valid_layout(offsets, groups, duration):
    """Whether offsets, groups and duration describe 3 to 20 frames of a card in order.

    offsets are seconds from the card's start, rising; groups count the beats
    from 1, each frame in its predecessor's beat or the next; duration is the
    card's seconds, not before the last frame.
    """
    def number(value):
        return type(value) in (int, float) and -sys.float_info.max <= value <= sys.float_info.max

    if not isinstance(offsets, list) or not isinstance(groups, list) or not number(duration):
        return False
    if not FEWEST_FRAMES <= len(offsets) <= MOST_FRAMES or len(groups) != len(offsets):
        return False
    if not all(number(value) for value in offsets) or not all(isinstance(g, int) and not isinstance(g, bool) for g in groups):
        return False
    if offsets[0] < 0 or any(b < a for a, b in itertools.pairwise(offsets)) or duration < offsets[-1] or duration <= 0:
        return False
    return groups[0] == 1 and all(b - a in (0, 1) for a, b in itertools.pairwise(groups))
