"""Titles and storylines for the album-memories experiment: G1-G4 (development only).

The cards as decided (docs/research/photo-memories-offline-experiment.md, section 40 个点;
what the owner reviews changed is in docs/research/photo-memories-owner-review-2026-12.md):

- G1 template titles: one set of phrasings per story kind, filled only with
  facts recall and the signals gave; a field that does not qualify falls back
  to a coarser phrasing, the last one only the date. A person is named when in
  at least half the picks (at most two), a city when it holds 60% of the
  located picks and, for events, is not a home city. Two or three phrasings per
  kind, one picked by a hash of the story key, so a story keeps its title.
- G2 captions: the delivered Qwen3.5-4B writes one sentence (at most 30
  characters) for each of 3-5 key photos of stories about to be shown, from
  the 512 px thumbnail, temperature 0, never guessing names or relations.
- G3 planning: the same model, text only, reads a card of facts and returns
  JSON: a title, a subtitle and 1-5 segments, each naming key photos p1-p5 and
  a weight 1-10. It writes no durations and picks no cover (K5 does).
- G4 checks: the output's names, places and numbers must all be on the card,
  and it must hold no ID, bank card or phone number; any failure sends it back
  once with the list, a second failure falls back to the template.

Numbers in UI text follow the product's style, a space between digits and
Chinese ("7 个月 14 天", web/src/family/format.ts).

    python -m eval.memories_titles blind-sheet --results titles.json --out sheet.csv
    python -m eval.memories_titles blind-score --sheet sheet.csv --judged judged.csv
"""

import argparse
import base64
import csv
import dataclasses
import difflib
import hashlib
import ipaddress
import json
import math
import os
import re
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta

from eval.memories_types import wilson_lower

TITLE_MAX = 16
# Asked for in the prompt, below TITLE_MAX: the schema cuts a longer title mid-word
# ("2009 阿姆斯特丹、布拉格、伦" in the stage 5 run).
TITLE_HINT = 12
# 24 was too short: it dropped the person from "2023 年 5 月 3 日 · 白鹭 · 和小明".
SUBTITLE_MAX = 28
# As TITLE_HINT: with dates barred from titles the model put them in the subtitle,
# and half of those were cut ("2013 年 2 月 5 日全家在市中心与华盛顿的愉快一").
SUBTITLE_HINT = 20
LINE_MAX = 30
LINE_HINT = 24  # as TITLE_HINT: the schema cuts a longer line ("……拿着龙虾，黑")
# The schema lets the model run this far past each limit, so it finishes the words
# it started; words() then takes out dates and cuts at a comma, and G4 sends back
# what is still too long. At the limits themselves the schema cut mid-word.
SCHEMA_SLACK = 12
SEGMENTS_MAX = 5
PEOPLE_SHARE = 0.5
PLACE_SHARE = 0.6
PEOPLE_MAX = 2


@dataclasses.dataclass
class StoryFacts:
    """What G1 and G3 may say about a story; nothing else may appear in a title."""

    kind: str  # on_this_day, event, person_recent, person_together, person_years, theme, trip
    key: str
    today: date
    start: datetime
    end: datetime
    photos: int  # picks
    people: list[tuple[str, int]] = dataclasses.field(default_factory=list)  # named, not hidden: (name, picks with them)
    cities: list[tuple[str, int]] = dataclasses.field(default_factory=list)  # (city, located picks there)
    provinces: list[tuple[str, int]] = dataclasses.field(default_factory=list)
    located: int = 0  # picks with a place
    home_cities: frozenset[str] = frozenset()
    label: str | None = None  # theme: the label's Chinese name
    subjects: list[str] = dataclasses.field(default_factory=list)  # person stories: R3's person (and the second)
    destinations: list[str] = dataclasses.field(default_factory=list)  # trip: cities by days, Chinese names only
    # Trip: days at each destination, in the same order; the card shows them so a one-day
    # stop (an airport on the way) does not read as a destination. Empty: not known.
    destination_days: list[int] = dataclasses.field(default_factory=list)
    days: int | None = None  # trip: local days spanned
    countries: list[str] = dataclasses.field(default_factory=list)  # trip: countries by days, Chinese names
    # Trip: the library's Nth trip with this main destination (R5), and
    # the start of the one before; set from 2 on. The card says it so a title may say
    # 又到{城市} instead of a first-time {城市}之旅; never 回老家, which no photo shows.
    visit: int | None = None
    previous_visit: datetime | None = None
    # Trip: the level A's naming gave the main destination: place (a town), admin2 (a
    # prefecture-level city, a Taiwan county or city), region (Hong Kong, Macao) or admin1
    # (it fell back to a province or state). An admin1 name (卡拉斯区) stays on the card as
    # a fact but does not name the trip in the template: the country does.
    main_level: str | None = None


@dataclasses.dataclass
class KeyPhoto:
    ref: str  # p1-p5 on the card
    key: str
    taken_at: datetime | None
    score: float | None  # K1, 0-1
    people: list[str] = dataclasses.field(default_factory=list)
    caption: str | None = None  # G2, or the structured description when G2 has none
    latitude: float | None = None  # for the season check; not on the card
    longitude: float | None = None  # with utc_offset, for the time-of-day check
    utc_offset: int | None = None  # minutes; only a phone writes it, and its clock is set by the network


# --- G1 ---------------------------------------------------------------------
def ymd(when):
    return f"{when.year} 年 {when.month} 月 {when.day} 日"


def md(when):
    return f"{when.month} 月 {when.day} 日"


def named_people(facts):
    """Names in at least PEOPLE_SHARE of the picks, most pictured first."""
    if not facts.photos:
        return []
    qualified = [(count, name) for name, count in facts.people if count >= PEOPLE_SHARE * facts.photos]
    return [name for _count, name in sorted(qualified, key=lambda item: (-item[0], item[1]))]


def people_phrase(names):
    if not names:
        return None
    if len(names) <= PEOPLE_MAX:
        return "和".join(names)
    return f"{names[0]}、{names[1]}等 {len(names)} 人"


def place_phrase(facts, leave_out_home=False):
    """The city holding PLACE_SHARE of the located picks, else such a province, else None."""
    for found in (facts.cities, facts.provinces):
        if facts.located and found:
            name, count = max(found, key=lambda item: (item[1], item[0]))
            if count >= PLACE_SHARE * facts.located:
                if leave_out_home and name in facts.home_cities:
                    return None
                return name
    return None


def variant(key, count):
    return int(hashlib.sha256(key.encode()).hexdigest()[:8], 16) % count


def joined(*parts):
    return " · ".join(part for part in parts if part)


def ladder(facts):
    """[(title, subtitle)] from the richest phrasing down to the date alone."""
    people = people_phrase(named_people(facts))
    year = f"{facts.start.year} 年"
    kind = facts.kind
    if kind == "on_this_day":
        n = facts.today.year - facts.start.year
        place = place_phrase(facts)
        titles = [f"{n} 年前的今天", f"{facts.start.year} 年的今天"]
        title = titles[variant(facts.key, len(titles))]
        with_people = None if not people else f"和{people}" if len(named_people(facts)) == 1 else people
        return [(title, joined(ymd(facts.start), place, with_people)),
                (title, joined(ymd(facts.start), place)), (title, ymd(facts.start))]
    if kind == "event":
        place = place_phrase(facts, leave_out_home=True)
        steps = []
        if people:
            alone = len(named_people(facts)) == 1
            options = [f"{people}的 {md(facts.start)}", f"和{people}的一天" if alone else f"{people}的一天"]
            steps.append(options[variant(facts.key, len(options))])
        if place:
            options = [f"在{place}的一天", f"{place}的 {md(facts.start)}"]
            steps.append(options[variant(facts.key, len(options))])
        steps.append(ymd(facts.start))
        return [(title, joined(year if title != ymd(facts.start) else None, f"{facts.photos} 张")) for title in steps]
    if kind == "person_recent":
        person = facts.subjects[0]
        options = [f"最近的{person}", f"{person}的近况"]
        title = options[variant(facts.key, len(options))]
        span = f"{md(facts.start)} 到 {md(facts.end)}"
        return [(title, joined(span, f"{facts.photos} 张")), (title, span)]
    if kind == "person_together":
        a, b = facts.subjects[:2]
        options = [f"{a}和{b}", f"{a}与{b}"]
        return [(options[variant(facts.key, len(options))], f"{year}的合照")]
    if kind == "person_years":
        person = facts.subjects[0]
        span = f"{facts.start.year}–{facts.end.year}"
        options = [f"{person}这些年", f"{person}的 {facts.end.year - facts.start.year + 1} 年"]
        return [(options[variant(facts.key, len(options))], span), (f"{person}这些年", span)]
    if kind == "theme":
        months = (f"{facts.start.month} 月" if facts.start.month == facts.end.month
                  else f"{facts.start.month}–{facts.end.month} 月")
        options = [f"{facts.start.year} 年的{facts.label}", f"{facts.label}，{facts.start.year} 年"]
        return [(options[variant(facts.key, len(options))], joined(f"{facts.photos} 张", months))]
    if kind == "trip":
        dest = [] if facts.main_level == "admin1" else main_destinations(facts)
        when = f"{facts.start.year} 年 {facts.start.month} 月"
        subtitle = joined(when, f"{facts.days} 天" if facts.days else None)
        steps = []
        if dest and facts.visit and facts.visit >= 2:
            steps.append(f"又到{dest[0]}")
        if len(dest) == 1:
            steps.append(f"{dest[0]}之旅")
        elif len(dest) == 2:
            steps.append(f"{dest[0]}、{dest[1]}")
        elif len(dest) > 2:
            steps.append(f"{dest[0]}等 {len(dest)} 地")
        province = place_phrase(dataclasses.replace(facts, cities=[]))
        if province:
            steps.append(f"{province}之旅")
        if len(facts.countries) == 1:
            steps.append(f"{facts.countries[0]}之旅")
        elif len(facts.countries) >= 2:
            steps.append(f"{facts.countries[0]}、{facts.countries[1]}之旅")
        steps.append(f"{when}的旅行")
        return [(title, subtitle) for title in steps]
    raise ValueError(f"unknown story kind {kind}")


def template_title(facts):
    """G1: the first phrasing of the ladder that fits the length limits."""
    steps = ladder(facts)
    for title, subtitle in steps:
        if len(title) <= TITLE_MAX and len(subtitle) <= SUBTITLE_MAX:
            return title, subtitle
    title, subtitle = steps[-1]
    return title[:TITLE_MAX], subtitle[:SUBTITLE_MAX]


# "Why today" (K4 names the kind of timing; G1 only phrases it).
REASONS = {"anniversary": "{n} 年前的这几天", "on_this_day": "{n} 年前的今天", "recent": "最近", "long_unseen": "好久没看到了"}


def reason(timing, facts):
    phrase = REASONS.get(timing)
    return None if phrase is None else phrase.format(n=facts.today.year - facts.start.year)


def template_segments(key_photos):
    """The fallback storyline: key photos by capture time, one each, equal weights."""
    ordered = sorted(key_photos, key=lambda p: (p.taken_at is None, p.taken_at or datetime.min, p.ref))
    return [{"photos": [photo.ref], "line": "", "weight": 5} for photo in ordered]


# --- G2 ---------------------------------------------------------------------
CAPTION_PROMPT = ("用一句中文描述这张照片：谁在做什么、在什么场景。不超过 30 个字。"
                  "不要猜人的名字、年龄或彼此的关系，不要写出画面里的号码或文字，只写看得见的东西。")
# Asked again for a photo whose first description guesses what a person thinks or
# what they are doing it for (GUESSED below): someone standing still "gazes into the
# distance", people at computers "work in a meeting room".
# On camroll the gaze words were doubtful in
# 3 of 3; asked again this way, 2 became what the photo shows (低头看着脚下的石头, 手扶着
# 岩壁) and 1 "望向窗外". A vaguer true line costs less than a wrong one.
CAPTION_PROMPT_VISIBLE = ("用一句中文描述这张照片里看得见的人、动作和东西，以及在什么场景。不超过 30 个字。"
                          "动作只写一眼看得出的，比如坐着、站着、低着头、倚着栏杆、看着手机、围着桌子；"
                          "人心里在想什么、为了什么做这件事、望向哪里，房间是做什么用的，都不要猜。只写画面里有的，不写没有的。"
                          "不要猜人的名字、年龄或彼此的关系，不要写出画面里的号码或文字。")
CAPTION_TOKENS = 60
LOOK_TOKENS = 400
PLAN_TOP_K = 20


def loopback(host):
    """Whether a URL's host is this machine itself."""
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host or "").is_loopback
    except ValueError:
        return False


class LlamaClient:
    """llama-server's OpenAI-compatible chat endpoint, as the Worker calls it
    (temperature 0, Qwen's thinking turned off).

    Hand-written on purpose (root AGENTS.md asks for the reason): it is one POST and
    one field read with the standard library, as anas_ai.providers and eval.ocr already
    call llama-server. An OpenAI client is not in requirements.in; adding it would change
    the AI runtime's lock and ID for an experiment, and the body is mostly llama-server's
    own fields (cache_prompt, chat_template_kwargs, top_k) that such a client passes
    through as extra_body unchecked anyway.

    The photos it is sent are private libraries', so a URL that is not this machine
    is refused unless the caller says allow_remote."""

    def __init__(self, url, timeout=120, allow_remote=False):
        host = urllib.parse.urlsplit(url).hostname
        if not allow_remote and not loopback(host):
            raise ValueError(f"{host} is not this machine: photos would leave it (allow_remote / --allow-remote-model)")
        self.url = url.rstrip("/") + "/v1/chat/completions"
        self.timeout = timeout

    def chat(self, content, max_tokens, schema=None):
        body = {"messages": [{"role": "user", "content": content}], "temperature": 0, "max_tokens": max_tokens,
                "cache_prompt": False, "chat_template_kwargs": {"enable_thinking": False}}
        if schema is not None:
            body["response_format"] = {"type": "json_schema", "json_schema": {"name": "plan", "schema": schema}}
            # llama.cpp checks the grammar against every candidate token; with Qwen's
            # 248k vocabulary that made a plan take 500 s on the dev machine. Greedy
            # decoding picks among the top few anyway: top_k 20 gave the same answer
            # in 37 s (stage 5 trial, 2026-11-13).
            body["top_k"] = PLAN_TOP_K
        request = urllib.request.Request(self.url, json.dumps(body).encode(), {"Content-Type": "application/json"})  # noqa: S310  the local llama-server's http port
        with urllib.request.urlopen(request, timeout=self.timeout) as response:  # noqa: S310  a local llama-server
            return json.load(response)["choices"][0]["message"]["content"]

    def look(self, jpeg, text, schema, max_tokens=None):
        content = [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}},
                   {"type": "text", "text": text}]
        return self.chat(content, max_tokens or LOOK_TOKENS, schema)

    def caption(self, jpeg, prompt=CAPTION_PROMPT):
        content = [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}},
                   {"type": "text", "text": prompt}]
        return self.chat(content, CAPTION_TOKENS).strip()


def structured_description(when, place, people, labels):
    """The caption without a model: date, city, named people, AI labels.
    No part of the day: stage 5 v3 judged nine stories untrue on the one the clock
    gave (0:49 "清晨"; a daylight photo whose camera clock said 2:13 became "晨光";
    a lake at 20:13 in July, still light, became "夏夜"). A time of day may only
    come from what a photo shows, its description (see time_problems)."""
    parts = [md(when) if when else None, place,
             "和".join(people) if people else None, "、".join(labels) if labels else None]
    return "，".join(part for part in parts if part)


# --- G3 ---------------------------------------------------------------------
# The main thread first: every story should have one, and the details matter less.
# Written before the title, so the title is about it; never shown. 无 when the photos
# share none: the story is marked for showing less often, not dropped (not yet decided).
THEME_HINT = 12
NO_THEME = ("无", "没有", "无主线", "没有主线")
# Asked as a choice first: given only a free theme, the model always found one
# ("城市里的平常一天" for a bowl of noodles, a key ring and a bike rack, photos
# that tell no story).
MAINLINES = ("一件事", "一段行程", "一种氛围", "说不出")
# The enum did not help: in the full run the model never chose 说不出, not even for a dinner, a
# toy box and a bar stool, and called them a day of random shots (随拍). Such a theme counts as none.
NO_THEME_WORDS = ("随拍", "随手拍")

PLAN_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["mainline", "theme", "title", "subtitle", "segments"],
    "properties": {
        "mainline": {"type": "string", "enum": list(MAINLINES)},
        "theme": {"type": "string", "minLength": 1, "maxLength": THEME_HINT + SCHEMA_SLACK},
        "title": {"type": "string", "minLength": 1, "maxLength": TITLE_MAX + SCHEMA_SLACK},
        "subtitle": {"type": "string", "maxLength": SUBTITLE_MAX + SCHEMA_SLACK},
        "segments": {"type": "array", "minItems": 1, "maxItems": SEGMENTS_MAX, "items": {
            "type": "object", "additionalProperties": False, "required": ["photos", "line", "weight"],
            # One photo a segment: with two, the line joined them into one scene that
            # never was (the food of two tables on one table).
            "properties": {"photos": {"type": "array", "minItems": 1, "maxItems": 1, "items": {"type": "string"}},
                           "line": {"type": "string", "maxLength": LINE_MAX + SCHEMA_SLACK},
                           "weight": {"type": "integer", "minimum": 1, "maximum": 10}}}},
    },
}

def plan_schema(refs):
    """PLAN_SCHEMA with photos limited to this card's refs, so the grammar cannot
    name a photo the card does not have (the trial saw p4-p19 on a 3-photo card)."""
    schema = json.loads(json.dumps(PLAN_SCHEMA))
    items = schema["properties"]["segments"]["items"]["properties"]["photos"]
    items["items"] = {"type": "string", "enum": list(refs)}
    items["uniqueItems"] = True
    return schema


# Not "家庭相册": the words primed 一家人 / 全家 / 家庭 into stories whose photos
# show no family (stage 5: 47 of 76 date-and-place-only stories, 15 of 89 captioned).
PLAN_RULES = (f"为下面这组照片的回忆写标题和故事线。只输出 JSON。"
              "先判断主线 mainline：这组照片合起来是“一件事”（一场聚会、一顿饭、一场演出），“一段行程”（出发、赶路、游玩），"
              "“一种氛围”（同一种景色或光线），还是“说不出”（只是同一天随手拍的几样东西，彼此没有关系）。"
              f"再把主线写成一个短语放进 theme（{THEME_HINT} 个字以内），说不出就写“无”。"
              "主线只从照片里看得出的东西归纳，不编照片看不出的先后和原因（最后一顿、临别、为了……）。"
              f"title 4–{TITLE_HINT} 个字（不要超过 {TITLE_MAX} 个字），subtitle {SUBTITLE_HINT} 个字以内（不要超过 {SUBTITLE_MAX} 个字），"
              "两者都围绕主线写这组照片的整体，不要用顿号把每张照片里的东西逐个列出来（“风筝、长椅与喷泉”就是罗列）；"
              "说不出主线时，就写这一天的时间、地点和大致的样子；"
              "也不要把不同照片里的人和景拼成同一个场景（攀岩的人和走路的人不在同一张照片里，就不能写成一起走）；"
              "照片描述里的店名、招牌上的字、菜名和背景里的场所，都不要写进 title 和 subtitle。"
              f"segments 1–{SEGMENTS_MAX} 段，按播放顺序，只给能撑起主线的照片各写一段，可以少于照片数，和主线无关的照片不写；"
              f"每段用 photos 写一张卡片里的照片编号、line 一句话（{LINE_HINT} 个字以内，不要超过 {LINE_MAX} 个字）"
              "写这张照片在主线里是哪一刻，不必把照片描述照抄一遍；weight 1–10 的整数（要交代、要停留的大）。"
              "每段只放一张照片。"
              "只用卡片里出现的名字、地名和数字，不编事件，不写时长，不用表情符号。"
              "画面里有什么只能照卡片里的照片描述写；卡片没写画面内容，就只写时间和地点，不要猜。"
              "地名照卡片原样写，不要翻译；照片描述没写的数量（几个人、几只）不要写。"
              "照片描述没写的人物关系（一家人、全家、夫妻、亲子、我们）不要写；"
              "照片描述没写的时段（清晨、傍晚、夜里）也不要写。"
              "人在想什么、为了什么做事，照片里看不出来，不要写；只写看得见的动作和东西（坐在电脑前、倚着栏杆）。"
              "每段的 line 只写一张照片里看得到的内容，不要把不同照片里的人和景拼进同一句。"
              "地名和画面写在一起时，用那张照片自己的地点，不要把一张照片的地点安到另一张照片的内容上。"
              "节日名（圣诞、春节、中秋……）只在卡片日期就是那个节日时才写，照片里有节日装饰不等于那天过节，写看得见的装饰（圣诞树、花环）。"
              "写吃的就写是什么食物（面、火锅、蛋糕），不写勺子、筷子这些餐具。"
              "类型是 event 时，跨过零点也是一件事，不写“两日行”“两天游”；写“次日”“第二天”，后面只能跟那天的照片里有的东西。"
              "标题和副标题都不写几月几日，日期会单独显示；国家只能用卡片里写的。")


def card(facts, key_photos, template):
    """G3's input: the facts as plain text, photos only as p1-p5."""
    names = named_people(facts)
    lines = [f"类型：{facts.kind}", f"日期：{ymd(facts.start)}" + ("" if facts.start.date() == facts.end.date() else f" 到 {ymd(facts.end)}")]
    if facts.kind == "on_this_day":
        lines.append(f"距今：{facts.today.year - facts.start.year} 年")
    place = place_phrase(facts)
    if place:
        # Most photos in one district, all key photos in another:
        # the card's one place over descriptions all naming the other read as a mismatch.
        elsewhere = [name for name in dict.fromkeys(
            found.group(1) for found in (PHOTO_PLACE.match(photo.caption or "") for photo in key_photos) if found)
            if name != place]
        if elsewhere and not any(PHOTO_PLACE.match(photo.caption or "") and PHOTO_PLACE.match(photo.caption).group(1) == place
                                 for photo in key_photos):
            place = "、".join([place, *elsewhere])
        lines.append(f"地点：{place}")
    if facts.destinations:
        if len(facts.destination_days) == len(facts.destinations):
            places = "、".join(f"{name} {days} 天" for name, days in zip(facts.destinations, facts.destination_days, strict=True))
        else:
            places = "、".join(facts.destinations)
        lines.append(f"目的地：{places}" + (f"，共 {facts.days} 天" if facts.days else ""))
        if facts.visit and facts.visit >= 2:
            before = f"（上一次：{facts.previous_visit.year} 年 {facts.previous_visit.month} 月）" if facts.previous_visit else ""
            lines.append(f"到访：第 {facts.visit} 次到{facts.destinations[0]}{before}")
    if facts.countries:
        lines.append(f"国家：{'、'.join(facts.countries)}")
    if facts.subjects:
        lines.append(f"主角：{'、'.join(facts.subjects)}")
    if names:
        lines.append(f"人物：{'、'.join(names)}")
    if facts.label:
        lines.append(f"主题：{facts.label}")
    lines.append(f"照片：共 {facts.photos} 张，关键照片 {len(key_photos)} 张")
    for photo in key_photos:
        # No clock time: the caption already says the part of the day, and a time
        # copied into a line reads badly ("10:19 参观展厅").
        parts = [photo.ref,
                 f"分数 {photo.score:.2f}" if photo.score is not None else None,
                 "、".join(photo.people) if photo.people else None, masked_caption(photo.caption)]
        lines.append("- " + "；".join(part for part in parts if part))
    # Only a reference title without a date: the model copied "2013 年 8 月 21 日"
    # into its own title, both tries, and the story fell back to the template.
    if not TITLE_DATE.search(template[0]) and not YEAR.search(template[0]):
        lines.append(f"参考标题（至少要比它好）：{template[0]}")
    return "\n".join(lines)


def plan_prompt(card_text, violations=()):
    text = PLAN_RULES + "\n\n" + card_text
    if violations:
        text += ("\n\n上一次的输出不合规则，请改正（theme 里有同样的问题也一并改掉）：\n"
                 + "\n".join(f"- {v}" for v in violations))
    return text


# --- G4 ---------------------------------------------------------------------
KINSHIP = ("爸爸", "妈妈", "爷爷", "奶奶", "外公", "外婆", "姥姥", "姥爷", "哥哥", "姐姐", "弟弟", "妹妹",
           "老公", "老婆", "丈夫", "妻子", "儿子", "女儿", "宝宝", "孙子", "孙女", "叔叔", "阿姨", "舅舅", "姑姑")
# Relations a photo cannot show (stage 5 v3: "一家人在雪山与河流间" on three road photos,
# "夫妻二人" for a man and a child): allowed only when a photo description on the card
# already names a relation of the same group. "一家" alone is left out (一家餐厅).
# 亲友 / 亲人 / 亲戚 too: people in one picture may be strangers ("与亲友小聚的午后").
RELATIONS = (("一家人", "一家三口", "一家四口", "一家五口", "全家", "家人", "家庭", "亲友", "亲人", "亲戚"),
             ("夫妻", "夫妇", "情侣", "恋人"),
             ("亲子", "父子", "母子", "父女", "母女"),
             ("我们", "咱们"),
             # A place the library keeps going back to may be family, a school or work:
             # GPS cannot tell (R5, the trip retest), so no hometown unless a photo says so.
             ("老家", "故乡", "家乡", "回家"))
RELATION_HINTS = (("一家", "全家", "家人", "家庭", "亲友", "亲人", "亲戚"), ("夫妻", "夫妇", "情侣", "恋人"),
                  ("亲子", "父子", "母子", "父女", "母女", "父亲", "母亲", "爸爸", "妈妈", "一家", "全家"), (),
                  ("老家", "故乡", "家乡", "回家"))
# Times of day a story may only name when a photo description gives one of the same
# group. Only the three that went wrong in stage 5 v3; 上午 / 下午 never did.
# Each group: (words checked, words in a description that allow them).
_DAWN = ("凌晨", "清晨", "早晨", "晨光", "晨曦", "黎明", "拂晓", "日出", "朝阳", "晨")
_DUSK = ("傍晚", "黄昏", "日落", "夕阳", "落日", "暮色")
_NIGHT = ("晚上", "夜晚", "夜里", "夜间", "夜幕", "夜色", "今晚", "夜")
# Late night is a group of its own: dark is not late ("青石深夜烧烤" at eight in the evening).
_LATE = ("深夜", "午夜", "半夜", "子夜")
# 午后 / 正午 added after v4 ("墨尔本春日午后时光", no description said so); 上午 / 下午
# themselves are still not checked, but a description saying 下午 allows 午后.
TIMES = ((_DAWN, _DAWN), (_DUSK, _DUSK), (_NIGHT, _NIGHT),
         (("午后", "正午"), ("午后", "正午", "中午", "午间", "下午")), (_LATE, _LATE))
LATE_FROM, LATE_UNTIL = 22, 4  # local hours a phone's clock may call 深夜
# Names and lengths that hold 夜 without saying it was dark: 圣诞夜, 两日两夜.
NOT_TIMES = re.compile(r"(?:圣诞|平安|除夕|跨年|元宵|中秋|七夕|万圣)夜|[一二两三四五六七八九十\d]+\s*[天日]\s*[一二两三四五六七八九十\d]+\s*夜")
CHINESE_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
CHINESE_NUMBER = re.compile("[零〇一二两三四五六七八九十百]+")
# 一 and 两 are words as often as numbers (一起, 一家人, 两人): left to the blind review.
COMMON_SMALL = frozenset({1, 2})
EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿️]")
ENGLISH_SENTENCE = re.compile(r"[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){2,}")
DIGITS = re.compile(r"\d+")
# A month or day in a title or subtitle (8 月 21 日, 7 月, 七月, 三月十四日, 21 日): the
# date shows on its own, and spelling it out used up the 16 characters (half the
# stage 5 titles were cut). A day count is not a date: 七日游, 西雅图六日 (the first
# version sent back every trip for it).
TITLE_DATE = re.compile(r"[\d一二三四五六七八九十]+\s*月|\d+\s*[日号]")
# A day is not for a title (the date shows on its own), but a month alone reads well
# and is checked against the story's dates: "那年八月去看海" was sent back twice for
# 八月 and fell to the template.
TITLE_MONTH = re.compile(r"(?<![\d一二三四五六七八九十])([\d一二三四五六七八九十]{1,3})\s*月"
                         r"(\s*(?:[\d一二三四五六七八九十廿]{1,3}\s*[日号]|[\d一二三四五六七八九十廿]{1,3}(?=的|[\s，,、：:·]|$)"
                         r"|初[一二三四五六七八九十]{1,2}))?")
# A day count in figures is not a date either: the style puts a space between figures and
# Chinese, so the model may well write "西雅图 6 日游" for "西雅图六日游".
TITLE_DAY = re.compile(r"(?<![\d月])\d{1,2}\s*[日号](?![行游]|之旅)")


def title_date_problems(field, text, start, end):
    months = {(start.date() + timedelta(days=n)).month for n in range(max(0, (end.date() - start.date()).days) + 1)}
    problems = []
    for match in TITLE_MONTH.finditer(text):
        if match.group(2):
            problems.append(f"{field}不要写几月几日，日期会单独显示")
        elif count_value(match.group(1)) not in months:
            problems.append(f"“{match.group()}”和日期对不上")
    if TITLE_DAY.search(text):
        problems.append(f"{field}不要写几月几日，日期会单独显示")
    return sorted(set(problems))
YEAR = re.compile(r"\d{4}")
# Chinese names of the countries camroll's photos are in (GeoNames ISO codes).
COUNTRY_NAMES = {
    "US": "美国", "AU": "澳大利亚", "CA": "加拿大", "DE": "德国", "ZA": "南非", "GB": "英国", "MX": "墨西哥",
    "UA": "乌克兰", "TH": "泰国", "FR": "法国", "PL": "波兰", "ES": "西班牙", "NA": "纳米比亚", "TR": "土耳其",
    "LA": "老挝", "KH": "柬埔寨", "AR": "阿根廷", "LV": "拉脱维亚", "GE": "格鲁吉亚", "TJ": "塔吉克斯坦",
    "NZ": "新西兰", "VN": "越南", "NL": "荷兰", "CH": "瑞士", "CN": "中国", "SG": "新加坡", "CZ": "捷克",
    "MD": "摩尔多瓦", "BE": "比利时", "IT": "意大利", "LT": "立陶宛", "AO": "安哥拉", "PT": "葡萄牙", "RU": "俄罗斯",
    "AD": "安道尔", "PF": "法属波利尼西亚", "LU": "卢森堡", "NC": "新喀里多尼亚", "IS": "冰岛", "VA": "梵蒂冈",
    "ID": "印度尼西亚", "MY": "马来西亚", "BR": "巴西", "AE": "阿联酋", "GR": "希腊", "JP": "日本", "KR": "韩国",
}


def chinese_number(text):
    """十二 -> 12, 二十 -> 20, 一百零五 -> 105, 三 -> 3; None for what is not a number."""
    total, current = 0, 0
    for char in text:
        if char in CHINESE_DIGITS:
            current = CHINESE_DIGITS[char]
        elif char == "十":
            total += (current or 1) * 10
            current = 0
        elif char == "百":
            total += (current or 1) * 100
            current = 0
        else:
            return None
    return total + current


# A Chinese numeral counts as a number only before a measure word or after 第:
# idioms like 火花四溅 or 一路 are words (the stage 5 trial rejected 火花四溅).
MEASURE_WORDS = frozenset("个张只位名人年月日号天岁次对家口点分秒周层件条首场段辆座本棵朵匹头")


def numbers_in(text):
    found = [int(match) for match in DIGITS.findall(text)]
    for match in CHINESE_NUMBER.finditer(text):
        after = text[match.end():match.end() + 1]
        before = text[match.start() - 1:match.start()] if match.start() else ""
        if after not in MEASURE_WORDS and before != "第":
            continue
        value = chinese_number(match.group())
        if value is not None:
            found.append(value)
    return found


def allowed_numbers(facts):
    allowed = {facts.photos, facts.today.year - facts.start.year, len(named_people(facts))}
    for when in (facts.start, facts.end):
        allowed |= {when.year, when.month, when.day}
    allowed |= set(range(facts.start.year, facts.end.year + 1))
    allowed.add(facts.end.year - facts.start.year + 1)
    if facts.days:
        allowed.add(facts.days)
    if facts.destinations:
        allowed |= {len(facts.destinations), len(main_destinations(facts)), *facts.destination_days}
    if facts.visit:
        allowed.add(facts.visit)
        if facts.previous_visit:
            allowed |= {facts.previous_visit.year, facts.previous_visit.month}
    return allowed


# A count of places or days in a title must be the card's own count, not just a
# number that is on the card: "德国七城七日行" had 7 days and 3 destinations, and
# passed the number check (stage 5 v2, judged 属实 by mistake).
COUNT_NOUN = re.compile(r"(\d+|双|[零〇一二两三四五六七八九十百]+)\s*([城地国])(?![家内外])")  # 双城: two cities
# "十年前" on a story from three years ago (stage 5 v2): 10 was on the card as the month.
YEARS_AGO = re.compile(r"(\d+|[零〇一二两三四五六七八九十百]+)\s*[年载]前")
DURATION = re.compile(r"(\d+|[零〇一二两三四五六七八九十百]+)\s*(?:天|日(?=[行游]))")


YEARS_FIXED = 30  # "百年前的老建筑" is not a count of years since the photos: sent back, not changed
SPOKEN = "零一两三四五六七八九"


def spoken_years(n):
    """1 -> 一, 2 -> 两, 12 -> 十二, 20 -> 二十: a count of years as it is said."""
    if n < 10:
        return SPOKEN[n]
    tens, ones = divmod(n, 10)
    return ("" if tens == 1 else "零一二三四五六七八九"[tens]) + "十" + ("零一二三四五六七八九"[ones] if ones else "")


def fix_years_ago(plan, ago):
    """"十年前" on a story from one year ago is put right, not sent back: on October
    stories the model wrote it in both answers (10 is on the card as the month), and
    the card says how many years it is."""
    if not isinstance(plan, dict) or ago < 1:
        return plan, []

    def put(match):
        value = count_value(match.group(1))
        if value is None or value == ago or value > YEARS_FIXED:
            return match.group()
        number = str(ago) if match.group(1).isdigit() else spoken_years(ago)
        return number + match.group()[len(match.group(1)):]

    def fix(value):
        return YEARS_AGO.sub(put, value) if isinstance(value, str) else value

    notes, fixed = [], dict(plan)
    for key, name in (("title", "标题"), ("subtitle", "副标题")):
        if fix(fixed.get(key)) != fixed.get(key):
            notes.append(f"改正{name}里的年数：{fixed[key]}")
            fixed[key] = fix(fixed[key])
    if isinstance(fixed.get("segments"), list):
        segments = []
        for segment in fixed["segments"]:
            if isinstance(segment, dict) and fix(segment.get("line")) != segment.get("line"):
                notes.append(f"改正故事线里的年数：{segment['line']}")
                segment = {**segment, "line": fix(segment["line"])}
            segments.append(segment)
        fixed["segments"] = segments
    return fixed, notes


def count_value(numeral):
    if numeral == "双":
        return 2
    return int(numeral) if numeral.isdigit() else chinese_number(numeral)


MAIN_DAYS = 2  # a destination counts in "N 地" with this many days,
MAIN_SHARE = 0.1  # or this share of the trip's days; a one-day stop on a long trip does not


def main_destinations(facts):
    """The destinations a title may count: two days or more, or at
    least a tenth of the trip's days. All of them when the days are not known."""
    if len(facts.destination_days) != len(facts.destinations):
        return list(facts.destinations)
    return [name for name, days in zip(facts.destinations, facts.destination_days, strict=True)
            if days >= MAIN_DAYS or (facts.days and days >= MAIN_SHARE * facts.days)]


def count_problems(text, facts):
    """Places (N 城 / 地 / 国) and a trip's length (N 天, N 日行 / 游) in a title or
    subtitle against the card's counts."""
    # Only what the card shows: a trip's main destinations, else the one place line.
    main = main_destinations(facts)
    if main:
        known = len(facts.destination_days) == len(facts.destinations)
        places, shown = {len(main)}, f"{'主要' if known else ''}目的地是 {len(main)} 个"
    elif place_phrase(facts):
        places, shown = {1}, "只写了一个地点"
    else:
        places, shown = set(), "没有写地点"
    problems = []
    for match in COUNT_NOUN.finditer(text):
        value = count_value(match.group(1))
        if value is None:
            continue
        if match.group(2) == "国":
            if value != len(facts.countries):
                problems.append(f"“{match.group()}”和卡片对不上：卡片上{f'有 {len(facts.countries)} 个国家' if facts.countries else '没有写国家'}")
        elif value not in places:
            # Trip retest: a 4-day trip became "…四地" twice; the count was the days.
            days_hint = f"；这趟共 {facts.days} 天，写天数用“天”或“日”" if facts.days and value == facts.days else ""
            problems.append(f"“{match.group()}”和卡片对不上：卡片上{shown}{days_hint}")
    if facts.days:
        for match in DURATION.finditer(text):
            before = text[match.start() - 1:match.start()] if match.start() else ""
            after = text[match.end():match.end() + 1]
            value = count_value(match.group(1))
            if value is not None and before != "第" and after not in ("前", "后") and value != facts.days:
                problems.append(f"“{match.group()}”和卡片对不上：这趟共 {facts.days} 天")
    return problems


# What the prompt calls the photos, written back as if it were in them ("六张卡片记录美好时光",
# "四张卡片串起一次野餐"). Allowed when a photo description has
# the word (a hand holding a toy and a card).
INPUT_WORDS = ("卡片",)


def input_word_problems(text, captions):
    seen = " ".join(captions)
    return [f"“{word}”是输入里的说法，照片里没有；写照片里看得见的东西" for word in INPUT_WORDS
            if word in text and word not in seen]


# Parts of a city a title may name only when a place on the card lies in them: a title
# naming 港岛 on photos taken in Kowloon is wrong. Neither part is in a
# library's place index, so the card-place check never saw them.
# 九龙壁 / 九龙江 / 九龙坡 are not Kowloon.
AREAS = ((re.compile(r"港岛"), "港岛",
          ("香港岛", "港岛", "中环", "上环", "西环", "西营盘", "坚尼地城", "金钟", "湾仔", "铜锣湾", "跑马地", "天后",
           "炮台山", "北角", "鲗鱼涌", "太古", "西湾河", "筲箕湾", "柴湾", "半山", "山顶", "太平山", "薄扶林",
           "香港仔", "鸭脷洲", "浅水湾", "深水湾", "赤柱", "石澳", "中西区")),
         (re.compile(r"九龙(?![壁坡江山湖潭瀑寨沟])"), "九龙",
          ("九龙", "尖沙咀", "尖沙嘴", "油麻地", "佐敦", "旺角", "太子", "深水埗", "长沙湾", "石硖尾", "九龙塘",
           "九龙城", "土瓜湾", "红磡", "何文田", "黄大仙", "钻石山", "观塘", "牛头角", "九龙湾", "蓝田", "油尖旺")))


def area_problems(text, places):
    """A part of a city ("港岛", "九龙") that none of the card's places lies in."""
    return [f"“{name}”和卡片上的地点对不上；地名照卡片原样写" for pattern, name, inside in AREAS
            if pattern.search(text) and not any(place in inside for place in places)]


# A count of people the descriptions do not give: "四人围坐" on one diner, let through by
# the number check because the card says 共 4 张. 1 and 2 are left alone, as
# in the number check (一人, 两人 are words as often as counts).
PEOPLE_COUNT = re.compile(r"(\d+|[一二两三四五六七八九十]+)\s*(?:(?:个|位|名)[^\s，。、；：人]{0,3}人|人(?![民物生间气家员士类口形影像]))")


# A description counts people more loosely ("4 名游客", "三位成年人", "两个孩子"): any count with a classifier.
DESCRIBED_COUNT = re.compile(r"(\d+|[一二两三四五六七八九十]+)\s*(?:个|位|名|人(?![民物生间气]))")


def people_counts(text):
    return {count_value(m.group(1)) for m in DESCRIBED_COUNT.finditer(text)} - {None}


# "几人围坐", "一群人": the photo may hold the story's four or five (stage 5, judged true twice).
VAGUE_COUNT = re.compile(r"几(?:个|位|名)?人|一群|多(?:个|位|名)?人|一些人|众人|人群|很多人|许多人|一行人")


def people_count_problems(text, captions):
    """A count of people (三人, 四位游客…人) the descriptions do not give. When they only say
    "几人" or "一群人", the count is not judged."""
    seen_text = " ".join(captions)
    if VAGUE_COUNT.search(seen_text):
        return []
    seen = people_counts(seen_text)
    return [f"“{m.group()}”和照片描述里的人数对不上；照片张数不是人数" for m in PEOPLE_COUNT.finditer(text)
            if (count_value(m.group(1)) or 0) > 2 and count_value(m.group(1)) not in seen]


# A count of animals the descriptions do not add up to: "两只猫" over one 橘白猫.
# Counts add up over the photos: "一只小狗" and "一只站立的浅色狗" make the
# "两只小狗" judged true in stage 5. "一群小猪", "几只小猪" leave the count unjudged, and 1 is
# never judged, so a title may still say "一碗面" over two bowls. An earlier check of every
# counted thing per photo blocked three judged-true stories; this one only adds up 只.
ANIMAL_COUNT = re.compile(r"(\d+|[一二两三四五六七八九十]+)\s*只((?:(?![与和及跟同在的了着于从向把被])[一-鿿]){1,5})")
SEEN_COUNT = re.compile(r"(\d+|[一二两三四五六七八九十]+)\s*(?:只|个|头|条)([^，。、；：,.;:\s]{1,6})")
VAGUE_ANIMALS = re.compile(r"一群|成群|几只|多只|数只|一些")
BODY_PARTS = "手脚眼耳鞋袜翅爪角"


def animal_count_problems(text, captions):
    """"两只猫" when the photo descriptions, added up, show fewer of them."""
    seen_text = " ".join(captions)
    if VAGUE_ANIMALS.search(seen_text):
        return []
    problems = []
    for m in ANIMAL_COUNT.finditer(text):
        count, noun = count_value(m.group(1)) or 0, m.group(2)
        if count < 2 or noun[0] in BODY_PARTS:
            continue
        seen = sum(count_value(s.group(1)) or 0 for s in SEEN_COUNT.finditer(seen_text)
                   if noun[-1] in s.group(2) or s.group(2)[-1] in noun)
        if seen < count:
            problems.append(f"“{m.group(1)}只{noun}”和照片描述里的只数对不上；照着描述写")
    return problems


# A title or subtitle that names one thing from each photo ("风筝、长椅与喷泉旁的悠闲午后",
# "排队取票、展厅参观、合影留念"): a story has one main thread, not a list.
# Three or more items in one clause, joined by 、 and then 、 / 与 / 和 / 及. A trip's list of
# its destinations ("汉堡、汉诺威与不来梅的旅行记忆") is a thread, not a list of photos.
LIST_JOINS = re.compile(r"[与和及、]")


# Without 、 the model chained them instead: "从湖边散步到午餐再到划船" (first stories of the
# full run). 从 A 到 B alone, a way or a change, stays. A comma before 再到 is still a chain
# ("从码头看船到街边散步，再到书店里坐坐", replay of the same run).
CHAINED = re.compile(r"到[^，。；]{1,12}[，,]?(?:再到|又到|最后到)")


def list_problems(title, subtitle, places):
    problems = []
    for field, text in (("标题", title), ("副标题", subtitle)):
        text = text if isinstance(text, str) else ""
        chain = CHAINED.search(text)
        if chain:
            problems.append(f"{field}“{text}”把几张照片里的东西逐个列出来了；围绕主线写这组照片的整体")
        clauses = [c for c in re.split(r"[，,]", text) if c.strip()]
        if not chain and field == "副标题" and len(clauses) >= 3:
            # One clause a photo, joined by commas ("海边落日，街角小店，桌上一碗面"): 7 of the
            # main-thread run's subtitles listed this way, with no 、 for the check below.
            problems.append(f"{field}“{text}”把几张照片里的东西逐个列出来了；围绕主线写这组照片的整体")
            continue
        for clause in re.split(r"[，。；：！？,;:]", text):
            if chain:
                break
            if "、" not in clause:
                continue
            first, _, rest = clause.partition("、")
            if not LIST_JOINS.search(rest):
                continue
            items = [first, *re.split(r"[、与和及]", rest)]
            if all(any(item.strip().startswith(place) or item.strip().endswith(place) for place in places) for item in items):
                continue
            problems.append(f"{field}“{clause}”把几张照片里的东西逐个列出来了；围绕主线写这组照片的整体")
    return problems


# "三道菜与一壶茶" over 点心, 小菜 and a teapot: the photo count taken for dishes,
# as "四人围坐" took it for people. N 道 / 盘 (N ≥ 2) must add up over
# the descriptions with the same measure word; "多种", "各式" do not give a number.
DISH_COUNT = re.compile(r"(\d+|[一二两三四五六七八九十]+)\s*(道|盘)")


def dish_count_problems(text, captions):
    seen_text = " ".join(captions)
    problems = []
    for m in DISH_COUNT.finditer(text):
        count = count_value(m.group(1)) or 0
        if count < 2:
            continue
        seen = sum(count_value(s.group(1)) or 0 for s in DISH_COUNT.finditer(seen_text) if s.group(2) == m.group(2))
        if seen < count:
            problems.append(f"“{m.group()}”和照片描述对不上；照片张数不是菜数")
    return problems


def background_problems(text, captions):
    """A venue ("机场") the descriptions name only behind the people: what is behind is often misread."""
    behind = set().union(*(background_venues(caption) for caption in captions)) if captions else set()
    front = " ".join(BACKGROUND.sub("", caption) for caption in captions)
    return [f"“{venue}”只在照片背景里，背景常认错；不写背景里的场所，写主线" for venue in sorted(behind)
            if venue in text and venue not in front]


def shop_name_problems(text, captions):
    """A shop's own name, read off its sign, copied from a description."""
    names = {m.group(1) for caption in captions for m in SHOP.finditer(caption)}
    return [f"“{name}”是招牌上的店名，常认错；不写店名，写主线" for name in sorted(names) if name in text]


def relation_problems(text, captions):
    """A relation between people ("一家人", "夫妻") the photo descriptions do not give."""
    seen = " ".join(captions)
    problems = []
    for words, hints in zip(RELATIONS, RELATION_HINTS, strict=False):
        if any(hint in seen for hint in hints):
            continue
        found = [word for word in words if word in text]
        # "一家人" holds "家人": name the longer word only.
        found = [word for word in found if not any(word != other and word in other for other in found)]
        problems += [f"照片描述里没有“{word}”这层关系，不要写" for word in found]
    return problems


def sun_elevation(local, utc_offset, latitude, longitude):
    """The sun's height in degrees (NOAA's approximation, within a degree or so)."""
    utc = local - timedelta(minutes=utc_offset)
    hours = utc.hour + utc.minute / 60 + utc.second / 3600
    g = 2 * math.pi / 365 * (utc.timetuple().tm_yday - 1 + (hours - 12) / 24)
    equation = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g)
                         - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    declination = (0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g) - 0.006758 * math.cos(2 * g)
                   + 0.000907 * math.sin(2 * g) - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g))
    hour_angle = math.radians((hours * 60 + equation + 4 * longitude) / 4 - 180)
    lat = math.radians(latitude)
    cosine = (math.sin(lat) * math.sin(declination)
              + math.cos(lat) * math.cos(declination) * math.cos(hour_angle))
    return 90 - math.degrees(math.acos(max(-1.0, min(1.0, cosine))))


def clock_times(key_photos):
    """The TIMES groups (by index) a key photo's own clock allows. Only a phone's: it
    writes its UTC offset and the network sets its time, while the stage 5 cameras
    were hours off (a daylight photo at 2:13). Night, dusk and dawn go by the sun at
    the photo's place, so a July lake at 20:13, still light, is no 夜; a photo
    without GPS borrows another key photo's, or else only 21:00-4:00 counts as
    night and noon to 17:00 as 午后. Without this most template titles were the
    model's right 夜 / 午后 sent back twice."""
    return set().union(*photo_clocks(key_photos))


def photo_clocks(key_photos):
    """clock_times for each key photo with a phone's clock, in order."""
    located = next(((p.latitude, p.longitude) for p in key_photos
                    if p.latitude is not None and p.longitude is not None), None)
    found = []
    for photo in key_photos:
        if photo.taken_at is None or photo.utc_offset is None:
            continue
        allowed = set()
        found.append(allowed)
        hour = photo.taken_at.hour + photo.taken_at.minute / 60
        where = ((photo.latitude, photo.longitude) if photo.latitude is not None and photo.longitude is not None
                 else located)
        if 12 <= hour < 17:
            allowed.add(3)  # 午后
        if hour >= LATE_FROM or hour < LATE_UNTIL:
            allowed.add(4)  # 深夜
        if where is None:
            if hour >= 21 or hour < 4:
                allowed.add(2)
            continue
        sun = sun_elevation(photo.taken_at, photo.utc_offset, *where)
        if sun < -6:
            allowed.add(2)  # 夜: past civil dusk
        elif sun <= 12 and hour >= 15:
            allowed.add(1)  # 傍晚, 黄昏, 夕阳
        if 4 <= hour < 12 and -8 <= sun <= 15:
            allowed.add(0)  # 清晨, 晨光 (not 0:49, which stage 5 judged untrue)
    return found


def only_one(values):
    """The value when every one is the same, else None: a fix is made only when the photos
    agree (P7 12-29: a salad at 18:22 among photos at 15:31 is no 午餐)."""
    found = set(values)
    return found.pop() if len(found) == 1 else None


# What a time of day the phone clock rules out becomes, when every key photo's clock is in
# the same group: put right what can be put right, do not fall back to
# the template. A word not listed (a lone 夜 or 晨, 日出) is still sent back.
_SWAP_PLAIN = {0: "清晨", 1: "傍晚", 2: "夜晚", 3: "午后"}
_SWAP_LIGHT = {0: "晨光", 1: "暮色", 2: "夜色", 3: "阳光"}
TIME_SWAPS = {**dict.fromkeys(("凌晨", "清晨", "早晨", "黎明", "拂晓", "傍晚", "黄昏", "晚上", "夜晚", "夜里", "夜间", "今晚", "深夜", "午夜", "半夜", "子夜", "午后", "正午"), _SWAP_PLAIN),
              **dict.fromkeys(("晨光", "晨曦", "朝阳", "夕阳", "落日", "暮色", "夜幕", "夜色", "夜景"), _SWAP_LIGHT)}
# Meals by the hours every key photo was taken at; 宵 (22:00-4:00) is 夜宵.
MEAL_HOURS = ((4, 10, "早"), (10, 16, "午"), (16, 22, "晚"))


def meal_for(hours):
    return only_one(next((name for start, end, name in MEAL_HOURS if start <= h < end), "宵") for h in hours)


def swapped_meal(word, meal):
    """早餐 -> 晚餐, 晚饭 -> 早饭, 夜宵 / 早茶 -> 晚餐, anything at 宵 -> 夜宵."""
    if meal == "宵":
        return "夜宵"
    if word in ("夜宵", "宵夜", "早茶") or (word.endswith("宴") and meal == "早"):
        return meal + "餐"
    return meal + word[1]


def fix_clock_words(plan, key_photos):
    """Times of day and meals a phone's clock rules out, put right by that clock: 深夜 at
    20:05 is 夜晚, 早餐 at 20:04 is 晚餐. Longer words first, so 深夜 goes before 夜."""
    captions = [photo.caption for photo in key_photos if photo.caption]
    clock = clock_times(key_photos)
    group = only_one(g for allowed in photo_clocks(key_photos) for g in allowed if g in _SWAP_PLAIN)
    hours = [p.taken_at.hour + p.taken_at.minute / 60 for p in key_photos
             if p.taken_at is not None and p.utc_offset is not None]
    meal = meal_for(hours)

    def fix(text):
        if group is not None:
            wrong = {re.search("“(.+?)”", p).group(1) for p in time_problems(text, captions, clock)}
            for word in sorted(wrong, key=len, reverse=True):
                # The problem may name 夜 where the text says 夜景: the longer word is swapped.
                for swap in sorted((w for w in TIME_SWAPS if word in w and w in text), key=len, reverse=True):
                    text = text.replace(swap, TIME_SWAPS[swap][group])
        if meal is not None:
            for problem in meal_problems(text, key_photos):
                word = re.search("“(.+?)”", problem).group(1)
                text = text.replace(word, swapped_meal(word, meal))
        return text
    return each_text(plan, fix, "按拍摄时间改正{field}里的时段或餐名")


SAME_FILLER = re.compile(r"[的之与和在了，。、：！？\s]|[一二两三四五六七八九十\d]+\s*年前(?:的今天)?")


def same_as_title(title, subtitle):
    """Whether a subtitle only says the title again ("湖边落日 | 湖边落日时光", "云溪秋日漫步 |
    云溪的秋日漫步"): one holds the other, or they share most of their characters."""
    a, b = (SAME_FILLER.sub("", t) if isinstance(t, str) else "" for t in (title, subtitle))
    if not a or not b:
        return False
    if a in b or b in a:
        return True
    return len(set(a) & set(b)) >= 0.75 * min(len(set(a)), len(set(b))) and min(len(a), len(b)) >= 4


def fix_repeated_subtitle(plan):
    """A subtitle that says the title again is left out. In the main-thread run 16 of 121 model
    texts did, counted by hand (the model wrote its theme as the title and again as the subtitle, or the listed
    subtitle was swapped for a theme that was the title in other words)."""
    if not isinstance(plan, dict) or not plan.get("subtitle") or not same_as_title(plan.get("title"), plan.get("subtitle")):
        return plan, []
    return {**plan, "subtitle": ""}, [f"去掉重复标题的副标题：{plan['subtitle']}"]


# In a story about food, what was eaten is the point, not the spoon. The descriptions name the spoon, the model copies it.
UTENSIL = r"(?:勺子|汤勺|汤匙|调羹|筷子|叉子|刀叉|餐具|碗筷)"
UTENSILS = re.compile(UTENSIL)
UTENSIL_TAIL = re.compile(r"[，,、]?(?:配有|配着|配上|配|摆着|放着|附带|附|带着|带|加上|加|和|与|及)"
                          r"(?:[一两几]?[把双副只个套])?" + UTENSIL)
UTENSIL_HEAD = re.compile(UTENSIL + r"(?:和|与|及|、)")
# "用筷子夹起一块饼" / "筷子夹着菜": the food stays ("夹起一块饼", "菜").
UTENSIL_HELD = re.compile(r"(?:用|拿着|握着|手持|手拿)(?:[一两]?[把双副只])?" + UTENSIL)
UTENSIL_ACT = re.compile(r"^" + UTENSIL + r"(?:夹着|夹起|盛着|舀起|舀着|挑起)")


def fix_utensils(plan):
    """"一碗馄饨配勺子" becomes "一碗馄饨"; a utensil left anywhere else is a problem for validate."""
    def fix(text):
        for pattern in (UTENSIL_TAIL, UTENSIL_HEAD, UTENSIL_HELD, UTENSIL_ACT):
            text = pattern.sub("", text)
        return text
    return each_text(plan, fix, "去掉{field}里的餐具")


def utensil_problems(text):
    return [f"“{word}”是餐具；写吃的是什么（面、火锅），不写勺子筷子这些餐具"
            for word in sorted(set(UTENSILS.findall(text)))]


# Christmas trees in late November: the model wrote "<town>街头圣诞" on both tries and the
# story fell back to the template. A bare 圣诞 outside the
# Christmas window, when a description shows the decoration, becomes the decoration.
BARE_CHRISTMAS = re.compile(r"圣诞(?!树|灯|帽|袜|老人|装饰|布置|橱窗|市集|集市|小镇|氛围|气氛|元素|主题|花环|礼物|雪人"
                            r"|节|夜|日|前夜|前夕|假期|当天)")
CHRISTMAS_DECORATIONS = ("圣诞树", "圣诞装饰", "圣诞灯")


def fix_bare_christmas(plan, facts, key_photos):
    seen = " ".join(photo.caption or "" for photo in key_photos)
    decoration = next((word for word in CHRISTMAS_DECORATIONS if word in seen), None)
    if not decoration or not holiday_problems("圣诞", facts.start, facts.end):
        return plan, []
    return each_text(plan, lambda text: BARE_CHRISTMAS.sub(decoration, text), "{field}里的“圣诞”换成看得见的装饰")


REPEAT_FILLER = re.compile(r"继续|仍然|依然|还在|又|再|也|还|仍")


def same_line(before, line):
    """Near-identical once 继续/又 are taken out: one holds the other, or difflib's ratio is
    at least 0.85 ("湖边看日落" / "湖边看日出" is 0.8 and stays)."""
    a, b = (SAME_FILLER.sub("", REPEAT_FILLER.sub("", t)) for t in (before, line))
    if not a or not b:
        return False
    return a in b or b in a or difflib.SequenceMatcher(None, a, b).ratio() >= 0.85


def fix_repeated_lines(plan):
    """A line that says the line before it again ("骑着单车穿过湖边小路" / "骑着单车继续穿过
    湖边小路", two near-identical photos in a row) is left empty;
    the photo still plays."""
    if not isinstance(plan, dict) or not isinstance(plan.get("segments"), list):
        return plan, []
    notes, segments, before = [], [], None
    for segment in plan["segments"]:
        line = segment.get("line") if isinstance(segment, dict) else None
        if isinstance(line, str) and line and before and same_line(before, line):
            notes.append(f"去掉和上一段重复的一句：{line}")
            segment = {**segment, "line": ""}
        else:
            before = line if isinstance(line, str) and line else before
        segments.append(segment)
    return {**plan, "segments": segments}, notes


def fix_listed_subtitle(plan, places, last=True):
    """A subtitle that lists each photo's thing ("阳光下的湖边散步、野餐与划船") is replaced
    by the model's own main thread, which the checks then judge like any subtitle. Asked again,
    the model listed again (both tries, one of the first stories of the main-thread run).
    When the theme is no use (the title already says it, it lists too, or there is none) the
    subtitle is left out, on the last try only: in the full run the model put its theme into the
    title and listed in the subtitle on both tries, and 15 of the 24 stories it lost to the
    template went that way; asked again, 11 others wrote a subtitle that did not list."""
    if not isinstance(plan, dict):
        return plan, []
    theme, subtitle = plan.get("theme"), plan.get("subtitle")
    if not isinstance(subtitle, str) or not list_problems("", subtitle, places):
        return plan, []
    if not isinstance(theme, str) or theme.strip(" 。，“”\"") in NO_THEME or not theme.strip() \
            or same_as_title(plan.get("title"), theme) or list_problems("", theme, places):
        if not last:
            return plan, []
        return {**plan, "subtitle": ""}, [f"去掉罗列的副标题：{subtitle}"]
    return {**plan, "subtitle": theme}, [f"罗列的副标题换成主线：{subtitle}"]


def fix_input_words(plan, key_photos):
    """卡片, the prompt's word for the photos, is 照片 when no description has a card."""
    seen = " ".join(photo.caption for photo in key_photos if photo.caption)
    return each_text(plan, lambda text: text if "卡片" in seen else text.replace("卡片", "照片"),
                     "{field}里的“卡片”改成“照片”")


def fix_areas(plan, facts, key_photos):
    """A part of a city no card place lies in (港岛 on photos at 红磡) becomes the card's
    place, unless the text has every card place already; then it is sent back."""
    places = card_places(facts, key_photos)
    named = [name for name, _count in sorted(facts.cities, key=lambda item: -item[1])] + list(facts.destinations)

    def fix(text):
        for pattern, _name, inside in AREAS:
            if pattern.search(text) and not any(place in inside for place in places):
                instead = next((place for place in named if place not in text), None)
                if instead:
                    text = pattern.sub(instead, text)
        return text
    return each_text(plan, fix, "{field}里卡片之外的片区名换成卡片上的地点")


def each_text(plan, fix, note):
    """fix() applied to the title, the subtitle and each line, with a note for each one changed."""
    if not isinstance(plan, dict):
        return plan, []
    notes, fixed = [], dict(plan)
    for key, field in (("title", "标题"), ("subtitle", "副标题")):
        if isinstance(fixed.get(key), str) and fix(fixed[key]) != fixed[key]:
            notes.append(note.format(field=field) + "：" + fixed[key])
            fixed[key] = fix(fixed[key])
    if isinstance(fixed.get("segments"), list):
        segments = []
        for segment in fixed["segments"]:
            if isinstance(segment, dict) and isinstance(segment.get("line"), str) and fix(segment["line"]) != segment["line"]:
                notes.append(note.format(field="故事线") + "：" + segment["line"])
                segment = {**segment, "line": fix(segment["line"])}
            segments.append(segment)
        fixed["segments"] = segments
    return fixed, notes


def time_problems(text, captions, clock=frozenset()):
    """A time of day ("夜幕下", "晨光") no photo description, nor a phone's clock, gives."""
    text = NOT_TIMES.sub("", text)
    seen = NOT_TIMES.sub("", " ".join(captions))
    problems = []
    for index, (words, allowed_by) in enumerate(TIMES):
        if index in clock or any(word in seen for word in allowed_by):
            continue
        found = [word for word in words if word in text]
        found = [word for word in found if not any(word != other and word in other for other in found)]
        problems += [f"照片描述里看不出是“{word}”，不要写时段" for word in found]
    return problems


# Meals a phone's own clock rules out: "青石秋日早餐时光" on photos taken in the
# evening (porridge read as breakfast). Local hours; 早茶 runs
# into the afternoon in Guangdong; 早点 is left out (早点回家).
MEALS = ((("早餐", "早饭"), 4, 11), (("早茶",), 4, 15), (("午餐", "午饭", "午宴"), 10, 16),
         (("晚餐", "晚饭", "晚宴"), 16, 24), (("夜宵", "宵夜"), 20, 28))


def meal_problems(text, key_photos):
    """A meal no key photo's own phone clock allows. A photo description naming a meal of
    the same group allows it; without any phone clock nothing is checked."""
    hours = [p.taken_at.hour + p.taken_at.minute / 60 for p in key_photos
             if p.taken_at is not None and p.utc_offset is not None]
    if not hours:
        return []
    seen = " ".join(p.caption for p in key_photos if p.caption)
    problems = []
    for meal, start, end in MEALS:
        if any(word in seen for word in meal) or any(start <= h < end or start <= h + 24 < end for h in hours):
            continue
        problems += [f"“{word}”和照片的拍摄时间对不上，不要写" for word in meal if word in text]
    return problems


# Three photos of one dinner are not "一日三餐": a number of meals has
# to be counted in the key photos: food photos in different parts of the day (by the phone's
# clock), or meals the descriptions name.
MEAL_COUNT = re.compile(r"一日三餐|([两二三四五六2-6])\s*(?:顿|餐)(?!厅|馆|桌|具|盘|巾|食)")
FOOD = re.compile(r"饭|面|菜|汤|锅|肉|虾|鱼|粥|饼|包|餐|吃|食|咖啡|茶|甜点|蛋糕|小吃|烧烤|串|豆浆|油条|饺|馄饨|米粉")
NAMED_MEALS = (("早餐", "早饭", "早点"), ("午餐", "午饭"), ("晚餐", "晚饭"), ("夜宵", "宵夜"), ("下午茶",))


def meal_count_problems(text, key_photos):
    problems = []
    for found in MEAL_COUNT.finditer(text or ""):
        wanted = 3 if found.group() == "一日三餐" else count_value(found.group(1)) or 0
        slots = {slot for p in key_photos if p.caption and FOOD.search(p.caption) and p.taken_at and p.utc_offset is not None
                 for start, end, slot in MEAL_HOURS if start <= p.taken_at.hour < end}
        named = {names for names in NAMED_MEALS for p in key_photos if p.caption and any(n in p.caption for n in names)}
        if max(len(slots), len(named)) < wanted:
            problems.append(f"“{found.group()}”数不出来：照片里看不出是几顿饭，写吃了什么就行")
    return problems


def fix_meal_count(plan, key_photos):
    """"一日三餐" / "三餐" that the photos cannot count becomes "美食";
    the model wrote it again on both tries. A count with a noun after it ("两顿好饭") is left to validate."""
    def fix(text):
        if not meal_count_problems(text, key_photos):
            return text
        return re.sub(r"一日三餐|[两二三四五六2-6]\s*餐(?![厅馆桌具盘巾食])", "美食", text)
    return each_text(plan, fix, "{field}里数不出来的几顿饭换成“美食”")


# A plane crossing the sky is not the photographer's own flight. Flying or sailing is the photographer's only when a description puts
# someone on board.
OWN_TRAVEL = re.compile(r"飞行|航行|翱翔")
ON_BOARD = re.compile(r"乘坐|乘客|舷窗|机舱|机上|登机|机翼|船上|甲板|坐船|乘船|船舱")


def own_travel_problems(title, subtitle, captions):
    text = " ".join(t for t in (title, subtitle) if isinstance(t, str))
    found = OWN_TRAVEL.search(text)
    if not found or any(ON_BOARD.search(c) for c in captions):
        return []
    return [f"“{found.group()}”是画面里的东西在动，不是拍照的人；写看到了什么（天上的飞机、江上的船）"]


# A season named with a mark of its own (春日, 初秋, 盛夏): 春节, 秋千 and 夏威夷 are not seasons.
SEASON = re.compile(r"[初早暮仲晚盛深金寒隆炎残]([春夏秋冬])|([春夏秋冬])(?=[日天季光色意末初夜晨])")
NORTH_SEASONS = "冬冬春春春夏夏夏秋秋秋冬"  # by month, January first
FLIP = {"春": "秋", "夏": "冬", "秋": "春", "冬": "夏"}
# Three customs start a season: the month (Mar 1), the sky (equinox, Mar 20) and the
# 节气 (立春, Feb 4); a date takes the season any of them gives, so 8 月下旬 may be 秋
# and early March 冬 (v4: 基辅 8-23 秋, 不来梅 3-06 雪后 冬).
SEASON_STARTS = ((2, 4, "春"), (3, 1, "春"), (3, 20, "春"), (5, 5, "夏"), (6, 1, "夏"), (6, 21, "夏"),
                 (8, 7, "秋"), (9, 1, "秋"), (9, 22, "秋"), (11, 7, "冬"), (12, 1, "冬"), (12, 21, "冬"))
TROPICS = 10  # degrees: near the equator a season says nothing about the month


def seasons_on(when):
    """The northern seasons a date may be called, by any of the three customs."""
    found = {NORTH_SEASONS[when.month - 1]}
    for custom in range(3):
        starts = SEASON_STARTS[custom::3]
        season = starts[-1][2]  # before the first start of the year: winter
        for month, day, name in starts:
            if (when.month, when.day) >= (month, day):
                season = name
        found.add(season)
    return found


def season_problems(text, key_photos):
    """A season the photos' dates and latitudes rule out (v4: 墨尔本 4 月 "春日")."""
    allowed, checked = set(), False
    for photo in key_photos:
        latitude = getattr(photo, "latitude", None)
        if photo.taken_at is None or latitude is None:
            continue
        if abs(latitude) < TROPICS:
            return []
        checked = True
        northern = seasons_on(photo.taken_at)
        allowed |= northern if latitude >= 0 else {FLIP[s] for s in northern}
    if not checked:
        return []
    named = {a or b for a, b in SEASON.findall(text)}
    return [f"“{s}”和照片的日期、所在半球对不上" for s in sorted(named - allowed)]


# On trial since stage 5 v4: a word that reads like a rendered foreign name ("山姆" for
# Mount Pleasant, "埃利泽伯斯敦" for Elizabethtown) and is not on the card goes back, so the
# card's own spelling is copied. Offline on rounds 1-4 (both versions, 29 hits): 6 names
# garbled or wrong, 22 the model's own (correct) translations, 1 ordinary word (喀斯特).
# Holidays a title may name only when the story's dates reach them (a Christmas
# tree in late November is no "那年冬天的圣诞夜").
# Words that name the day, not its decorations (圣诞树 stays allowed; the model
# still slipped "街角圣诞日" and "海岛五日圣诞游" onto early December,
# so a bare 圣诞 counts too unless a decoration follows it). The windows
# are (month, day) ranges, inclusive; a lunar holiday's covers every year it can
# fall on (no lunar calendar here), so only a date far off it is caught.
HOLIDAYS = (
    (re.compile(r"圣诞(?:前夜|前夕|假期|当天|节|夜|日)(?!装饰|布置|氛围|气氛|主题)|平安夜"
                r"|圣诞(?!树|灯|帽|袜|老人|装饰|布置|橱窗|市集|集市|小镇|氛围|气氛|元素|主题|花环|礼物|雪人|节装饰|节氛围|节主题)"),
     (((12, 20), (12, 27)),)),
    (re.compile(r"跨年"), (((12, 30), (1, 1)),)),
    (re.compile(r"元旦"), (((12, 30), (1, 3)),)),
    (re.compile(r"除夕|年三十"), (((1, 20), (2, 20)),)),
    (re.compile(r"春节|大年初[一二三四五六七八九十]"), (((1, 20), (2, 28)),)),
    (re.compile(r"元宵(?:节|夜)|闹元宵"), (((2, 4), (3, 7)),)),
    (re.compile(r"情人节"), (((2, 13), (2, 15)), ((7, 30), (8, 29)))),  # also 七夕, "中国情人节"
    (re.compile(r"清明(?:节|假期|时节|小长假)"), (((4, 3), (4, 7)),)),
    (re.compile(r"劳动节|五一"), (((4, 29), (5, 5)),)),
    (re.compile(r"母亲节"), (((5, 7), (5, 15)),)),
    (re.compile(r"儿童节|六一"), (((5, 31), (6, 2)),)),
    (re.compile(r"端午"), (((5, 28), (6, 25)),)),
    (re.compile(r"父亲节"), (((6, 14), (6, 22)),)),
    (re.compile(r"七夕"), (((7, 30), (8, 29)),)),
    (re.compile(r"中秋"), (((9, 6), (10, 7)),)),
    (re.compile(r"国庆|十一(?:假期|长假|黄金周)"), (((9, 29), (10, 8)),)),
    (re.compile(r"重阳"), (((10, 1), (11, 1)),)),
    (re.compile(r"万圣"), (((10, 29), (11, 1)),)),
    (re.compile(r"感恩节"), (((11, 21), (11, 29)),)),
)


def in_window(month_day, window):
    first, last = window
    if first <= last:
        return first <= month_day <= last
    return month_day >= first or month_day <= last  # across the new year


def holiday_problems(text, start, end):
    """A holiday the title names but no day of the story (start..end) falls near."""
    days = {(start.date() + timedelta(days=n)) for n in range(max(0, (end.date() - start.date()).days) + 1)}
    problems = []
    for pattern, windows in HOLIDAYS:
        match = pattern.search(text)
        if match and not any(in_window((d.month, d.day), w) for d in days for w in windows):
            problems.append(f"“{match.group()}”和日期对不上；节日名只在那天就是那个节日时才写，只是装饰就写看得见的装饰（圣诞树、花环）")
    return problems


RENDERED_RARE = set("姆斯尔诺娜瑙纽珀契恰瑟绍舍滕锡耶兹佐迪蒂菲弗赫亨凯坎柯肯奎贾杰莱蕾洛玛曼萨韦伊詹埃奥伯戈霍尼帕乔维")
RENDERED_NAME = RENDERED_RARE | set("顿敦登丁阿艾巴贝比波博布查达戴德杜多恩法芬福盖格根哈汉基吉加卡科克库拉兰朗劳勒雷里利林卢鲁伦罗马迈麦梅蒙米明莫穆纳奈南内努佩普奇琴萨塞桑森沙圣什舒索塔泰坦汤特图托瓦旺威温沃乌西希谢辛雅亚扬伊因英尤约泽扎")
RENDERED_PLACE = set("山湖河港堡城岛镇村谷湾峰角州")
RENDERED_ORDINARY = frozenset({"喀斯特"})  # ordinary words the character sets catch; add as they turn up
CJK_RUN = re.compile(r"[一-鿿]+")


def rendered_names(text, card_text, card_places=()):
    """Words in text that read like a rendered foreign name and are not on the card.
    A word made only of characters of the card's place names is a short form of
    them (曼帕 for 曼诺 and 帕岸岛), not a rendering (the trip retest)."""
    letters = set("".join(card_places))
    for run in sorted(set(CJK_RUN.findall(card_text)), key=len, reverse=True):
        if len(run) >= 2:
            text = text.replace(run, "|")  # card words next to a story word ("格洛斯特" + "沙滩")
    found = set()
    for run in CJK_RUN.findall(text):
        for ordinary in RENDERED_ORDINARY:
            run = run.replace(ordinary, "|")
        for word in re.findall(f"[{''.join(sorted(RENDERED_NAME | RENDERED_PLACE))}]+", run):
            if len(word) >= 2 and any(c in RENDERED_RARE for c in word) and word not in card_text \
                    and not (letters and set(word) <= letters):
                found.add(word)
    return sorted(found)


# Swear words, slurs and sexual words a story must not repeat, mostly copied from
# the text on a photo (stage 6: "封面写着 bitch 的杂志"). A short seed list kept for
# precision, for the offline evaluation; the product needs a maintained list, and
# politically sensitive words are not covered (G4).
OFFENSIVE_LATIN = re.compile(
    r"(?<![A-Za-z])(?:(?:mother)?fuck\w*|f\*+k|shit(?:s|ty|head)?|bullshit|bitch(?:es|y)?|bastards?|assholes?|"
    r"cunts?|whores?|sluts?|wankers?|twats?|nigg(?:er|a)s?|faggots?|retard(?:s|ed)?|porn\w*)(?![A-Za-z])", re.I)
# Not 妈的 (妈妈的生日), 母狗 (a real dog), 尼玛 (a Tibetan name) or 支那 in 印度支那.
OFFENSIVE_CJK = re.compile(r"傻[逼屄比Bb]|煞笔|他妈的|去你妈|操你|肏|草泥马|婊|贱人|鸡巴|狗日|王八蛋|混蛋|妈[逼屄]|黑鬼|"
                           r"(?<!印度)支那|屌|色情|做爱|性交")


def offensive_words(text):
    return sorted({m.group() for pattern in (OFFENSIVE_LATIN, OFFENSIVE_CJK) for m in pattern.finditer(text)})


# What a photo cannot show: where someone looks or what they think (远眺, 专注) and
# what they do it for (工作, 开会, 测试). Words for what is plainly seen stay: 休息 on a
# bench, 排队等待, 工作人员 in vests, 工作室 as a name. So do rooms (办公室, 会议室): on
# camroll all 6 offices were offices, and a room taken for one (people at computers)
# is re-described once 工作 sends it back.
GUESSED = re.compile(r"远眺|眺望|遥望|凝望|张望|沉思|冥想|思考|发呆|若有所思|专注|工作(?!人员|服|室|台|日)|"
                     r"开会|加班|出差|学习|复习|上课|自习|测试|调试|"
                     # 办公 as a verb is 工作 again;
                     # the place stays (办公室: five of five right on camroll).
                     r"办公(?!室|桌|楼|区|椅|日|大楼|园区|用品|场所|空间|环境|设备)")


def guessed_words(text):
    return sorted({m.group() for m in GUESSED.finditer(text or "")})


# A before-and-after the photos cannot show: a farewell and a "last meal" read into a meal, a
# platform and a ticket (main-thread run, though the prompt names both as not to be written).
SEQUENCE = re.compile(r"告别|送别|临别|离别|道别|最后一顿|最后一餐|最后的晚餐")


def sequence_words(text):
    return sorted({m.group() for m in SEQUENCE.finditer(text or "")})


# A subtitle can put one day's activity on the next ("火锅与次日小巷骑行" when the ride was the
# evening before). What follows 次日 / 当晚 has to be seen in
# a description of that day's (or that night's) photos: one two-character piece is enough.
DAY_PHRASE = re.compile(r"(次日|第二天|翌日|隔天|当晚)([^，,、。；与和及\n]{2,10})")
NIGHT_WORDS = re.compile(r"夜|晚|灯火|霓虹")


def day_phrase_problems(text, key_photos, start):
    problems = []
    for found in DAY_PHRASE.finditer(text or ""):
        word, rest = found.groups()
        rest = re.sub(r"^的", "", rest)
        if word == "当晚":
            seen = [p.caption for p in key_photos if p.caption and NIGHT_WORDS.search(p.caption)]
        else:
            seen = [p.caption for p in key_photos if p.caption and p.taken_at and p.taken_at.date() > start.date()]
        pieces = {rest[i:i + 2] for i in range(len(rest) - 1)}
        if not any(piece in caption for piece in pieces for caption in seen):
            problems.append(f"“{found.group()}”对不上{'夜里' if word == '当晚' else '后一天'}照片的描述；"
                            "那天的照片里是什么就写什么，不要把一天的事安到另一天")
    return problems


# An event that runs past midnight is still one event: "<city>两日行" reads as a trip.
# "一日行" for one day stays: it was judged right.
DAYS_TRIP = re.compile(r"(?:[二两三四五六七八九十]|[2-9]|\d{2,})\s*[日天](?:行|游|之旅|旅程|旅行)")


def event_trip_problems(field, text, kind):
    if kind == "trip" or not isinstance(text, str):
        return []
    found = DAYS_TRIP.search(text)
    return [f"{field}里的“{found.group()}”像一段行程；这是一件事，不写几日行，写这件事本身"] if found else []


# The visible-only prompt now and then adds what is not there ("没有人物和动作").
NOTHING_THERE = re.compile(r"[，,]?\s*(?:画面中|图中|照片中)?(?:没有|无)(?:人物|人)(?:和动作|或动作)?(?=[。.]?$)")


def visible_caption(text):
    return NOTHING_THERE.sub("", text.strip()).strip()


QUOTED = re.compile(r"“[^”]*”|\"[^\"]*\"|「[^」]*」|『[^』]*』")
WITHHELD = "（文字略）"


# A room's use, guessed from people at computers (会议桌), by the visible-only prompt
# too. Round a computer, a meeting,
# a game and a lesson look alike, so the card keeps the room and drops its use. An empty
# 会议室, or one facing a screen of the event, is usually right: left alone.
# 办公室 stays: five of five were offices on camroll.
ROOM_USES = (("会议室", "房间"), ("会议桌", "桌子"))
ROOM_CLUE = "电脑"


def neutral_rooms(text):
    if ROOM_CLUE not in text:
        return text
    for used, plain in ROOM_USES:
        text = text.replace(used, plain)
    return text


def room_use_problems(text, captions):
    """会议 the card's descriptions (after neutral_rooms) do not give."""
    seen = " ".join(neutral_rooms(caption) for caption in captions)
    return ["照片描述里看不出是开会：房间是做什么用的不要猜，只写看得见的桌椅、电脑和人"
            for word in ("会议",) if re.search(word + "(?!中心|厅|展|馆|大厦)", text) and word not in seen]


# A shop's name read off its sign, often misread ("海澄湾酸莱鱼餐厅" for a 酸菜鱼
# restaurant) and copied from the description into the story. The caption prompt already says
# not to write what the photo spells out. A name is 4–8 characters right before the kind of
# shop with no 的 / 在 / 一 in it, the shortest such (白鹭湖湾 in 一家白鹭湖湾酒店, not 白鹭湖湾酒 + 店);
# 面包店, 顶楼餐厅, 装修简洁的餐厅 are kinds, not names. Hotels and malls are left: they are
# landmarks told by their buildings.
SHOP = re.compile(r"(?<!一)((?:(?![的在是和与着了个从向把被一])[一-鿿]){4,8}?)"
                  r"(茶餐厅|餐厅|饭店|酒楼|酒家|饭馆|面馆|餐馆|咖啡馆|咖啡店|酒吧|超市|专卖店|(?<!酒)店)")
# A place told only from what is behind the people: "一人举着相机，背景是机场航站楼" for a hall
# that was no airport. The clause goes from the card when it names a venue,
# though it is sometimes right: a vaguer true line costs less than a wrong one.
BACKGROUND = re.compile(r"[，,]?\s*(?:背景|远处|身后|后方|窗外)(?:是|为|有|里有|中有|中是|可见|里是)([^，。；]{1,16})")
VENUES = ("机场", "车站", "火车站", "高铁站", "地铁站", "码头", "港口", "酒店", "宾馆", "餐厅", "商场", "超市", "学校",
          "医院", "教堂", "寺", "庙", "会议室", "办公室", "网吧", "面包店", "书店", "体育馆", "博物馆", "剧院", "游乐园")


def shops_unnamed(text):
    def one(m):
        before = text[max(0, m.start() - 2):m.start()]
        return m.group(2) if before.endswith(("一家", "一间")) else "一家" + m.group(2)
    return SHOP.sub(one, text)


def background_venues(caption):
    """The venues a description names only in a background clause."""
    behind = {venue for m in BACKGROUND.finditer(caption) for venue in VENUES if venue in m.group(1)}
    front = BACKGROUND.sub("", caption)
    return {venue for venue in behind if venue not in front}


def masked_caption(caption):
    """The card's copy of a photo description: a room's use goes (会议室 -> 房间); a quote
    from the photo becomes （文字略）, and so do offensive words outside quotes, so the model
    never reads them; a shop's own name goes (一家餐厅), and so does a background clause that
    names a venue. validate() still sends back what gets through."""
    if not caption:
        return caption
    caption = neutral_rooms(caption)
    caption = QUOTED.sub(WITHHELD, caption)
    for pattern in (OFFENSIVE_LATIN, OFFENSIVE_CJK):
        caption = pattern.sub(WITHHELD, caption)
    caption = shops_unnamed(caption)
    return BACKGROUND.sub(lambda m: "" if any(venue in m.group(1) for venue in VENUES) else m.group(), caption)


def luhn(digits):
    total = 0
    for index, char in enumerate(reversed(digits)):
        value = int(char)
        if index % 2:
            value *= 2
            value -= 9 if value > 9 else 0
        total += value
    return total % 10 == 0


def id_number(digits):
    """GB 11643's check digit on 18 characters (the last may be X)."""
    weights = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
    if not re.fullmatch(r"\d{17}[\dXx]", digits):
        return False
    check = "10X98765432"[sum(int(d) * w for d, w in zip(digits[:17], weights, strict=True)) % 11]
    return digits[17].upper() == check


def sensitive_numbers(text):
    """ID, bank card and mobile numbers, as internal/photos/textread's Numbers
    recognises them (runs of digits, spaces and dashes between groups allowed)."""
    found = []
    for match in re.finditer(r"\d[\d \-]{9,}[\dXx]", text):
        digits = re.sub(r"[ \-]", "", match.group())
        if (len(digits) == 18 and id_number(digits)) or (16 <= len(digits) <= 19 and digits.isdigit() and luhn(digits)) \
                or (len(digits) == 11 and digits[0] == "1" and digits[1] in "3456789"):
            found.append(digits)
    return found


def validate(plan, facts, key_photos, library_names, place_names):
    """G4's rules; [] when the plan may be shown. library_names holds every named
    person of the library, hidden ones included, so a hidden name is always
    caught; place_names holds the Chinese place names the index knows."""
    if not isinstance(plan, dict):
        return ["输出不是 JSON 对象"]
    problems = []
    if not {"title", "subtitle", "segments"} <= set(plan) <= {"mainline", "theme", "title", "subtitle", "segments"}:
        problems.append(f"字段应为 mainline、theme、title、subtitle、segments，实际是 {sorted(plan)}")
    title, subtitle, segments = plan.get("title"), plan.get("subtitle", ""), plan.get("segments")
    if not isinstance(title, str) or not title or width(title) > TITLE_MAX:
        problems.append(f"title 要 1–{TITLE_MAX} 个字")
    if not isinstance(subtitle, str) or width(subtitle) > SUBTITLE_MAX:
        problems.append(f"subtitle 不超过 {SUBTITLE_MAX} 个字")
    refs = {photo.ref for photo in key_photos}
    used = []
    if not isinstance(segments, list) or not 1 <= len(segments) <= SEGMENTS_MAX:
        problems.append(f"segments 要 1–{SEGMENTS_MAX} 段")
        segments = []
    lines = []
    for number, segment in enumerate(segments, start=1):
        if not isinstance(segment, dict):
            problems.append(f"第 {number} 段不是对象")
            continue
        photos, line, weight = segment.get("photos"), segment.get("line", ""), segment.get("weight")
        if not isinstance(photos, list) or not photos:
            problems.append(f"第 {number} 段没有照片")
        else:
            if len(photos) > 1:
                problems.append(f"第 {number} 段放了 {len(photos)} 张照片；每段只放一张")
            unknown = [p for p in photos if p not in refs]
            if unknown:
                problems.append(f"第 {number} 段的照片 {unknown} 不在卡片里")
            used += photos
        if not isinstance(line, str) or width(line) > LINE_MAX:
            problems.append(f"第 {number} 段的 line 不超过 {LINE_MAX} 个字")
        else:
            lines.append(line)
        if not isinstance(weight, int) or isinstance(weight, bool) or not 1 <= weight <= 10:
            problems.append(f"第 {number} 段的 weight 要是 1–10 的整数")
    repeated = sorted({p for p in used if used.count(p) > 1})
    if repeated:
        problems.append(f"照片 {repeated} 用了不止一次")
    text = "\n".join(part for part in [title, subtitle, *lines] if isinstance(part, str))
    allowed_names = {name for name, _count in facts.people} | set(facts.subjects)
    problems += [f"出现了卡片之外的人名“{name}”" for name in sorted(library_names)
                 if len(name) >= 2 and name in text and name not in allowed_names]
    card_text = " ".join([*allowed_names, *facts.home_cities])
    problems += [f"称谓“{word}”不在卡片里" for word in KINSHIP if word in text and word not in card_text]
    problems += relation_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += input_word_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += area_problems(text, card_places(facts, key_photos))
    problems += room_use_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += people_count_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += animal_count_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += background_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += dish_count_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += utensil_problems(text)
    problems += day_phrase_problems(text, key_photos, facts.start)
    problems += meal_count_problems(text, key_photos)
    problems += own_travel_problems(title, subtitle, [photo.caption for photo in key_photos if photo.caption])
    problems += list_problems(title, subtitle, card_places(facts, key_photos) | set(facts.destinations))
    problems += shop_name_problems(text, [photo.caption for photo in key_photos if photo.caption])
    problems += time_problems(text, [photo.caption for photo in key_photos if photo.caption], clock_times(key_photos))
    problems += meal_problems(text, key_photos)
    problems += season_problems(text, key_photos)
    problems += holiday_problems(text, facts.start, facts.end)
    allowed_places = {name for name, _count in facts.cities + facts.provinces} | set(facts.destinations) | set(facts.countries)
    for field, text_of in (("标题", title), ("副标题", subtitle)):
        if isinstance(text_of, str):
            problems += title_date_problems(field, text_of, facts.start, facts.end)
        if isinstance(text_of, str):
            problems += count_problems(text_of, facts)
        problems += event_trip_problems(field, text_of, facts.kind)
    ago = facts.today.year - facts.start.year
    for match in YEARS_AGO.finditer(text):
        if count_value(match.group(1)) != ago:
            problems.append(f"“{match.group()}”和卡片对不上：距今 {ago} 年")
    for name in sorted(set(COUNTRY_NAMES.values())):
        if name in text and name not in allowed_places:
            problems.append(f"出现了卡片之外的国家“{name}”")
    for name in sorted(place_names):
        if len(name) >= 2 and name in text and name not in allowed_places and not any(name in p for p in allowed_places):
            problems.append(f"出现了卡片之外的地名“{name}”")
    card_text = " ".join([*allowed_places, *facts.home_cities, *(name for name, _count in facts.people), *facts.subjects,
                          facts.label or "", *(photo.caption for photo in key_photos if photo.caption)])
    problems += [f"“{word}”像是译写的外文地名，卡片上没有；地名照卡片原样写"
                 for word in rendered_names(text, card_text, [*allowed_places, *facts.home_cities])]
    # The key photos' own dates are on the card too (a trip's middle days).
    allowed = allowed_numbers(facts) | COMMON_SMALL | {
        n for photo in key_photos if photo.taken_at for n in (photo.taken_at.month, photo.taken_at.day)}
    # A number the card's own photo description gives (三位成年人) may be repeated.
    allowed |= {n for photo in key_photos if photo.caption for n in numbers_in(photo.caption)}
    strange = sorted({n for n in numbers_in(text) if n not in allowed})
    if strange:
        problems.append(f"数字 {strange} 在卡片里找不到")
    if sensitive_numbers(text):
        problems.append("含有证件号、银行卡号或手机号")
    if EMOJI.search(text):
        problems.append("不要用表情符号")
    if ENGLISH_SENTENCE.search(text):
        problems.append("不要写英文句子")
    if offensive_words(text):  # the word is left out, so the retry does not read it again
        problems.append("有不宜放进回忆的词（脏话、侮辱或色情字眼），不要复述照片里的文字")
    guessed = guessed_words(text)
    if guessed:
        problems.append(f"“{'”“'.join(guessed)}”是看图猜的：照片看不出人在想什么、为了什么，只写看得见的人、动作和东西")
    sequence = sequence_words(text)
    if sequence:
        problems.append(f"“{'”“'.join(sequence)}”是编的：照片看不出先后和原因，只写看得见的人、动作和东西")
    return problems


def tidy(plan):
    """G4's harmless clean-up: trim spaces, use full-width commas and colons, and
    drop the punctuation a cut title or subtitle ends on."""
    def clean(value):
        return value.strip().replace(",", "，").replace(":", "：") if isinstance(value, str) else value

    def ending(value):  # what a cut title leaves behind: 2013 年 8 月 21 日：
        return value.rstrip("，、：；,:;（(《“ ") if isinstance(value, str) else value
    if not isinstance(plan, dict):
        return plan
    tidied = {key: clean(value) for key, value in plan.items()}
    for key in ("title", "subtitle"):
        if key in tidied:
            tidied[key] = ending(tidied[key])
    if isinstance(plan.get("segments"), list):
        tidied["segments"] = [{**s, "line": clean(s.get("line", ""))} if isinstance(s, dict) else s for s in plan["segments"]]
    return tidied


def parse(text):
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        match = re.search(r"\{.*\}", text or "", re.DOTALL)
        if match:
            try:
                return json.loads(match.group())
            except ValueError:
                return None
        return None


NUMERAL = r"[\d一二三四五六七八九十]{1,4}"
# A leading 2013 年 2 月 5 日 / 11 月 22 日至 23 日 / 七月: a month, with its year and day
# if any, the part of the day right after it (6 月 5 日晚的烤鱼) and the comma. A year
# alone (2007 年夏末), a day count (七日游) and a date mid-sentence (记录全家在 8 月 21
# 日的时光, which would not read without it) stay.
# 初 / 中旬 / 底 go with the month: v4 cut "七月初的客厅" to "初的客厅". So does a day
# written without 日, lunar or not: "九月初九的老街小吃" was cut to "九的老街小吃";
# a bare numeral day goes only before 的 or a break.
DATE_PHRASE = re.compile(rf"\s*(?:\d{{4}}\s*年\s*)?{NUMERAL}\s*月"
                         r"(?:(?:初|廿)[一二三四五六七八九十]{1,2}[日号]?|[一二三四五六七八九十]{1,3}(?=[的\s，,、：:]|$)|[上中下]旬|初|中|底|末)?"
                         rf"(?:\s*{NUMERAL}\s*[日号])?"
                         rf"(?:\s*[至到~\-–—]\s*(?:{NUMERAL}\s*月\s*)?{NUMERAL}\s*[日号])?"
                         r"(?:清晨|早上|上午|中午|下午|傍晚|晚上|夜里|晚|晨)?的?[\s，,、：:]*")
BREAKS = "，、；"


def width(text):
    """Length as shown: a Latin letter, digit or space is half a Chinese character.
    By plain count, La Conception 攀岩记 was 17 and sent back twice."""
    return sum(0.5 if ord(char) < 128 else 1 for char in text)


def words(plan):
    """G4's mechanical repair of the title and subtitle, and of over-long lines.
    The model wrote a date into the title or subtitle in most answers even when
    sent back, and the date shows on its own: it is
    taken out, unless the title would be left with fewer than 4 characters
    (2013 年 8 月 21 日晨), which G4 then sends back. A subtitle or line over its
    limit is cut at the last comma inside it, if that keeps half of it."""
    if not isinstance(plan, dict):
        return plan, []
    notes, fixed = [], dict(plan)
    for key, least in (("title", 4), ("subtitle", 0)):
        value = fixed.get(key)
        found = DATE_PHRASE.match(value) if isinstance(value, str) else None
        if not found:
            continue
        stripped = value[found.end():].strip(" ，、：；·")
        if len(stripped) >= least:
            fixed[key] = stripped
            notes.append(f"去掉{'标题' if key == 'title' else '副标题'}里的日期：{value}")

    def cut(value, limit):
        if not isinstance(value, str) or width(value) <= limit:
            return value
        end = max(i for i in range(len(value) + 1) if width(value[:i]) <= limit)
        at = max(value.rfind(mark, 0, end + 1) for mark in BREAKS)
        if at <= 0:  # no comma to cut at: left whole for G4 to send back, not cut mid-word
            return value
        return value[:at] if width(value[:at]) >= limit / 2 else value
    subtitle = cut(fixed.get("subtitle"), SUBTITLE_MAX)
    if subtitle != fixed.get("subtitle"):
        notes.append(f"副标题在逗号处截短：{fixed['subtitle']}")
        fixed["subtitle"] = subtitle
    if isinstance(fixed.get("segments"), list):
        segments = []
        for segment in fixed["segments"]:
            if isinstance(segment, dict):
                line = cut(segment.get("line"), LINE_MAX)
                if line != segment.get("line"):
                    notes.append(f"故事线在逗号处截短：{segment['line']}")
                    segment = {**segment, "line": line}
            segments.append(segment)
        fixed["segments"] = segments
    return fixed, notes


# A card place right before one of these reads as the name of one institution ("楚川博物馆"
# reads as one named museum; the photo was in some museum in that city), so 的 goes between them
# unless the card itself has the name; before another 的 it is 一座 / 一所 instead.
# Shops (海澄餐厅, 漓城书店) and a city's station read as "one there", and are left.
INSTITUTIONS = {"博物馆": "座", "美术馆": "座", "艺术馆": "座", "图书馆": "座", "科技馆": "座", "纪念馆": "座",
                "展览馆": "座", "体育馆": "座", "大剧院": "座", "动物园": "座", "植物园": "座", "海洋馆": "座",
                "水族馆": "座", "公园": "座", "大学": "所", "医院": "家"}


def separate_institutions(plan, places, card_text):
    """Puts 的 between a card place and an institution after it, in every field."""
    if not isinstance(plan, dict) or not places:
        return plan, []
    pattern = re.compile("(" + "|".join(map(re.escape, sorted(places, key=len, reverse=True))) + ")("
                         + "|".join(INSTITUTIONS) + ")(的?)")

    def one(m):
        if m.group(1) + m.group(2) in card_text:
            return m.group()
        if m.group(3):
            return f"{m.group(1)}一{INSTITUTIONS[m.group(2)]}{m.group(2)}的"
        return f"{m.group(1)}的{m.group(2)}"

    def fix(text):
        return pattern.sub(one, text) if isinstance(text, str) else text
    notes, fixed = [], dict(plan)
    for key in ("title", "subtitle"):
        if fix(fixed.get(key)) != fixed.get(key):
            notes.append(f"地名和机构名之间加“的”：{fixed[key]}")
            fixed[key] = fix(fixed[key])
    if isinstance(fixed.get("segments"), list):
        segments = []
        for segment in fixed["segments"]:
            if isinstance(segment, dict) and fix(segment.get("line")) != segment.get("line"):
                notes.append(f"地名和机构名之间加“的”：{segment['line']}")
                segment = {**segment, "line": fix(segment["line"])}
            segments.append(segment)
        fixed["segments"] = segments
    return fixed, notes


PHOTO_PLACE = re.compile(r"^[^；]*?，([^，；]+)；")


def card_places(facts, key_photos):
    """The place names a title may glue to an institution: the card's and each key photo's."""
    names = {name for name, _count in facts.cities + facts.provinces} | set(facts.destinations)
    for photo in key_photos:
        found = PHOTO_PLACE.match(photo.caption or "")
        if found:
            names.add(found.group(1))
    return {name for name in names if len(name) >= 2}


def repair(plan, refs):
    """G4's mechanical repair of the storyline: a photo named again in a later
    segment is dropped there, a segment left without photos goes, and key
    photos no segment names get a segment of their own at the end. Returns the
    plan and what was changed; the words are left as the model wrote them."""
    if not isinstance(plan, dict) or not isinstance(plan.get("segments"), list):
        return plan, []
    notes, used, segments = [], set(), []
    for segment in plan["segments"]:
        if not isinstance(segment, dict) or not isinstance(segment.get("photos"), list):
            segments.append(segment)
            continue
        kept = [ref for ref in segment["photos"] if ref in refs and ref not in used]
        if len(kept) != len(segment["photos"]):
            notes.append(f"去掉重复或不认识的照片 {[r for r in segment['photos'] if r not in kept]}")
        used.update(kept)
        if kept:
            segments.append({**segment, "photos": kept})
        else:
            notes.append(f"去掉了没有照片的一段：{segment.get('line', '')}")
    for ref in refs:
        if ref not in used:
            segments.append({"photos": [ref], "line": "", "weight": 5})
            notes.append(f"补上没用到的照片 {ref}")
    return {**plan, "segments": segments[:SEGMENTS_MAX]}, notes


def write_story(facts, key_photos, ask, library_names=(), place_names=(), look=None):
    """G3, G4, then G5 when look is given: ask(prompt, schema) returns the model's text (or
    raises when the model is unavailable); look(photo, prompt, schema) asks the same model
    about one photo's image. Returns the title, subtitle, segments, where they came from,
    what the repair changed, every rejected attempt's problems and the rejected answers
    themselves, and with look what each photo was checked for, whether it was rewritten, and
    the photos whose check got no answer (look_failed: such a story was not fully checked)."""
    template = template_title(facts)
    text = card(facts, key_photos, template)
    refs = [photo.ref for photo in key_photos]
    schema = plan_schema(refs)
    attempts, answers, theme, mainline = [], [], None, None

    def finish(answer, last):
        nonlocal theme, mainline
        parsed = tidy(parse(answer))
        if isinstance(parsed, dict) and isinstance(parsed.get("theme"), str):
            theme, mainline = parsed["theme"], parsed.get("mainline")
        plan, worded = words(parsed)
        plan, named = separate_institutions(plan, card_places(facts, key_photos), text)
        plan, aged = fix_years_ago(plan, facts.today.year - facts.start.year)
        plan, clocked = fix_clock_words(plan, key_photos)
        plan, inputs = fix_input_words(plan, key_photos)
        plan, areas = fix_areas(plan, facts, key_photos)
        plan, listed = fix_listed_subtitle(plan, card_places(facts, key_photos) | set(facts.destinations), last)
        plan, repeated = fix_repeated_subtitle(plan)
        plan, utensils = fix_utensils(plan)
        plan, christmas = fix_bare_christmas(plan, facts, key_photos)
        plan, lines = fix_repeated_lines(plan)
        plan, meals = fix_meal_count(plan, key_photos)
        areas += listed + repeated + utensils + christmas + lines + meals
        plan, repaired = repair(plan, refs)
        problems = validate(plan, facts, key_photos, set(library_names), set(place_names))
        return plan, worded + named + aged + clocked + inputs + areas + repaired, problems

    def ask_for(prompt):
        try:
            answer = ask(prompt, schema)
        except (OSError, TimeoutError, ValueError) as error:
            attempts.append([f"模型不可用：{error}"])
            return None
        answers.append(answer)
        return answer

    def written(plan, repaired, **more):
        return {"title": plan["title"], "subtitle": plan["subtitle"], "segments": plan["segments"],
                "source": "model", "repaired": repaired, "rejected": attempts, "answers": answers[:-1],
                **theme_fields(theme, mainline), **more}

    for _round in range(2):
        answer = ask_for(plan_prompt(text, attempts[-1] if attempts else ()))
        if answer is None:
            break
        plan, repaired, problems = finish(answer, _round == 1)
        if problems:
            attempts.append(problems)
            continue
        if look is None:
            return written(plan, repaired)
        checks = look_again(plan, key_photos, look)
        doubts = doubtful(checks)
        looked = {"checked": checks}
        if len(checks) < len(refs):
            looked["look_failed"] = [ref for ref in refs if ref not in checks]
        if not doubts:
            return written(plan, repaired, **looked, rewritten=False)
        # G5: what the photos do not bear out is taken out or said more generally.
        before = {"title": plan["title"], "subtitle": plan["subtitle"], "segments": plan["segments"]}
        for attempt in range(2):
            answer = ask_for(rewrite_prompt(text, plan, doubts, attempts[-1] if attempt else ()))
            if answer is None:
                break
            plan2, repaired2, problems = finish(answer, attempt == 1)
            if not problems:
                return written(plan2, repaired + repaired2, **looked, rewritten=True, before_rewrite=before)
            attempts.append(problems)
        break
    return {"title": template[0], "subtitle": template[1], "segments": template_segments(key_photos),
            "source": "template", "repaired": [], "rejected": attempts, "answers": answers,
            **theme_fields(theme, mainline)}


# --- G5: look at the photos again -------------------------------------------
# The rules check the text against the photo descriptions, so a description's own misreading
# goes through: a hall taken for an airport, 酸菜鱼 read off a sign as 酸莱鱼.
# Each photo is asked about once more, now with the text in hand, claim by claim. What it
# cannot make out is said more generally, what it sees otherwise is taken out.
LOOK_VERDICTS = ("看得到", "看不清", "不对")
LOOK_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["checks"], "properties": {
    "checks": {"type": "array", "maxItems": 8, "items": {
        "type": "object", "additionalProperties": False, "required": ["words", "verdict"],
        "properties": {"words": {"type": "string", "minLength": 1, "maxLength": 16},
                       "verdict": {"type": "string", "enum": list(LOOK_VERDICTS)}}}}}}
LOOK_PROMPT = ("这是一组照片里的 {ref}。下面是给这组照片写的回忆。只看这张照片，"
               "把下面文字里和这张照片有关的具体说法（东西、地点、场所、招牌上的字、动作、人数、数量、时段）逐个摘出来，"
               "每个照抄原文的几个字，再判断：照片里清楚看得到的写“看得到”；照片里有、但看不清或拿不准的写“看不清”；"
               "照片里明明不是这样的写“不对”。标题和副标题说的是整组照片，这张照片判断不了的说法不要摘。只输出 JSON。\n\n")


def look_text(plan, ref):
    line = next((s.get("line", "") for s in plan["segments"] if ref in s.get("photos", [])), "")
    return f"标题：{plan['title']}\n副标题：{plan['subtitle']}\n这张照片的一句话：{line or '（没有）'}", line


def look_again(plan, key_photos, look):
    """{ref: [{"words", "verdict", "in"}]}: each photo's claims, with where the words stand
    (title, subtitle, line). Words the text does not hold are dropped. A photo whose check
    got no usable answer is left out: absent is not the same as nothing to check (an empty list)."""
    checks = {}
    for photo in key_photos:
        text, line = look_text(plan, photo.ref)
        try:
            answer = parse(look(photo, LOOK_PROMPT.format(ref=photo.ref) + text, LOOK_SCHEMA))
        except (OSError, TimeoutError, ValueError):
            continue
        if not isinstance(answer, dict) or not isinstance(answer.get("checks"), list):
            continue
        found = []
        for item in answer["checks"]:
            if not isinstance(item, dict) or item.get("verdict") not in LOOK_VERDICTS:
                continue
            claim = (item.get("words") or "").strip("“”\" 。，")
            where = [field for field, value in (("title", plan["title"]), ("subtitle", plan["subtitle"]), ("line", line))
                     if claim and claim in value]
            if where:
                found.append({"words": claim, "verdict": item["verdict"], "in": where})
        checks[photo.ref] = found
    return checks


def doubtful(checks):
    """The claims to rewrite: [(words, verdict, ref or None)]. A line's claim is judged by its
    own photo. A title's or subtitle's stands if any photo sees it, is wrong if a photo says
    so and none sees it, and is unclear otherwise."""
    doubts, whole = [], {}
    for ref, found in checks.items():
        for item in found:
            if "line" in item["in"] and item["verdict"] != "看得到":
                doubts.append((item["words"], item["verdict"], ref))
            if {"title", "subtitle"} & set(item["in"]):
                whole.setdefault(item["words"], set()).add(item["verdict"])
    for claim, verdicts in whole.items():
        if "看得到" in verdicts:
            continue
        doubts.append((claim, "不对" if "不对" in verdicts else "看不清", None))
    return doubts


REWRITE_RULES = ("上面这一版已经拿照片逐张核对过，核对结果在下面。请改写：标为“不对”的说法删掉，或改成照片里看得到的；"
                 "标为“看不清”的说法换成笼统的说法（比如“一家店”“一处大厅”“一桌饭菜”）；"
                 "照片里看得到的可以写具体，写得像在讲一件事，不要罗列。主线不变，其余规则照旧。")


def rewrite_prompt(card_text, plan, doubts, violations=()):
    shown = json.dumps({"title": plan["title"], "subtitle": plan["subtitle"],
                        "segments": [{"photos": seg["photos"], "line": seg.get("line", ""), "weight": seg.get("weight", 5)}
                                     for seg in plan["segments"]]}, ensure_ascii=False)
    found = "\n".join(f"- “{claim}”{'（' + ref + '）' if ref else '（标题或副标题）'}：{verdict}" for claim, verdict, ref in doubts)
    return plan_prompt(card_text + f"\n\n上一版：{shown}\n\n{REWRITE_RULES}\n核对结果：\n{found}", violations)


def theme_fields(theme, mainline=None):
    """The model's main thread and whether it found none; a template story keeps the last answer's."""
    if theme is None:
        return {}
    return {"mainline": mainline, "theme": theme,
            "no_theme": mainline == "说不出" or theme.strip(" 。，“”\"") in NO_THEME or not theme.strip()
            or any(word in theme for word in NO_THEME_WORDS)}


# --- blind review (stage 5 hands it to stage 6) ------------------------------
BLIND_HEADER = ("story", "A", "B")


def key_path(sheet):
    """Where a blind sheet's order is kept: beside it, never in it (judges read the sheet)."""
    return os.path.splitext(sheet)[0] + "-key.csv"


def write_blind(rows, out):
    """rows: (story, A, B, order). The sheet for the judges holds story, A and B only;
    the order (which version is A) goes to key_path(out), for scoring."""
    with open(out, "w", encoding="utf-8", newline="") as sheet, \
            open(key_path(out), "w", encoding="utf-8", newline="") as key:
        judges, scorer = csv.writer(sheet), csv.writer(key)
        judges.writerow(BLIND_HEADER)
        scorer.writerow(["story", "order"])
        for story, a, b, order in rows:
            judges.writerow([story, a, b])
            scorer.writerow([story, order])


def blind_sheet(results, out):
    """A CSV where each story's model and template titles are A and B in an order
    fixed by a hash of the key, so judges cannot tell which is which; the order is
    written to a separate file (key_path) that the judges are not given."""
    rows = []
    for story in sorted(results, key=lambda s: s["key"]):
        if story.get("source") != "model":
            continue
        model = f"{story['title']}（{story['subtitle']}）"
        template = f"{story['template_title']}（{story['template_subtitle']}）"
        model_first = variant(story["key"], 2) == 0
        rows.append((story["key"], model if model_first else template, template if model_first else model,
                     "model-first" if model_first else "template-first"))
    write_blind(rows, out)


def blind_order(sheet):
    """{story: order} from the sheet's key file; a sheet written before the order was
    moved out still carries it in its own "order" column."""
    path = key_path(sheet)
    with open(path if os.path.exists(path) else sheet, encoding="utf-8", newline="") as file:
        return {row["story"]: row["order"] for row in csv.DictReader(file)}


# The two versions a blind sheet compares: blind_sheet's, and the finished trial of stories written without captions.
BLIND_PAIRS = (("model", "template"), ("captioned", "structured"))


def blind_score(sheet, judged):
    """How often the judges prefer the first version of the sheet's pair (BLIND_PAIRS) over the
    other (prefer: A, B or 同样), ties left out, with its Wilson lower bound."""
    order = blind_order(sheet)
    orders = set(order.values())
    pair = next((p for p in BLIND_PAIRS if orders <= {f"{name}-first" for name in p}), None)
    if pair is None:
        raise ValueError(f"{sheet}: cannot tell which version is A from {sorted(orders)}")
    wins = total = ties = 0
    with open(judged, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            prefer = row["prefer"].strip().upper()
            if row["story"] not in order or prefer not in ("A", "B"):
                ties += prefer not in ("A", "B")
                continue
            total += 1
            wins += (prefer == "A") == (order[row["story"]] == f"{pair[0]}-first")
    return {"version": pair[0], "against": pair[1], "judged": total, "ties": ties, "wins": wins, "share": wins / total if total else None,
            "lower": wilson_lower(wins, total) if total else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sheet = sub.add_parser("blind-sheet")
    sheet.add_argument("--results", required=True, help="JSON list of stories with key, title, subtitle, source, template_title, template_subtitle")
    sheet.add_argument("--out", required=True)
    score = sub.add_parser("blind-score")
    score.add_argument("--sheet", required=True)
    score.add_argument("--judged", required=True, help="CSV story,prefer (A, B or 同样)")
    args = parser.parse_args()
    if args.command == "blind-sheet":
        with open(args.results, encoding="utf-8") as file:
            blind_sheet(json.load(file), args.out)
    else:
        print(json.dumps(blind_score(args.sheet, args.judged), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
