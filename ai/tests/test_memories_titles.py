"""Titles of the album-memories experiment: G1 templates, G3 cards, G4 checks (no model)."""

import dataclasses
import json
import os
import tempfile
import unittest
from datetime import date, datetime
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_titles as titles
from eval.memories_titles import KeyPhoto, StoryFacts

TODAY = date(2026, 11, 12)


def facts(kind="event", **fields):
    base = {"kind": kind, "key": f"{kind}:x", "today": TODAY, "start": datetime(2023, 5, 3, 10), "end": datetime(2023, 5, 3, 18),
            "photos": 10}
    base.update(fields)
    return StoryFacts(**base)


KEYS = [KeyPhoto("p1", "k1", datetime(2023, 5, 3, 10), 0.9, ["小明"], "孩子在草地上放风筝"),
        KeyPhoto("p2", "k2", datetime(2023, 5, 3, 12), 0.7),
        KeyPhoto("p3", "k3", datetime(2023, 5, 3, 9), 0.6)]


class TemplateTest(unittest.TestCase):
    def test_on_this_day_names_place_and_people_when_they_qualify(self):
        story = facts("on_this_day", key="on_this_day:05-03:2023", start=datetime(2023, 5, 3, 9), end=datetime(2023, 5, 3, 20),
                      people=[("小明", 6), ("奶奶", 2)], cities=[("白鹭", 5), ("青石", 1)], located=6)
        title, subtitle = titles.template_title(story)
        self.assertIn(title, ("3 年前的今天", "2023 年的今天"))
        # Date, city and person come to 25 characters, within A's 28 (I1).
        self.assertEqual(subtitle, "2023 年 5 月 3 日 · 白鹭 · 和小明")
        many = facts("on_this_day", key="on_this_day:11-12:2023", start=datetime(2023, 11, 12, 9), end=datetime(2023, 11, 12, 20),
                     people=[("欧阳小明", 6), ("司马大宝", 6)], cities=[("乌鲁木齐", 5)], located=6)
        # 35 characters: the next step drops the people.
        self.assertEqual(titles.template_title(many)[1], "2023 年 11 月 12 日 · 乌鲁木齐")
        no_city = facts("on_this_day", key="on_this_day:05-03:2023", start=datetime(2023, 5, 3, 9), end=datetime(2023, 5, 3, 20),
                        people=[("小明", 6), ("奶奶", 2)])
        self.assertEqual(titles.template_title(no_city)[1], "2023 年 5 月 3 日 · 和小明")
        pair = facts("on_this_day", key="on_this_day:05-03:2023", start=datetime(2023, 5, 3, 9), end=datetime(2023, 5, 3, 20),
                     people=[("小明", 6), ("奶奶", 5)])
        self.assertEqual(titles.template_title(pair)[1], "2023 年 5 月 3 日 · 小明和奶奶")

    def test_event_in_the_home_city_names_neither_city_nor_lone_faces(self):
        story = facts(people=[("小明", 3)], cities=[("青石", 9)], located=9, home_cities=frozenset({"青石"}))
        self.assertEqual(titles.template_title(story), ("2023 年 5 月 3 日", "10 张"))
        away = facts(cities=[("白鹭", 9)], located=9, home_cities=frozenset({"青石"}))
        self.assertIn(titles.template_title(away)[0], ("在白鹭的一天", "白鹭的 5 月 3 日"))
        two = facts(key="event:two", people=[("小明", 6), ("奶奶", 5)])
        self.assertIn(titles.template_title(two)[0], ("小明和奶奶的 5 月 3 日", "小明和奶奶的一天"))

    def test_people_phrase(self):
        self.assertEqual(titles.people_phrase(["小明"]), "小明")
        self.assertEqual(titles.people_phrase(["小明", "奶奶"]), "小明和奶奶")
        self.assertEqual(titles.people_phrase(["小明", "奶奶", "爷爷"]), "小明、奶奶等 3 人")

    def test_trip_falls_back_from_cities_to_province_to_month(self):
        trip = facts("trip", key="trip:2023-05-01", start=datetime(2023, 5, 1), end=datetime(2023, 5, 4), days=4,
                     destinations=["白鹭", "云溪", "松岭"])
        self.assertEqual(titles.template_title(trip), ("白鹭等 3 地", "2023 年 5 月 · 4 天"))
        bare = facts("trip", key="trip:2023-05-01", start=datetime(2023, 5, 1), end=datetime(2023, 5, 4), days=4)
        self.assertEqual(titles.template_title(bare)[0], "2023 年 5 月的旅行")
        province = facts("trip", key="trip:2023-05-01", start=datetime(2023, 5, 1), days=4, provinces=[("浙江省", 8)], located=10)
        self.assertEqual(titles.template_title(province)[0], "浙江省之旅")

    def test_person_theme_kinds_and_stable_variants(self):
        recent = facts("person_recent", key="person_recent:小明:2026-3", subjects=["小明"],
                       start=datetime(2026, 8, 20), end=datetime(2026, 11, 1))
        self.assertIn(titles.template_title(recent)[0], ("最近的小明", "小明的近况"))
        self.assertEqual(titles.template_title(recent), titles.template_title(recent))
        theme = facts("theme", key="theme:snow:2023", label="雪", start=datetime(2023, 1, 5), end=datetime(2023, 2, 20))
        self.assertEqual(titles.template_title(theme)[1], "10 张 · 1–2 月")
        together = facts("person_together", key="person_together:a+b:2023", subjects=["小明", "小红"])
        self.assertEqual(titles.template_title(together)[1], "2023 年的合照")

    def test_too_long_falls_back(self):
        story = facts(people=[("一个非常非常非常长的名字啊呀", 9)])
        title, _ = titles.template_title(story)
        self.assertLessEqual(len(title), titles.TITLE_MAX)
        self.assertEqual(title, "2023 年 5 月 3 日")

    def test_template_segments_follow_capture_time(self):
        self.assertEqual([s["photos"] for s in titles.template_segments(KEYS)], [["p3"], ["p1"], ["p2"]])


class VisitTest(unittest.TestCase):
    def test_a_repeated_destination_says_so_and_never_says_hometown(self):
        # The third trip of a library with the same main destination.
        trip = facts("trip", key="trip:2021-05-02", start=datetime(2021, 5, 2), end=datetime(2021, 5, 3), days=2,
                     destinations=["大理"], visit=3, previous_visit=datetime(2020, 10, 3, 9))
        self.assertEqual(titles.template_title(trip)[0], "又到大理")
        card = titles.card(trip, KEYS, titles.template_title(trip))
        self.assertIn("到访：第 3 次到大理（上一次：2020 年 10 月）", card)
        self.assertTrue({3, 2020, 10} <= titles.allowed_numbers(trip))
        first = dataclasses.replace(trip, visit=None, previous_visit=None)
        self.assertEqual(titles.template_title(first)[0], "大理之旅")
        self.assertNotIn("到访", titles.card(first, KEYS, titles.template_title(first)))
        self.assertEqual(titles.relation_problems("回老家过年", ["一家人在客厅吃饭"]),
                         ["照片描述里没有“老家”这层关系，不要写"])
        self.assertEqual(titles.relation_problems("又到大理", ["夜晚的街道"]), [])


class DestinationDaysTest(unittest.TestCase):
    def test_the_card_gives_days_and_only_main_destinations_are_counted(self):
        # 4 days in the main city, one each in two others, over 6 days.
        trip = facts("trip", key="trip:2021-04-03", start=datetime(2021, 4, 3), end=datetime(2021, 4, 8), days=6,
                     destinations=["锦川", "嘉屿", "眉山"], destination_days=[4, 1, 1])
        card = titles.card(trip, KEYS, titles.template_title(trip))
        self.assertIn("目的地：锦川 4 天、嘉屿 1 天、眉山 1 天，共 6 天", card)
        self.assertEqual(titles.main_destinations(trip), ["锦川", "嘉屿", "眉山"])  # 1 of 6 days is over a tenth
        long = dataclasses.replace(trip, days=14, end=datetime(2021, 4, 16))
        self.assertEqual(titles.main_destinations(long), ["锦川"])
        self.assertEqual(titles.template_title(long)[0], "锦川之旅")
        self.assertEqual(titles.count_problems("锦川三地游", long), ["“三地”和卡片对不上：卡片上主要目的地是 1 个"])
        self.assertEqual(titles.count_problems("锦川三地游", trip), [])
        # camroll trip:2007-03-02: the main destination fell back to a region (admin1); the
        # card keeps it as a fact, the template names the country.
        namibia = facts("trip", key="trip:2007-03-02", start=datetime(2007, 3, 2), end=datetime(2007, 3, 10), days=9,
                        destinations=["卡拉斯区", "库内内区", "斯瓦科普蒙德"], destination_days=[4, 3, 2],
                        countries=["纳米比亚"], main_level="admin1")
        self.assertEqual(titles.template_title(namibia)[0], "纳米比亚之旅")
        self.assertIn("目的地：卡拉斯区 4 天、库内内区 3 天、斯瓦科普蒙德 2 天", titles.card(namibia, KEYS, titles.template_title(namibia)))
        # 双城 counts as two; a count that equals the days gets a hint (trip retest).
        self.assertEqual(titles.count_problems("双城记", trip), ["“双城”和卡片对不上：卡片上主要目的地是 3 个"])
        four = dataclasses.replace(trip, days=4)
        self.assertEqual(titles.count_problems("锦川四地游", four),
                         ["“四地”和卡片对不上：卡片上主要目的地是 3 个；这趟共 4 天，写天数用“天”或“日”"])
        # A short form of the card's places is not a rendered foreign name (曼帕: 曼诺, 帕岸岛).
        self.assertEqual(titles.rendered_names("曼帕四日", "曼诺 帕岸岛", ["曼诺", "帕岸岛"]), [])
        self.assertEqual(titles.rendered_names("曼帕四日", "", []), ["曼帕"])
        self.assertEqual(titles.rendered_names("山姆草地", "Mount Pleasant", ["青石"]), ["山姆"])
        # Days not known (older trip files): every destination counts, as before.
        self.assertEqual(titles.main_destinations(dataclasses.replace(trip, destination_days=[])), ["锦川", "嘉屿", "眉山"])


class CardTest(unittest.TestCase):
    def test_card_holds_facts_and_refs_not_keys(self):
        story = facts(people=[("小明", 8)], cities=[("白鹭", 9)], located=9)
        text = titles.card(story, KEYS, titles.template_title(story))
        self.assertIn("人物：小明", text)
        self.assertIn("地点：白鹭", text)
        self.assertIn("- p1；分数 0.90；小明；孩子在草地上放风筝", text)
        self.assertNotIn("10:00", text)  # no clock times: a copied time reads badly
        self.assertNotIn("k1", text)
        self.assertIn("参考标题（至少要比它好）：和小明的一天", text)
        self.assertIn("上一次的输出不合规则", titles.plan_prompt(text, ["x"]))
        # A dated reference is left out: the model copied it into its own title.
        dated = titles.card(story, KEYS, ("2023 年 5 月 3 日", "10 张"))
        self.assertNotIn("参考标题", dated)

    def test_the_card_names_where_the_key_photos_are(self):
        # Most photos in one district, the key photos in another.
        story = facts(cities=[("松岭", 6), ("云溪", 3)], located=9)
        below = [KeyPhoto(f"p{n}", f"k{n}", datetime(2023, 5, 3, 19), None, caption=f"5 月 3 日，云溪；街头的灯火 {n}") for n in (1, 2)]
        self.assertIn("地点：松岭、云溪\n", titles.card(story, below, titles.template_title(story)))
        mixed = [*below, KeyPhoto("p3", "k3", datetime(2023, 5, 3, 20), None, caption="5 月 3 日，松岭；高处看夜景")]
        self.assertIn("地点：松岭\n", titles.card(story, mixed, titles.template_title(story)))

    def test_card_withholds_offensive_words_from_the_photo(self):
        # Stage 6: the description quoted a magazine cover, and the story copied it.
        story = facts(cities=[("波特兰", 6)], located=6)
        photos = [KeyPhoto("p1", "k1", datetime(2010, 7, 10), None, caption="一个打开的纸箱里放着两本封面写着“bitch”的杂志。"),
                  KeyPhoto("p2", "k2", datetime(2010, 7, 10), None, caption="一家名为“Garry Owen Hotel”的旅馆")]
        text = titles.card(story, photos, titles.template_title(story))
        self.assertIn("- p1；一个打开的纸箱里放着两本封面写着（文字略）的杂志。", text)
        self.assertNotIn("bitch", text)
        # Every quote goes: a sign's words are often misread (酸菜鱼 read as 酸莱鱼).
        self.assertIn("- p2；一家名为（文字略）的旅馆", text)
        self.assertEqual(titles.masked_caption("墙上涂着 fuck 和“Hauptbahnhof”"), "墙上涂着 （文字略） 和（文字略）")
        self.assertIsNone(titles.masked_caption(None))

    def test_a_shop_name_and_a_venue_behind_people_leave_the_card(self):
        # A dish read off a sign wrongly; a hall behind a hand taken for an airport.
        self.assertEqual(titles.masked_caption("一人在海澄湾酸莱鱼餐厅用餐，桌上摆着一盆鱼和米饭。"), "一人在一家餐厅用餐，桌上摆着一盆鱼和米饭。")
        self.assertEqual(titles.masked_caption("一人举着相机，背景是机场航站楼。"), "一人举着相机。")
        for caption in ("顾客在面包店挑选", "两人坐在顶楼餐厅", "男士在装修简洁的餐厅", "一家馄饨店",  # kinds of shop
                        "渡轮驶过江面，背景是连绵的群山。"):  # a background with no venue stays
            self.assertEqual(titles.masked_caption(caption), caption)
        self.assertEqual(titles.masked_caption("街角一家海澄湾酸莱鱼餐厅"), "街角一家餐厅")
        self.assertEqual(titles.masked_caption("夜色里，白鹭湖湾酒店的招牌亮着"), "夜色里，白鹭湖湾酒店的招牌亮着")  # a landmark
        self.assertEqual(titles.background_problems("湖边的午餐与机场的送别", ["一人举着相机，背景是机场航站楼"]),
                         ["“机场”只在照片背景里，背景常认错；不写背景里的场所，写主线"])
        self.assertEqual(titles.background_problems("机场送别", ["一男一女在机场", "背景是机场航站楼"]), [])
        self.assertEqual(titles.shop_name_problems("酸莱鱼之夜", ["一人在海澄湾酸莱鱼餐厅用餐"]), [])  # a piece: left to the card
        self.assertEqual(titles.shop_name_problems("海澄湾酸莱鱼之夜", ["一人在海澄湾酸莱鱼餐厅用餐"]),
                         ["“海澄湾酸莱鱼”是招牌上的店名，常认错；不写店名，写主线"])


def good_plan():
    return {"title": "小明放风筝", "subtitle": "白鹭 · 10 张",
            "segments": [{"photos": ["p3"], "line": "一早出门", "weight": 6}, {"photos": ["p2"], "line": "草地上", "weight": 3},
                         {"photos": ["p1"], "line": "孩子在放风筝", "weight": 5}]}


class ValidateTest(unittest.TestCase):
    def setUp(self):
        self.story = facts(people=[("小明", 8)], cities=[("白鹭", 9)], located=9)
        self.library = {"小明", "王阿姨", "老张"}  # 老张 is hidden: not on the card
        self.places = {"白鹭", "青石", "枫川"}

    def check(self, plan):
        return titles.validate(plan, self.story, KEYS, self.library, self.places)

    def test_a_good_plan_passes(self):
        self.assertEqual(self.check(good_plan()), [])
        self.assertEqual(self.check({"theme": "西湖边放风筝", **good_plan()}), [])

    def test_the_main_thread_comes_first_and_none_is_marked(self):
        schema = titles.plan_schema(["p1"])
        self.assertIn("theme", schema["required"])
        self.assertEqual(list(schema["properties"])[:2], ["mainline", "theme"])
        self.assertEqual(titles.theme_fields("西湖边放风筝", "一件事"), {"mainline": "一件事", "theme": "西湖边放风筝", "no_theme": False})
        self.assertTrue(titles.theme_fields("无", "一种氛围")["no_theme"])
        self.assertTrue(titles.theme_fields("城市里的平常一天", "说不出")["no_theme"])
        self.assertEqual(titles.theme_fields(None), {})
        self.assertEqual(self.check({"mainline": "一件事", "theme": "放风筝", **good_plan()}), [])

    def test_looking_again_rewrites_what_a_photo_does_not_show(self):
        # The hall behind a hand was no airport; the text copied the description.
        plan = {"title": "湖边一日", "subtitle": "一杯咖啡与机场的送别",
                "segments": [{"photos": ["p1"], "line": "两杯咖啡", "weight": 5}, {"photos": ["p2"], "line": "机场里举着相机", "weight": 5}]}
        seen = {"p1": '{"checks": [{"words": "两杯咖啡", "verdict": "看得到"}, {"words": "一杯咖啡", "verdict": "看得到"}]}',
                "p2": '{"checks": [{"words": "机场", "verdict": "不对"}, {"words": "相机", "verdict": "看得到"}, {"words": "火星", "verdict": "不对"}]}'}
        photos = [KeyPhoto("p1", "k1", None, None), KeyPhoto("p2", "k2", None, None)]
        checks = titles.look_again(plan, photos, lambda photo, prompt, schema: seen[photo.ref])
        self.assertNotIn("火星", [c["words"] for c in checks["p2"]])  # not in the text: dropped
        self.assertEqual(sorted(titles.doubtful(checks), key=str), [("机场", "不对", "p2"), ("机场", "不对", None)])
        prompt = titles.rewrite_prompt("卡片", plan, titles.doubtful(checks))
        self.assertIn("“机场”（p2）：不对", prompt)
        self.assertIn("“机场”（标题或副标题）：不对", prompt)

    def test_a_photo_whose_check_got_no_answer_is_named(self):
        photos = [KeyPhoto(f"p{i}", f"k{i}", datetime(2024, 5, 1, 10 + i), None, caption="湖边放风筝") for i in range(1, 6)]
        refs = [photo.ref for photo in photos]
        plan = json.dumps({"mainline": "一件事", "theme": "湖边放风筝", "title": "湖边放风筝", "subtitle": "风筝飞起来的下午",
                           "segments": [{"photos": refs, "line": "", "weight": 5}]}, ensure_ascii=False)
        story = facts(cities=[("白鹭", 9)], located=9)

        def look(photo, _prompt, _schema):
            if photo.ref == "p2":
                raise TimeoutError("timed out")
            return {"p3": "", "p4": "[]"}.get(photo.ref, '{"checks": []}')

        with mock.patch.object(titles, "validate", return_value=[]):
            written = titles.write_story(story, photos, lambda _prompt, _schema: plan, look=look)
            whole = titles.write_story(story, photos, lambda _prompt, _schema: plan, look=lambda *_args: '{"checks": []}')
        self.assertEqual((written["source"], written["look_failed"], sorted(written["checked"])),
                         ("model", ["p2", "p3", "p4"], ["p1", "p5"]))
        self.assertNotIn("look_failed", whole)  # nothing to check is an answer

    def test_a_title_claim_stands_when_any_photo_sees_it(self):
        checks = {"p1": [{"words": "火锅", "verdict": "看得到", "in": ["title"]}],
                  "p2": [{"words": "火锅", "verdict": "不对", "in": ["title"]}, {"words": "招牌", "verdict": "看不清", "in": ["subtitle"]}]}
        self.assertEqual(titles.doubtful(checks), [("招牌", "看不清", None)])

    def test_one_thread_not_a_list_of_photos(self):
        # Each photo's thing, one after another, under a main-thread prompt.
        self.assertEqual(titles.list_problems("白鹭春日小记", "风筝、长椅与喷泉旁的悠闲午后", {"白鹭"}),
                         ["副标题“风筝、长椅与喷泉旁的悠闲午后”把几张照片里的东西逐个列出来了；围绕主线写这组照片的整体"])
        self.assertEqual(len(titles.list_problems("青石展会日", "排队取票、展厅参观、合影留念", {"青石"})), 1)
        self.assertEqual(len(titles.list_problems("云溪湖畔时光", "从湖边散步到午餐再到划船", {"云溪"})), 1)
        self.assertEqual(len(titles.list_problems("云溪秋日", "从码头看船到街边散步，再到书店里坐坐", {"云溪"})), 1)
        # One clause a photo, joined by commas: a list without 、. Two clauses stay.
        self.assertEqual(len(titles.list_problems("云溪秋日", "海边落日，街角小店，桌上一碗面", {"云溪"})), 1)
        self.assertEqual(titles.list_problems("云溪秋日", "一年前的今天，在湖边放风筝", {"云溪"}), [])

    def test_a_subtitle_that_says_the_title_again_is_left_out(self):
        for title, subtitle in (("云溪湖畔落日", "云溪湖畔落日时光"), ("白鹭秋日漫步", "青石湾畔白鹭的秋日漫步"),
                                ("松岭两日的山路与湖景", "松岭的山路与湖景瞬间")):
            self.assertTrue(titles.same_as_title(title, subtitle), subtitle)
            fixed, notes = titles.fix_repeated_subtitle({"title": title, "subtitle": subtitle, "segments": []})
            self.assertEqual((fixed["subtitle"], notes), ("", [f"去掉重复标题的副标题：{subtitle}"]))
        for title, subtitle in (("云溪夜行记", "云溪夜晚的桥与灯火"), ("云溪雨夜", "小馆里的一锅热汤")):
            self.assertFalse(titles.same_as_title(title, subtitle), subtitle)
        # A theme that is the title in other words does not replace a listed subtitle either.
        plan = {"theme": "云溪的湖畔野餐", "title": "云溪湖畔野餐", "subtitle": "阳光下的湖边散步、野餐与划船", "segments": []}
        self.assertEqual(titles.fix_listed_subtitle(plan, {"云溪"})[0]["subtitle"], "")

    def test_no_made_up_before_and_after(self):
        self.assertEqual(titles.sequence_words("码头边的最后一顿，告别小城"), ["告别", "最后一顿"])
        self.assertEqual(titles.sequence_words("站台上的一顿午饭"), [])
        plan = good_plan()
        plan["subtitle"] = "临别前的野餐"
        self.assertIn("“临别”是编的：照片看不出先后和原因，只写看得见的人、动作和东西", self.check(plan))

    def test_food_not_the_spoon(self):
        # What was eaten is the point, not the spoon or the chopsticks.
        plan = {"title": "云溪小馆", "subtitle": "", "segments": [
            {"photos": ["p1"], "line": "桌上一碗馄饨配勺子", "weight": 3},
            {"photos": ["p2"], "line": "筷子和一锅热汤", "weight": 3},
            {"photos": ["p3"], "line": "桌上一盘饺子，配着一双筷子", "weight": 3},
            {"photos": ["p4"], "line": "有人用勺子舀起一碗粥", "weight": 3},
            {"photos": ["p5"], "line": "筷子夹着青菜", "weight": 3}]}
        fixed, notes = titles.fix_utensils(plan)
        self.assertEqual([s["line"] for s in fixed["segments"]], ["桌上一碗馄饨", "一锅热汤", "桌上一盘饺子", "有人舀起一碗粥", "青菜"])
        self.assertEqual(len(notes), 5)
        self.assertEqual(titles.utensil_problems("勺子里的汤"), ["“勺子”是餐具；写吃的是什么（面、火锅），不写勺子筷子这些餐具"])
        self.assertEqual(titles.utensil_problems("一碗面"), [])
        plan = good_plan()
        plan["title"] = "小明的筷子"
        self.assertIn("“筷子”是餐具；写吃的是什么（面、火锅），不写勺子筷子这些餐具", self.check(plan))

    def test_a_christmas_tree_in_november_is_a_tree(self):
        story = facts(start=datetime(2023, 11, 20, 19), end=datetime(2023, 11, 20, 21))
        photos = [KeyPhoto("p1", "k1", datetime(2023, 11, 20, 19), None, caption="11 月 20 日，云溪；广场中央立着一棵挂满铃铛的圣诞树")]
        plan = {"title": "云溪广场的圣诞", "subtitle": "圣诞氛围里的夜晚", "segments": [{"photos": ["p1"], "line": "圣诞节的广场", "weight": 5}]}
        fixed, notes = titles.fix_bare_christmas(plan, story, photos)
        self.assertEqual(fixed["title"], "云溪广场的圣诞树")
        self.assertEqual(fixed["subtitle"], "圣诞氛围里的夜晚")
        self.assertEqual(fixed["segments"][0]["line"], "圣诞节的广场")  # the day itself: left to validate
        self.assertEqual(len(notes), 1)
        # In the Christmas window, or with no tree in the descriptions, nothing changes.
        december = facts(start=datetime(2023, 12, 24, 19), end=datetime(2023, 12, 24, 21))
        self.assertEqual(titles.fix_bare_christmas(plan, december, photos), (plan, []))
        bare = [KeyPhoto("p1", "k1", datetime(2023, 11, 20, 19), None, caption="广场上人来人往")]
        self.assertEqual(titles.fix_bare_christmas(plan, story, bare), (plan, []))

    def test_a_line_that_says_the_line_before_again_is_left_empty(self):
        plan = {"title": "白鹭夜骑", "subtitle": "", "segments": [
            {"photos": ["p1"], "line": "骑着单车穿过湖边小路", "weight": 5},
            {"photos": ["p2"], "line": "骑着单车继续穿过湖边小路", "weight": 4},
            {"photos": ["p3"], "line": "湖边看日落", "weight": 4},
            {"photos": ["p4"], "line": "湖边看日出", "weight": 4}]}
        fixed, notes = titles.fix_repeated_lines(plan)
        self.assertEqual([s["line"] for s in fixed["segments"]], ["骑着单车穿过湖边小路", "", "湖边看日落", "湖边看日出"])
        self.assertEqual(notes, ["去掉和上一段重复的一句：骑着单车继续穿过湖边小路"])
        self.assertEqual([s["photos"] for s in fixed["segments"]], [["p1"], ["p2"], ["p3"], ["p4"]])  # every photo still plays

    def test_the_next_day_holds_what_its_photos_show(self):
        # The evening's ride put on the next day.
        photos = [KeyPhoto("p1", "k1", datetime(2023, 5, 3, 20), None, caption="5 月 3 日，白鹭；几个人围着一锅羊肉"),
                  KeyPhoto("p2", "k2", datetime(2023, 5, 3, 22), None, caption="5 月 3 日，白鹭；夜里有人骑着单车穿过小巷"),
                  KeyPhoto("p3", "k3", datetime(2023, 5, 4, 9), None, caption="5 月 4 日；路边停着一排单车")]
        start = datetime(2023, 5, 3, 20)
        self.assertEqual(titles.day_phrase_problems("羊肉锅与次日小巷骑行", photos, start),
                         ["“次日小巷骑行”对不上后一天照片的描述；那天的照片里是什么就写什么，不要把一天的事安到另一天"])
        self.assertEqual(titles.day_phrase_problems("羊肉锅与第二天的单车", photos, start), [])
        self.assertEqual(titles.day_phrase_problems("当晚骑着单车穿过小巷", photos, start), [])
        self.assertEqual(len(titles.day_phrase_problems("当晚围着羊肉锅", photos, start)), 1)

    def test_a_number_of_meals_is_counted_in_the_photos(self):
        # Three photos of one dinner are not three meals a day.
        def photo(ref, hour, caption):
            return KeyPhoto(ref, ref, datetime(2023, 5, 3, hour), None, caption=caption, utc_offset=480)
        dinner = [photo("p1", 19, "桌上一盘炒年糕"), photo("p2", 19, "一碗牛肉汤"), photo("p3", 20, "有人夹起一块烤鱼")]
        self.assertEqual(titles.meal_count_problems("松岭一日三餐", dinner),
                         ["“一日三餐”数不出来：照片里看不出是几顿饭，写吃了什么就行"])
        self.assertEqual(len(titles.meal_count_problems("两顿好饭", dinner)), 1)
        self.assertEqual(titles.meal_count_problems("松岭的晚饭", dinner), [])
        self.assertEqual(titles.meal_count_problems("三餐厅", dinner), [])  # a room, not meals
        day = [photo("p1", 8, "一碗豆浆和油条"), photo("p2", 12, "一碗牛肉面"), photo("p3", 19, "一锅鸡汤")]
        self.assertEqual(titles.meal_count_problems("松岭一日三餐", day), [])
        plan = {"title": "松岭一日三餐", "subtitle": "", "segments": [{"photos": ["p1"], "line": "晚上的三餐", "weight": 5}]}
        fixed, _ = titles.fix_meal_count(plan, dinner)
        self.assertEqual((fixed["title"], fixed["segments"][0]["line"]), ("松岭美食", "晚上的美食"))
        self.assertEqual(titles.fix_meal_count(plan, day), (plan, []))

    def test_the_photographer_does_not_fly_with_the_plane(self):
        # A plane in the sky is not the photographer's own flight.
        self.assertEqual(titles.own_travel_problems("云溪黄昏飞行", "", ["天上有一架客机拖着白色尾迹"]),
                         ["“飞行”是画面里的东西在动，不是拍照的人；写看到了什么（天上的飞机、江上的船）"])
        self.assertEqual(titles.own_travel_problems("云溪黄昏飞行", "", ["乘客从舷窗看云层"]), [])
        self.assertEqual(titles.own_travel_problems("晚霞里的飞机", "", ["天上有一架客机拖着白色尾迹"]), [])

    def test_an_event_is_not_a_trip_of_days(self):
        self.assertEqual(titles.event_trip_problems("标题", "白鹭两日行", "event"),
                         ["标题里的“两日行”像一段行程；这是一件事，不写几日行，写这件事本身"])
        self.assertEqual(titles.event_trip_problems("标题", "白鹭两日行", "trip"), [])
        self.assertEqual(titles.event_trip_problems("标题", "白鹭的一天", "event"), [])
        self.assertEqual(titles.event_trip_problems("标题", "白鹭一日游", "event"), [])  # one day: judged right
        plan = good_plan()
        plan["title"] = "小明的三天游"
        self.assertIn("标题里的“三天游”像一段行程；这是一件事，不写几日行，写这件事本身", self.check(plan))

    def test_a_theme_of_random_shots_is_no_theme(self):
        self.assertTrue(titles.theme_fields("青石一日随拍", "一段行程")["no_theme"])
        self.assertFalse(titles.theme_fields("青石湾畔的一顿晚饭", "一件事")["no_theme"])
        self.assertEqual(titles.list_problems("松岭傍晚漫步", "从热闹街市到安静书店的独处时光", {"松岭"}), [])
        for subtitle in ("汉堡、汉诺威与不来梅的旅行记忆",  # a trip's destinations
                         "咖啡、报纸相伴", "黑猫作伴，窗边的慢时光"):
            self.assertEqual(titles.list_problems("标题", subtitle, {"汉堡", "汉诺威", "不来梅"}), [], subtitle)

    def test_a_listed_subtitle_gives_way_to_the_main_thread(self):
        plan = {"theme": "云溪湖畔午后与野餐", "title": "云溪的周末", "subtitle": "阳光下的湖边散步、野餐与划船", "segments": []}
        fixed, notes = titles.fix_listed_subtitle(plan, {"云溪"})
        self.assertEqual(fixed["subtitle"], "云溪湖畔午后与野餐")
        self.assertEqual(notes, ["罗列的副标题换成主线：阳光下的湖边散步、野餐与划船"])
        # No usable theme (none, the title again, a list itself): the listed subtitle is left out.
        for theme in ("无", "云溪的周末", "湖边、野餐与小船"):
            fixed, notes = titles.fix_listed_subtitle({**plan, "theme": theme}, {"云溪"})
            self.assertEqual((fixed["subtitle"], notes), ("", ["去掉罗列的副标题：阳光下的湖边散步、野餐与划船"]), theme)
            # Not on the first try: asked again, the model often writes one that does not list.
            self.assertEqual(titles.fix_listed_subtitle({**plan, "theme": theme}, {"云溪"}, last=False)[1], [], theme)
        # A subtitle that does not list is kept as it is.
        self.assertEqual(titles.fix_listed_subtitle({**plan, "subtitle": "湖边的一个下午"}, {"云溪"})[1], [])

    def test_a_count_of_dishes_must_add_up(self):
        self.assertEqual(titles.dish_count_problems("三道菜与一壶茶", ["桌上摆着一笼笼点心", "几碟小菜", "一壶茶"]),
                         ["“三道”和照片描述对不上；照片张数不是菜数"])
        self.assertEqual(titles.dish_count_problems("两盘点心", ["一盘点心", "一盘水果"]), [])
        self.assertEqual(titles.dish_count_problems("一道风景", []), [])

    def test_one_photo_a_segment(self):
        plan = good_plan()
        plan["segments"] = [{"photos": ["p3", "p1"], "line": "一早出门放风筝", "weight": 6},
                            {"photos": ["p2"], "line": "草地上", "weight": 3}]
        self.assertIn("第 1 段放了 2 张照片；每段只放一张", self.check(plan))
        self.assertEqual(titles.plan_schema(["p1", "p2"])["properties"]["segments"]["items"]["properties"]["photos"]["maxItems"], 1)

    def test_no_guessed_thoughts_or_purposes(self):
        plan = good_plan()
        plan["segments"][2]["line"] = "两个人在书房里敲着键盘工作"
        self.assertIn("“工作”是看图猜的：照片看不出人在想什么、为了什么，只写看得见的人、动作和东西", self.check(plan))
        self.assertEqual(titles.guessed_words("傍晚桥上，有人扶着栏杆远眺"), ["远眺"])
        # What is plainly seen stays: staff in vests, a bench rest, a named hall or studio.
        for text in ("工作人员在停机坪旁作业", "坐在长椅上休息", "国际会议中心外", "陶艺工作室里", "工作日的午后",
                     "游客排队等待入场", "两人在书桌前用平板电脑"):
            self.assertEqual(titles.guessed_words(text), [], text)
        # A room's use guessed from people at computers.
        laptops = "几个人围坐会议桌，各自对着电脑，桌上摆着咖啡杯。"
        self.assertEqual(titles.masked_caption(laptops), "几个人围坐桌子，各自对着电脑，桌上摆着咖啡杯。")
        self.assertEqual(titles.room_use_problems("周五的会议时光", [laptops]),
                         ["照片描述里看不出是开会：房间是做什么用的不要猜，只写看得见的桌椅、电脑和人"])
        # An empty meeting room, or one facing an event screen, is usually right: kept.
        for caption in ("会议室里只有几把椅子和一块白板。", "会议室里，几个人对着投影屏幕听讲。"):
            self.assertEqual(titles.masked_caption(caption), caption)
            self.assertEqual(titles.room_use_problems("会议室里的白板", [caption]), [])
        self.assertEqual(titles.room_use_problems("国际会议中心外", ["一座大楼"]), [])
        self.assertEqual(titles.guessed_words("从安静走廊到埋头办公的屋里"), ["办公"])
        for text in ("办公室内，几名员工", "狗躺在办公桌下", "没有人的办公区", "周末空荡的办公楼"):
            self.assertEqual(titles.guessed_words(text), [], text)
        self.assertEqual(titles.visible_caption("许多干蘑菇堆放在一起，没有人物和动作。"), "许多干蘑菇堆放在一起。")
        self.assertEqual(titles.visible_caption("没有人的街道上停着一辆车"), "没有人的街道上停着一辆车")

    def test_a_card_place_and_an_institution_get_a_de(self):
        plan = {"title": "楚川一日", "subtitle": "漓城书店与漓城大学的秋天",
                "segments": [{"photos": ["p1"], "line": "楚川博物馆内，游客观看一艘古船模型", "weight": 5}]}
        fixed, notes = titles.separate_institutions(plan, {"楚川", "漓城"}, "地点：楚川")
        # A shop reads as "one there" and stays; before another 的, 一所 instead of 的.
        self.assertEqual((fixed["subtitle"], fixed["segments"][0]["line"]), ("漓城书店与漓城一所大学的秋天", "楚川的博物馆内，游客观看一艘古船模型"))
        self.assertEqual(len(notes), 2)
        same, notes = titles.separate_institutions(plan, {"楚川"}, "游客在楚川博物馆内观看")  # the card has the name
        self.assertEqual((same["segments"][0]["line"], notes), (plan["segments"][0]["line"], []))
        photo = KeyPhoto("p1", "k1", datetime(2025, 7, 2), None, [], "7 月 2 日，竹渡；两人划着竹筏")
        self.assertEqual(titles.card_places(facts(cities=[("漓城", 3)]), [photo]), {"漓城", "竹渡"})

    def test_a_holiday_only_on_its_dates(self):
        plan = good_plan()
        plan["title"] = "那年冬天的圣诞夜"  # the story is 2023-05-03
        self.assertIn("“圣诞夜”和日期对不上；节日名只在那天就是那个节日时才写，只是装饰就写看得见的装饰（圣诞树、花环）", self.check(plan))
        plan["title"] = "圣诞树下的五一"  # a Christmas tree is no Christmas; 5 月 3 日 is in 五一
        self.assertEqual(self.check(plan), [])
        christmas = facts(start=datetime(2022, 12, 24, 20), end=datetime(2022, 12, 25, 1))
        newyear = facts(start=datetime(2022, 12, 31, 22), end=datetime(2023, 1, 1, 1))
        self.assertEqual(titles.holiday_problems("平安夜的圣诞节", christmas.start, christmas.end), [])
        self.assertEqual(titles.holiday_problems("跨年夜与元旦", newyear.start, newyear.end), [])
        self.assertEqual(len(titles.holiday_problems("中秋赏月", datetime(2023, 6, 1), datetime(2023, 6, 1))), 1)
        # A bare 圣诞 names the day too (街角圣诞日 on 12-09); its decorations do not.
        december = (datetime(2025, 12, 6), datetime(2025, 12, 12))
        self.assertEqual(len(titles.holiday_problems("街角圣诞日", *december)), 1)
        self.assertEqual(len(titles.holiday_problems("海岛五日圣诞游", *december)), 1)
        self.assertEqual(len(titles.holiday_problems("彩灯旁过圣诞", *december)), 1)
        self.assertEqual(titles.holiday_problems("圣诞装饰的街头与圣诞老人", *december), [])
        # A lunar holiday's window covers every year it can fall on.
        self.assertEqual(titles.holiday_problems("春节回家", datetime(2024, 2, 10), datetime(2024, 2, 10)), [])

    def test_names_places_and_kinship_must_be_on_the_card(self):
        plan = good_plan()
        plan["segments"][1]["line"] = "和老张去青石见奶奶"
        problems = self.check(plan)
        self.assertTrue(any("老张" in p for p in problems))
        self.assertTrue(any("青石" in p for p in problems))
        self.assertTrue(any("奶奶" in p for p in problems))

    def test_numbers_must_come_from_the_card(self):
        plan = good_plan()
        plan["subtitle"] = "七个孩子 · 12 张"
        problems = self.check(plan)
        self.assertTrue(any("[7, 12]" in p for p in problems))
        plan["subtitle"] = "三年前 · 10 张"  # 3 years ago and 10 photos are on the card
        self.assertEqual(self.check(plan), [])
        plan["subtitle"] = "一起出游 · 2023 年"  # 一 is a word here; the year is on the card
        self.assertEqual(self.check(plan), [])
        # A key photo's own date is on the card too (a trip's middle day); lines may hold dates.
        plan["segments"][1]["line"] = "5 月 4 日的湖边"
        self.assertTrue(any("[4]" in p for p in self.check(plan)))
        later = [titles.KeyPhoto(ref=p.ref, key=p.key, taken_at=datetime(2023, 5, 4, 18), score=p.score) for p in KEYS]
        self.assertEqual(titles.validate(plan, self.story, later, self.library, self.places), [])

    def test_titles_hold_no_date_and_only_countries_on_the_card(self):
        plan = good_plan()
        plan["title"] = "8 月 21 日的湖边"
        self.assertTrue(any("日期" in p for p in self.check(plan)))
        plan["title"] = "三月十四日"
        self.assertTrue(any("日期" in p for p in self.check(plan)))
        # A day count is not a date (every trip was sent back for 七日游 at first).
        plan["title"] = "西雅图六日游"
        self.assertFalse(any("日期" in p for p in self.check(plan)))
        for title in ("西雅图 6 日游", "西雅图 6 日行", "西雅图 6 日之旅"):  # in figures, spaced as the style asks
            plan["title"] = title
            self.assertFalse(any("日期" in p for p in self.check(plan)), title)
        plan["title"] = "6 日的湖边"
        self.assertTrue(any("日期" in p for p in self.check(plan)))
        plan["title"], plan["subtitle"] = "湖边", "2013 年 2 月 5 日全家在市中心"
        self.assertTrue(any(p.startswith("副标题") and "日期" in p for p in self.check(plan)))
        plan["subtitle"] = "白鹭 · 10 张"
        plan["title"] = "南非海边"
        self.assertTrue(any("南非" in p for p in self.check(plan)))
        story = dataclasses.replace(self.story, countries=["南非"])
        self.assertEqual(titles.validate(plan, story, KEYS, self.library, self.places), [])

    def test_words_take_dates_out_and_cut_at_a_comma(self):
        plan = {"title": "2009 年 12 月 24 日波士顿圣诞夜", "subtitle": "2008 年 11 月 22 日至 23 日，雪景中的静夜",
                "segments": [{"photos": ["p1"], "line": "6 月 5 日晚在西雅图餐厅，烤鱼芦笋旁男子叉起食物笑着，戴眼镜的女子在旁边", "weight": 5}]}
        fixed, notes = titles.words(plan)
        self.assertEqual((fixed["title"], fixed["subtitle"]), ("波士顿圣诞夜", "雪景中的静夜"))
        self.assertEqual(fixed["segments"][0]["line"], "6 月 5 日晚在西雅图餐厅，烤鱼芦笋旁男子叉起食物笑着")
        self.assertEqual(len(notes), 3)
        # Too little left of the title: kept, and G4 sends it back for the date.
        kept, _ = titles.words({"title": "2013 年 8 月 21 日晨", "subtitle": "", "segments": []})
        self.assertEqual(kept["title"], "2013 年 8 月 21 日晨")
        # Over the limit with no comma: left whole for G4, not cut mid-word (it was "…天上的白").
        long = "傍晚我们沿着湖边慢慢散步看见远处水面上的帆船还有天上的白云"
        whole, notes = titles.words({"title": "湖边", "subtitle": long,
                                     "segments": [{"photos": ["p1"], "line": long + "和飞鸟", "weight": 5}]})
        self.assertEqual((whole["subtitle"], whole["segments"][0]["line"], notes), (long, long + "和飞鸟", []))
        # A day count, a year alone and a date mid-sentence stay.
        same, notes = titles.words({"title": "西雅图六日游", "subtitle": "2007 年夏末的美东", "segments": []})
        self.assertEqual((same["title"], same["subtitle"], notes), ("西雅图六日游", "2007 年夏末的美东", []))
        middle, _ = titles.words({"title": "湖边", "subtitle": "记录全家在 8 月 21 日的时光", "segments": []})
        self.assertEqual(middle["subtitle"], "记录全家在 8 月 21 日的时光")
        evening, _ = titles.words({"title": "湖边", "subtitle": "2011 年 6 月 5 日晚的烤鱼晚餐", "segments": []})
        self.assertEqual(evening["subtitle"], "烤鱼晚餐")
        # Stage 5 v4 left "初的客厅与户外欢聚时光": the part of the month goes too.
        early, _ = titles.words({"title": "湖边", "subtitle": "七月初的客厅与户外欢聚时光", "segments": []})
        self.assertEqual(early["subtitle"], "客厅与户外欢聚时光")
        # A day without 日, lunar or not, goes with its month ("九的老街小吃" before).
        lunar, _ = titles.words({"title": "湖边", "subtitle": "九月初九的老街小吃与灯火", "segments": []})
        self.assertEqual(lunar["subtitle"], "老街小吃与灯火")
        moon, _ = titles.words({"title": "湖边", "subtitle": "八月十五的月亮", "segments": []})
        self.assertEqual(moon["subtitle"], "月亮")
        family, _ = titles.words({"title": "湖边", "subtitle": "十二月一家人的海边", "segments": []})
        self.assertEqual(family["subtitle"], "一家人的海边")
        full, _ = titles.words({"title": "湖边", "subtitle": "十二月二十五日的圣诞晚餐", "segments": []})
        self.assertEqual(full["subtitle"], "圣诞晚餐")
        late, _ = titles.words({"title": "湖边", "subtitle": "2010 年 3 月下旬，雪后的不来梅", "segments": []})
        self.assertEqual(late["subtitle"], "雪后的不来梅")

    def test_lengths_count_latin_as_half_and_captions_hold_numbers(self):
        plan = good_plan()
        plan["title"] = "La Conception 攀岩记"  # 17 by count, 10.5 as shown
        self.assertEqual(self.check(plan), [])
        plan["title"] = "一二三四五六七八九十一二三四五六七"
        self.assertTrue(any("title" in p for p in self.check(plan)))
        plan = good_plan()
        plan["segments"][1]["line"] = "七个孩子在放风筝"
        self.assertTrue(any("[7]" in p for p in self.check(plan)))
        said = [dataclasses.replace(KEYS[0], caption="七个孩子在草地上放风筝"), *KEYS[1:]]
        self.assertEqual(titles.validate(plan, self.story, said, self.library, self.places), [])

    def test_counts_of_places_and_days_match_the_card(self):
        trip = facts("trip", key="trip:2010-03-01", start=datetime(2010, 3, 1), end=datetime(2010, 3, 7), days=7,
                     destinations=["汉诺威", "汉堡", "不来梅"], countries=["德国"])
        plan = good_plan()
        plan["subtitle"] = "汉诺威、汉堡、不来梅"
        check = lambda: titles.validate(plan, trip, KEYS, self.library, self.places)  # noqa: E731
        # 7 is on the card as the days, so the number check let 七城 through (stage 5 v2).
        plan["title"] = "德国七城七日行"
        self.assertEqual([p for p in check() if "七城" in p],
                         ["“七城”和卡片对不上：卡片上目的地是 3 个；这趟共 7 天，写天数用“天”或“日”"])
        plan["title"] = "德国三城七日行"
        self.assertEqual(check(), [])
        plan["title"] = "德国四城三天游"
        self.assertEqual(len([p for p in check() if "对不上" in p]), 2)
        plan["title"] = "德国两国七天"
        self.assertTrue(any("国家" in p for p in check()))
        # An ordinal or "days ago" is not the trip's length; lines are not checked.
        plan["title"], plan["subtitle"] = "德国三城七日行", "第三天到不来梅"
        self.assertEqual(check(), [])
        plan["segments"][1]["line"] = "在汉堡的两天"
        self.assertEqual(check(), [])
        # A story with one place line: a count of places is not on the card.
        plan = good_plan()
        plan["subtitle"] = "白鹭两地"
        self.assertTrue(any("只写了一个地点" in p for p in self.check(plan)))

    def test_years_ago_match_the_card(self):
        ago = TODAY.year - 2023
        plan = good_plan()
        plan["segments"][1]["line"] = f"{ago} 年前的草地"
        self.assertEqual(self.check(plan), [])
        # 十年前 on a story from three years ago (stage 5 v2): 10 was on the card as the month.
        story = dataclasses.replace(self.story, start=datetime(2023, 10, 16, 9), end=datetime(2023, 10, 16, 18))
        plan["segments"][1]["line"] = "十年前的草地"
        problems = titles.validate(plan, story, KEYS, self.library, self.places)
        self.assertEqual([p for p in problems if "年前" in p], [f"“十年前”和卡片对不上：距今 {ago} 年"])

    def test_the_card_gives_no_time_of_day(self):
        for hour in (0, 9, 15, 20):
            self.assertEqual(titles.structured_description(datetime(2012, 11, 18, hour, 49), "旧金山", [], []),
                             "11 月 18 日，旧金山")

    def test_a_phone_clock_allows_a_time_of_day_by_the_sun(self):
        self.assertGreater(titles.sun_elevation(datetime(2026, 7, 16, 12), 480, 39.9, 116.4), 60)
        self.assertGreater(titles.sun_elevation(datetime(2012, 7, 1, 20, 13), 120, 55.7, 12.6), 0)  # still light
        self.assertLess(titles.sun_elevation(datetime(2026, 10, 31, 20, 30), 480, 22.5, 114.1), -6)

        def photo(when, offset=480, lat=22.5, lon=114.1):
            return KeyPhoto("p1", "k", when, None, [], "广场上有人放烟花", lat, lon, offset)
        night = photo(datetime(2026, 10, 31, 20, 30))
        self.assertEqual(titles.clock_times([night]), {2})
        self.assertEqual(titles.time_problems("青石跨年之夜", ["广场上有人放烟花"], titles.clock_times([night])), [])
        self.assertEqual(titles.clock_times([photo(datetime(2026, 10, 31, 20, 30), offset=None)]), set())  # a camera's clock
        self.assertEqual(titles.clock_times([photo(datetime(2012, 7, 1, 20, 13), 120, 55.7, 12.6)]), {1})  # dusk, no 夜
        # Without GPS: another key photo's place, or only 21:00-4:00 as night.
        no_gps = photo(datetime(2026, 10, 31, 20, 30), lat=None, lon=None)
        self.assertEqual(titles.clock_times([no_gps]), set())
        self.assertEqual(titles.clock_times([no_gps, photo(datetime(2026, 10, 31, 13))]), {2, 3})
        self.assertEqual(titles.clock_times([photo(datetime(2026, 10, 31, 21, 30), lat=None, lon=None)]), {2})
        self.assertEqual(titles.clock_times([photo(datetime(2026, 10, 31, 0, 49))]), {2, 4})  # late night, not 清晨
        self.assertEqual(titles.clock_times([photo(datetime(2026, 10, 31, 6, 40))]), {0})

    def test_dark_is_not_late(self):
        # "青石深夜烧烤" on photos taken around eight in the evening.
        def photo(hour, minute=0):
            return KeyPhoto("p1", "k", datetime(2026, 11, 25, hour, minute), None, [], "烤架上的肉串", 22.5, 114.1, 480)
        evening = titles.clock_times([photo(20, 15)])
        self.assertEqual(evening, {2})
        self.assertEqual(titles.time_problems("青石深夜烧烤", ["烤架上的肉串"], evening),
                         ["照片描述里看不出是“深夜”，不要写时段"])
        self.assertEqual(titles.time_problems("青石烧烤之夜", ["烤架上的肉串"], evening), [])
        self.assertEqual(titles.time_problems("青石深夜烧烤", ["烤架上的肉串"], titles.clock_times([photo(23, 10)])), [])

    def test_a_meal_the_phone_clock_rules_out_goes_back(self):
        # "青石秋日早餐时光" on photos taken in the evening.
        def photo(hour, minute=0, offset=480, caption="有人用勺子舀起一碗粥"):
            return KeyPhoto("p1", "k", datetime(2026, 11, 19, hour, minute), None, [], caption, 22.5, 114.1, offset)
        evening = [photo(19, 10), photo(20)]
        self.assertEqual(titles.meal_problems("青石秋日早餐时光", evening), ["“早餐”和照片的拍摄时间对不上，不要写"])
        self.assertEqual(titles.meal_problems("青石秋日晚餐时光", evening), [])
        self.assertEqual(titles.meal_problems("早餐时光", [photo(19, offset=None)]), [])  # a camera's clock: not checked
        self.assertEqual(titles.meal_problems("早餐时光", [photo(19, caption="桌上摆着早餐")]), [])
        self.assertEqual(titles.meal_problems("榕港早茶", [photo(14)]), [])  # 早茶 runs into the afternoon
        self.assertEqual(titles.meal_problems("湾仔夜宵", [photo(1, 30)]), [])
        self.assertEqual(titles.meal_problems("湾仔夜宵", [photo(13)]), ["“夜宵”和照片的拍摄时间对不上，不要写"])

    def test_a_wrong_count_of_years_is_put_right(self):
        # "十年前的今天" on October stories from one year ago, in both answers.
        plan = {"title": "十年前的今天", "subtitle": "10 年前的秋日",
                "segments": [{"photos": ["p1"], "line": "百年前的老建筑前", "weight": 5}]}
        fixed, notes = titles.fix_years_ago(plan, 1)
        self.assertEqual((fixed["title"], fixed["subtitle"], fixed["segments"][0]["line"]),
                         ("一年前的今天", "1 年前的秋日", "百年前的老建筑前"))  # a century is no count since the photos
        self.assertEqual(len(notes), 2)
        self.assertEqual(titles.fix_years_ago({"title": "十年前的今天"}, 2)[0]["title"], "两年前的今天")
        self.assertEqual(titles.fix_years_ago({"title": "十二年前"}, 12), ({"title": "十二年前"}, []))
        self.assertEqual(titles.fix_years_ago({"title": "十年前的今天"}, 0), ({"title": "十年前的今天"}, []))

    def test_a_title_may_name_the_month_but_not_the_day(self):
        aug = (datetime(2026, 8, 18), datetime(2026, 8, 18))
        for text in ("那年八月去看海", "八月初的海边", "七日游"):
            self.assertEqual(titles.title_date_problems("标题", text, *aug), [], text)
        for text in ("海澄的十二月三日", "八月十九的晚上", "2026 年 8 月 18 日", "19 日的海"):
            self.assertEqual(titles.title_date_problems("标题", text, *aug), ["标题不要写几月几日，日期会单独显示"], text)
        self.assertEqual(titles.title_date_problems("标题", "三月的雪", *aug), ["“三月”和日期对不上"])
        self.assertEqual(titles.title_date_problems("标题", "十月一家人", *aug), ["“十月”和日期对不上"])

    def test_times_of_day_need_a_photo_description_that_shows_them(self):
        plan = good_plan()
        plan["subtitle"] = "夜幕下的草地"
        self.assertEqual([p for p in self.check(plan) if "时段" in p], ["照片描述里看不出是“夜幕”，不要写时段"])
        plan["subtitle"] = "上午的草地"  # 上午 / 下午 never went wrong: not checked
        self.assertEqual([p for p in self.check(plan) if "时段" in p], [])
        self.assertEqual(titles.time_problems("夜晚的街道", ["夜晚的街道，路灯照亮了空旷的道路"]), [])
        self.assertEqual(titles.time_problems("夕阳下的沙滩", ["一名女子在黄昏的沙滩上"]), [])  # same group
        self.assertEqual(titles.time_problems("晨光里的圣母院", ["游客在巴黎圣母院前的广场上散步"]),
                         ["照片描述里看不出是“晨光”，不要写时段"])
        # A holiday's name and a trip's length are not a time of day.
        self.assertEqual(titles.time_problems("圣诞夜聚会，两日两夜的旅程，三天两夜", ["客厅里的圣诞树"]), [])
        self.assertEqual(titles.time_problems("圣诞夜的街头夜景", ["客厅里的圣诞树"]), ["照片描述里看不出是“夜”，不要写时段"])
        # 午后 / 正午 since v4; a description saying 下午 allows 午后.
        self.assertEqual(titles.time_problems("墨尔本午后时光", ["餐桌上有人用餐"]), ["照片描述里看不出是“午后”，不要写时段"])
        self.assertEqual(titles.time_problems("湖边的午后", ["下午的湖边，两人在散步"]), [])

    def test_rendered_foreign_names_not_on_the_card_go_back(self):
        # v4: Mount Pleasant became "山姆"; v4 also translated Buxton itself.
        self.assertEqual(titles.rendered_names("七年前银杏铺满山姆", "Mount Pleasant 一个人站在银杏叶上"), ["山姆"])
        self.assertEqual(titles.rendered_names("布克斯顿夏日夜游", "Buxton 夜晚的街道"), ["布克斯顿"])
        # A card word next to a story word, a name the card has, an ordinary word: not caught.
        self.assertEqual(titles.rendered_names("格洛斯特沙滩上的孩子", "格洛斯特；三个孩子在沙滩上"), [])
        self.assertEqual(titles.rendered_names("乘船穿行喀斯特山峰间", "Cát Bà；游船在海湾里"), [])
        self.assertEqual(titles.rendered_names("温馨的吉他聚会", "客厅里弹吉他"), [])
        plan = good_plan()
        plan["subtitle"] = "山姆的草地"
        self.assertEqual([p for p in self.check(plan) if "译写" in p], ["“山姆”像是译写的外文地名，卡片上没有；地名照卡片原样写"])

    def test_seasons_follow_the_date_and_the_hemisphere(self):
        def photos(when, latitude):
            return [KeyPhoto("p1", "k1", when, None, latitude=latitude)]
        melbourne, bremen = -37.8, 53.1
        # v4: 墨尔本 4 月 "春日" (autumn there), 12 月 "冬日" (summer there).
        self.assertEqual(titles.season_problems("墨尔本春日午后", photos(datetime(2012, 4, 25), melbourne)),
                         ["“春”和照片的日期、所在半球对不上"])
        self.assertEqual(titles.season_problems("墨尔本冬日欢笑", photos(datetime(2010, 12, 6), melbourne)),
                         ["“冬”和照片的日期、所在半球对不上"])
        self.assertEqual(titles.season_problems("墨尔本秋日", photos(datetime(2012, 4, 25), melbourne)), [])
        # The northern edges pass: 8 月下旬 秋 (立秋), early March 冬 (before the equinox).
        self.assertEqual(titles.season_problems("基辅秋日林间", photos(datetime(2008, 8, 23), 50.5)), [])
        self.assertEqual(titles.season_problems("雪后不来梅的冬日", photos(datetime(2010, 3, 6), bremen)), [])
        self.assertEqual(titles.season_problems("不来梅盛夏", photos(datetime(2010, 3, 6), bremen)),
                         ["“夏”和照片的日期、所在半球对不上"])
        # Words that hold a season's character but are no season; no latitude, or the tropics: not checked.
        self.assertEqual(titles.season_problems("春节花会与公园秋千，夏威夷", photos(datetime(2011, 7, 4), 1.3 + 40)), [])
        self.assertEqual(titles.season_problems("冬日", photos(datetime(2011, 7, 4), None)), [])
        self.assertEqual(titles.season_problems("赤道小城冬日", photos(datetime(2011, 7, 4), 1.3)), [])

    def test_relations_need_a_photo_description_that_gives_them(self):
        plan = good_plan()
        plan["subtitle"] = "一家人在草地上"
        self.assertEqual([p for p in self.check(plan) if "关系" in p], ["照片描述里没有“一家人”这层关系，不要写"])
        plan["subtitle"] = "夫妻二人与我们"
        self.assertEqual(len([p for p in self.check(plan) if "关系" in p]), 2)
        plan["subtitle"] = "一家餐厅门口"  # 一家 as "one": not a relation
        self.assertEqual([p for p in self.check(plan) if "关系" in p], [])
        # The description already says it: the story may repeat it.
        self.assertEqual(titles.relation_problems("一家人的午后", ["一家三口在海边"]), [])
        self.assertEqual(titles.relation_problems("母子在湖上", ["一位母亲和孩子在湖上"]), [])
        self.assertEqual(titles.relation_problems("全家在湖上", ["一位母亲和孩子在湖上"]),
                         ["照片描述里没有“全家”这层关系，不要写"])
        self.assertEqual(titles.relation_problems("与亲友小聚的午后", ["几个人在面馆里吃面"]),
                         ["照片描述里没有“亲友”这层关系，不要写"])
        # The prompt's word for the photos is no thing in them, unless a description has it.
        self.assertEqual(titles.input_word_problems("四张卡片串起一次野餐", ["草地上铺着野餐布"]),
                         ["“卡片”是输入里的说法，照片里没有；写照片里看得见的东西"])
        self.assertEqual(titles.input_word_problems("贺卡与气球", ["桌上放着一张贺卡和几个气球"]), [])

    def test_a_clock_puts_a_wrong_time_or_meal_right(self):
        # Put right what can be put right instead of the template.
        def photo(ref, hour, minute=0, caption="烤架上的肉串"):
            return KeyPhoto(ref, "k" + ref, datetime(2026, 11, 25, hour, minute), None, [], caption, 22.5, 114.1, 480)
        evening = [photo("p1", 20, 5), photo("p2", 19, 30), photo("p3", 19, 30)]
        plan = {"title": "青石深夜烧烤夜", "subtitle": "湖边的早餐与散步",
                "segments": [{"photos": ["p1"], "line": "清晨的街头", "weight": 5}]}
        fixed, notes = titles.fix_clock_words(plan, evening)
        # 深夜 before 夜; 清晨 to the evening's word; 早餐 to 晚餐.
        self.assertEqual((fixed["title"], fixed["subtitle"], fixed["segments"][0]["line"]),
                         ("青石夜晚烧烤夜", "湖边的晚餐与散步", "夜晚的街头"))
        self.assertEqual(len(notes), 3)
        dusk = [photo("p1", 18, 41), photo("p2", 18, 48)]  # sun 4-5 degrees, a June evening
        dusk = [KeyPhoto(p.ref, p.key, datetime(2025, 6, 22, p.taken_at.hour, p.taken_at.minute), None, [], "", 22.5, 114.1, 480)
                for p in dusk]
        self.assertEqual(titles.fix_clock_words({"title": "白鹭深夜的湖边"}, dusk)[0]["title"], "白鹭傍晚的湖边")
        # What the clock allows stays; a lone 夜, or no phone clock, is left for the check to send back.
        self.assertEqual(titles.fix_clock_words({"title": "烧烤夜宴"}, evening), ({"title": "烧烤夜宴"}, []))
        camera = [KeyPhoto("p1", "k", datetime(2026, 11, 25, 20), None, [], "", 22.5, 114.1, None)]
        self.assertEqual(titles.fix_clock_words({"title": "清晨的早餐"}, camera), ({"title": "清晨的早餐"}, []))
        # Photos whose clocks disagree are no answer: one at 18:22 among photos at 15:31.
        mixed = [photo("p1", 15, 31), photo("p2", 15, 49), photo("p3", 18, 22)]
        self.assertEqual(titles.fix_clock_words({"title": "晨光里的早餐"}, mixed), ({"title": "晨光里的早餐"}, []))
        self.assertIsNone(titles.only_one([1, 2]))
        self.assertEqual(titles.only_one([2, 2]), 2)
        self.assertEqual([titles.swapped_meal(w, m) for w, m in (("早饭", "晚"), ("夜宵", "午"), ("晚餐", "宵"), ("晚宴", "早"))],
                         ["晚饭", "午餐", "夜宵", "早餐"])

    def test_card_words_and_areas_are_put_right(self):
        photos = [KeyPhoto("p1", "k1", datetime(2026, 11, 3, 15), None, [], "11 月 3 日，红磡；街边的小店")]
        fixed, notes = titles.fix_input_words({"subtitle": "四张卡片串起一次野餐"}, photos)
        self.assertEqual((fixed["subtitle"], len(notes)), ("四张照片串起一次野餐", 1))
        story = facts(cities=[("港城", 7)], located=7)
        self.assertEqual(titles.fix_areas({"title": "港岛晚风与散步"}, story, photos)[0]["title"], "港城晚风与散步")
        # Every card place is in the text already: left for the check to send back.
        self.assertEqual(titles.fix_areas({"title": "港岛与港城"}, story, photos)[0]["title"], "港岛与港城")

    def test_a_count_of_people_needs_a_description_that_gives_it(self):
        # "四人围坐" on one diner; 4 was on the card only as 共 4 张.
        self.assertEqual(titles.people_count_problems("四人围坐吃烤鱼", ["一人在小馆里吃饭"]),
                         ["“四人”和照片描述里的人数对不上；照片张数不是人数"])
        for text, captions in (("三人在喷泉前", ["三人站在喷泉前合影"]), ("四人同游", ["4 名游客在山上"]),
                               ("三位成年人", ["三位成年人站在海边"]), ("两人与一人", ["一人"]), ("人民广场", []),
                               # 几人 / 一群人: the photo may hold them (stage 5, judged true).
                               ("五人围坐弹吉他", ["室内，几人围坐，有人弹吉他", "三人玩电子鼓"]),
                               ("四人围坐欢笑", ["一群人在餐厅里围坐餐桌"])):
            self.assertEqual(titles.people_count_problems(text, captions), [], text)

    def test_a_count_of_animals_must_add_up_over_the_descriptions(self):
        # "两只" animals over one in the descriptions, after a direct fix rescued the story.
        self.assertEqual(titles.animal_count_problems("两只狗与一人，守在窗前",
                                                      ["一只黑狗趴在窗边", "一人坐在沙发上看书"]),
                         ["“两只狗”和照片描述里的只数对不上；照着描述写"])
        for text, captions in (("咖啡与两只小狗的陪伴", ["女子抱着一只小狗", "女子喂一只站立的浅色狗"]),
                               ("三只狗狗在草地上", ["一只黑狗在草地上", "两只黑狗，一只趴着，一只坐着"]),
                               ("三只小猪在木屑窝里安睡", ["一群小猪挤在一起睡觉", "几只小猪在睡觉"]),
                               ("两只大闸蟹", ["盘子里放着两只大闸蟹"]),
                               ("一杯奶茶与书", ["桌上放着两杯奶茶"]),  # 1 is not judged
                               ("两只手捧着咖啡", ["双手捧着咖啡"])):  # a body part, not a count
            self.assertEqual(titles.animal_count_problems(text, captions), [], text)

    def test_a_part_of_a_city_must_hold_a_card_place(self):
        # A title naming 港岛 on photos taken in Kowloon.
        self.assertEqual(titles.area_problems("港岛晚风与散步", {"港城", "红磡"}),
                         ["“港岛”和卡片上的地点对不上；地名照卡片原样写"])
        self.assertEqual(titles.area_problems("港岛夜色", {"港城", "湾仔"}), [])
        self.assertEqual(titles.area_problems("九龙街头", {"红磡"}), [])
        self.assertEqual(titles.area_problems("九龙街头", {"金钟"}), ["“九龙”和卡片上的地点对不上；地名照卡片原样写"])
        self.assertEqual(titles.area_problems("古城九龙壁前", {"古城"}), [])  # not Kowloon

    def test_shape_refs_weights_and_repeats(self):
        plan = good_plan()
        plan["segments"].append({"photos": ["p9", "p1"], "line": "x", "weight": 11})
        plan["extra"] = 1
        problems = self.check(plan)
        self.assertTrue(any("字段" in p for p in problems))
        self.assertTrue(any("p9" in p for p in problems))
        self.assertTrue(any("weight" in p for p in problems))
        self.assertTrue(any("不止一次" in p for p in problems))
        self.assertEqual(self.check(None), ["输出不是 JSON 对象"])

    def test_numbers_emoji_and_english(self):
        plan = good_plan()
        plan["segments"][1]["line"] = "4111 1111 1111 1111"
        self.assertTrue(any("银行卡" in p for p in self.check(plan)))
        self.assertEqual(titles.sensitive_numbers("号码 11010519491231002X 和 13812345678"), ["11010519491231002X", "13812345678"])
        plan["segments"][1]["line"] = "开心😀"
        self.assertTrue(any("表情" in p for p in self.check(plan)))
        plan["segments"][1]["line"] = "a lovely sunny day"
        self.assertTrue(any("英文" in p for p in self.check(plan)))

    def test_swear_words_from_a_photo_go_back_without_being_repeated(self):
        # Stage 6: the photo description quoted a magazine cover and the story copied it.
        plan = good_plan()
        plan["segments"][1]["line"] = "打开的纸箱里放着两本封面写着 bitch 的杂志"
        problems = [p for p in self.check(plan) if "不宜" in p]
        self.assertEqual(problems, ["有不宜放进回忆的词（脏话、侮辱或色情字眼），不要复述照片里的文字"])
        self.assertNotIn("bitch", problems[0])
        self.assertEqual(titles.offensive_words("Bullshit! 傻逼和他妈的 SHITTY"), ["Bullshit", "SHITTY", "他妈的", "傻逼"])
        # Ordinary words that hold the letters or characters: not caught.
        for text in ("妈妈的生日", "印度支那半岛", "Scunthorpe 的 shiitake", "Essex 的 Dick 和 cocktail",
                     "体操比赛", "一只母狗和小狗", "尼玛在拉萨", "Hauptbahnhof"):
            self.assertEqual(titles.offensive_words(text), [], text)

    def test_tidy_drops_the_ending_a_cut_title_leaves(self):
        plan = titles.tidy({"title": " 2013 年 8 月 21 日：", "subtitle": "阿姆斯特丹、", "segments": []})
        self.assertEqual((plan["title"], plan["subtitle"]), ("2013 年 8 月 21 日", "阿姆斯特丹"))
        self.assertEqual(titles.tidy({"title": "2013 年 8 月 21 日（"})["title"], "2013 年 8 月 21 日")

    def test_idioms_are_not_numbers(self):
        self.assertEqual(titles.numbers_in("火花四溅，一路向前"), [])
        self.assertEqual(titles.numbers_in("三只猫和第二天"), [3, 2])

    def test_chinese_numbers(self):
        self.assertEqual([titles.chinese_number(t) for t in ("三", "十二", "二十", "一百零五", "两")], [3, 12, 20, 105, 2])
        self.assertIsNone(titles.chinese_number("三天"))


class WriteStoryTest(unittest.TestCase):
    def setUp(self):
        self.story = facts(people=[("小明", 8)], cities=[("白鹭", 9)], located=9)

    def test_one_retry_then_the_model_title(self):
        answers = iter([json.dumps({"title": "x", "subtitle": "青石", "segments": [{"photos": ["p1"], "line": "", "weight": 5}]}),
                        json.dumps(good_plan(), ensure_ascii=False)])
        prompts = []

        def ask(prompt, schema):
            prompts.append(prompt)
            self.assertEqual(schema["properties"]["segments"]["items"]["properties"]["photos"]["items"]["enum"],
                             ["p1", "p2", "p3"])
            return next(answers)

        result = titles.write_story(self.story, KEYS, ask, {"小明"}, {"白鹭", "青石"})
        self.assertEqual((result["source"], result["title"]), ("model", "小明放风筝"))
        self.assertEqual(len(result["rejected"]), 1)
        self.assertIn("青石", prompts[1])

    def test_repair_drops_repeats_and_adds_unused_photos(self):
        plan = {"title": "t", "subtitle": "", "segments": [
            {"photos": ["p1", "p2"], "line": "一", "weight": 8},
            {"photos": ["p2"], "line": "二", "weight": 6},
            {"photos": ["p1", "p9"], "line": "三", "weight": 4}]}
        fixed, notes = titles.repair(plan, ["p1", "p2", "p3"])
        self.assertEqual([s["photos"] for s in fixed["segments"]], [["p1", "p2"], ["p3"]])
        self.assertEqual(fixed["segments"][1]["line"], "")
        self.assertEqual(len(notes), 5)  # two emptied segments, their drops, and p3 added
        self.assertEqual(titles.repair(None, ["p1"]), (None, []))

    def test_two_failures_or_no_model_fall_back_to_the_template(self):
        result = titles.write_story(self.story, KEYS, lambda _p, _s: "不是 JSON", set(), set())
        self.assertEqual(result["source"], "template")
        self.assertEqual(len(result["rejected"]), 2)
        self.assertEqual(result["title"], titles.template_title(self.story)[0])

        def down(_prompt, _schema):
            raise OSError("connection refused")

        self.assertEqual(titles.write_story(self.story, KEYS, down)["source"], "template")


class BlindTest(unittest.TestCase):
    def test_sheet_hides_the_order_and_score_reads_it_back(self):
        directory = tempfile.mkdtemp()
        results = [{"key": f"s{i}", "title": f"模型{i}", "subtitle": "", "source": "model",
                    "template_title": f"模板{i}", "template_subtitle": ""} for i in range(6)]
        sheet = os.path.join(directory, "sheet.csv")
        titles.blind_sheet(results, sheet)
        import csv
        with open(sheet, encoding="utf-8", newline="") as file:
            rows = list(csv.DictReader(file))
        judged = os.path.join(directory, "judged.csv")
        with open(judged, "w", encoding="utf-8", newline="") as file:
            file.write("story,prefer\n")
            for row in rows:  # always pick the model's title
                file.write(f"{row['story']},{'A' if row['A'].startswith('模型') else 'B'}\n")
        score = titles.blind_score(sheet, judged)
        self.assertEqual((score["version"], score["judged"], score["wins"]), ("model", 6, 6))
        # The judges' file shows no order; the key file beside it does.
        with open(sheet, encoding="utf-8", newline="") as file:
            self.assertEqual(next(csv.reader(file)), ["story", "A", "B"])
        with open(titles.key_path(sheet), encoding="utf-8", newline="") as file:
            orders = {row["story"]: row["order"] for row in csv.DictReader(file)}
        self.assertEqual(set(orders), {f"s{i}" for i in range(6)})
        self.assertLessEqual(set(orders.values()), {"model-first", "template-first"})
        # A sheet written before the order moved out still scores from its own column.
        old = os.path.join(directory, "old.csv")
        with open(old, "w", encoding="utf-8", newline="") as file:
            file.write("story,A,B,order\n" + "".join(f"{s},x,y,{o}\n" for s, o in orders.items()))
        self.assertEqual(titles.blind_score(old, judged)["wins"], 6)
        # An order it does not know is refused, not counted as a win for B.
        with open(old, "a", encoding="utf-8", newline="") as file:
            file.write("s9,x,y,other-first\n")
        with self.assertRaisesRegex(ValueError, "cannot tell which version is A"):
            titles.blind_score(old, judged)


class LlamaClientTest(unittest.TestCase):
    def test_only_a_server_on_this_machine_is_sent_photos(self):
        for url in ("http://127.0.0.1:8090", "http://localhost:8090/", "http://[::1]:8090"):
            titles.LlamaClient(url)
        # The names below only look local: a LAN address, a prefix of the loopback one, user info.
        for url in ("http://192.168.1.20:8090", "http://127.0.0.1.example.com", "http://localhost@example.com", "example.com:8090", ""):
            with self.assertRaisesRegex(ValueError, "not this machine"):
                titles.LlamaClient(url)
        self.assertTrue(titles.LlamaClient("http://192.168.1.20:8090", allow_remote=True).url.startswith("http://192.168.1.20:8090/"))


if __name__ == "__main__":
    unittest.main()
