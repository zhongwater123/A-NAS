"""Stage 5's judging page: blind order, the photos it shows and the scores read back."""

import json
import re
import tempfile
import unittest
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_judge as judge

CAPTIONS = {"camroll:u/1": {"caption": "孩子放风筝"}, "camroll:u/2": {"caption": "草地野餐"},
            "camroll:other/9": {"caption": "草地野餐"}}  # another library's photo with the same words
KEYS = ["camroll:u/1", "camroll:u/2"]


def row(key="k", source="model", photos=("5 月 3 日上午；孩子放风筝", "5 月 3 日上午；草地野餐"), title="加描述", failed=(), **extra):
    lines = [f"- p{i}；{line}" for i, line in enumerate(photos, start=1)]
    card = "\n".join(["类型：event", "日期：2025 年 5 月 3 日", *lines, "参考标题（至少要比它好）：模板"])
    return {"key": key, "user": "u", "kind": "event", "template_title": "模板", "template_subtitle": "", **extra,
            "captioned": {"title": title, "subtitle": "", "segments": [], "source": source, "card": card,
                          "caption_failed": list(failed)}}


class PageTest(unittest.TestCase):
    def test_the_versions_come_in_a_fixed_order_that_differs_between_stories(self):
        orders = [judge.order(f"u|{i}") for i in range(20)]
        self.assertEqual(orders, [judge.order(f"u|{i}") for i in range(20)])
        self.assertEqual({tuple(o) for o in orders}, {judge.VERSIONS, judge.VERSIONS[::-1]})

    def test_the_card_names_what_a_title_may_rest_on_besides_the_photos(self):
        self.assertEqual(judge.card_facts(row()), ["类型：event", "日期：2025 年 5 月 3 日"])

    def test_the_key_photos_are_those_whose_captions_are_on_the_card(self):
        masked = {"camroll:u/1": {"caption": "一人坐在会议室的电脑前"}, "camroll:u/2": {"caption": "草地野餐"}}
        on_card = ("5 月 3 日上午；一人坐在房间的电脑前", "5 月 3 日上午；草地野餐")
        # p2's caption failed in this story's run; another story's run described the photo since.
        failed = {"photos": ("5 月 3 日上午；孩子放风筝", "5 月 3 日上午"), "failed": ["p2"], "key_photos": KEYS}
        for name, story, captions, right in (
                ("not stored: found by their captions", row(), CAPTIONS, True),
                ("stored in another order", row(key_photos=KEYS[::-1]), CAPTIONS, False),
                ("a caption in no cache", row(), {"camroll:u/1": CAPTIONS["camroll:u/1"]}, False),
                ("a cached caption reads masked on the card", row(photos=on_card), masked, True),
                ("a stored one too", row(photos=on_card, key_photos=KEYS), masked, True),
                ("a photo whose caption failed is not held to a later one", row(**failed), CAPTIONS, True),
                ("the others of that story still are", row(**failed), {**CAPTIONS, "camroll:u/1": {"caption": "湖边散步"}},
                 False)):
            with self.subTest(name):
                if right:
                    self.assertEqual(judge.recover_key_photos(story, captions), KEYS)
                else:
                    self.assertRaises(ValueError, judge.recover_key_photos, story, captions)

    def test_a_page_of_some_stories_shows_exactly_what_the_blocked_check_sees(self):
        lost = row("lost", photos=("5 月 3 日上午；没有缓存的描述",))  # from before key_photos was stored
        results, picks, shown = [row(), lost], {"u|k": ["camroll:u/3"], "u|lost": ["camroll:u/4"]}, set()

        def thumbnails(keys, _edge):
            shown.update(keys)
            return {}

        with tempfile.TemporaryDirectory() as out, mock.patch.object(judge.memories_data, "thumbnails", thumbnails):
            self.assertEqual(judge.write_page(results, CAPTIONS, out, only={"u|k"}, picks=picks)[1], 1)
            self.assertRaises(ValueError, judge.write_page, results, CAPTIONS, out, picks=picks)
        self.assertEqual(shown, {*KEYS, "camroll:u/3"})
        self.assertEqual(judge.page_photos(results, CAPTIONS, picks, {"u|k"}), shown)

    def test_answers_are_kept_by_what_the_page_showed(self):
        def shown(story, **options):
            with (tempfile.TemporaryDirectory() as out,
                  mock.patch.object(judge.memories_data, "thumbnails", return_value={})):
                path, _count = judge.write_page([story], CAPTIONS, out, **options)
                with open(path, encoding="utf-8") as file:
                    page = file.read()
            (entry,) = json.loads(re.search(r"const STORIES = (.*);", page).group(1))
            self.assertEqual({entry["id"]}, set(re.findall(r'data-k="([^"]*)"', page)))  # every button saves under it
            self.assertEqual(entry["key"], "u|k")
            self.assertIn("({key: s.key, id: s.id,", page)  # the export names the story and what was shown
            return entry["id"]

        first = shown(row())
        self.assertEqual(shown(row()), first)  # built again unchanged: the answers come back
        self.assertNotEqual(shown(row(title="另一个标题")), first)
        with mock.patch.object(judge, "order", return_value=judge.order("u|k")[::-1]):  # 甲 is another version
            self.assertNotEqual(shown(row()), first)
        self.assertNotEqual(shown(row(), truth_only=True), first)

    def test_spread_shuffles_with_a_seed_and_any_first_part_holds_every_kind(self):
        rows = [{**row(f"{kind}{i:02d}"), "kind": kind}
                for kind, count in (("event", 33), ("on_this_day", 33), ("trip", 24)) for i in range(count)]
        page = judge.spread(rows, "v3")
        self.assertEqual(page, judge.spread(rows[::-1], "v3"))
        self.assertNotEqual(page, judge.spread(rows, "other"))
        self.assertEqual({r["key"] for r in page}, {r["key"] for r in rows})
        # The user may stop after 60: the first 60 hold each kind in proportion.
        first = [r["kind"] for r in page[:60]]
        for kind, share in (("event", 22), ("on_this_day", 22), ("trip", 16)):
            self.assertAlmostEqual(first.count(kind), share, delta=1)
        events = [r["key"] for r in page if r["kind"] == "event"]
        self.assertNotEqual(events, sorted(events))


class ScoreTest(unittest.TestCase):
    def test_score_maps_labels_back_to_versions(self):
        judged = []
        for key in ("k1", "k2"):
            order = judge.order(f"u|{key}")
            label = dict(zip(order, "甲乙", strict=True))
            judged.append({"key": f"u|{key}", "order": order, "answers": {
                "captions": {"p1": "right", "p2": "wrong"},
                "truth": {label["template"]: "false", label["captioned"]: "true"},
                "best": label["captioned"]}})
        result = judge.score([row("k1"), row("k2", source="template")], judged)
        self.assertEqual(result["captions"],
                         {"right": 2, "judged": 4, "lower": judge.wilson_lower(2, 4), "passes": False})
        # A story that fell back to the template counts apart.
        self.assertEqual({name: (v["true"], v["judged"]) for name, v in result["truth"].items()},
                         {"template:template": (0, 2), "captioned:model": (1, 1), "captioned:template": (1, 1)})
        self.assertEqual(result["best"], {"captioned": 2})

    def test_score_counts_why_the_untrue_were_untrue(self):
        judged = [{"key": f"u|k{i}", "order": ["captioned"], "answers": answers} for i, answers in enumerate((
            {"truth": {"甲": "false"}, "why": {"甲": ["relation", "time"]}, "notes": {"甲": " 第二句 "}},
            {"truth": {"甲": "false"}, "why": {"甲": ["relation"]}},
            {"truth": {"甲": "false"}},  # judged before the page asked
            {"truth": {"甲": "true"}, "why": {"甲": ["place"]}},  # back to 属实: its old reason is not counted
            None))]  # not judged
        result = judge.score([row(f"k{i}") for i in range(5)], judged)
        self.assertEqual(result["truth"],
                         {"captioned:model": {"true": 1, "judged": 4, "lower": judge.wilson_lower(1, 4)}})
        self.assertEqual(result["why"], {"captioned:model": {"relation": 2, "time": 1, "unexplained": 1}})
        self.assertEqual(result["notes"], {"captioned:model": [{"key": "u|k0", "note": "第二句"}]})

    def test_answers_given_before_the_story_was_written_again_do_not_count(self):
        before, now = row(source="template", key_photos=KEYS), row(title="重写的标题", key_photos=KEYS)

        def export(story, value, order=("captioned", "template")):
            return {"key": "u|k", "order": list(order), "answers": {"truth": {"甲": value}},
                    "id": judge.answer_id(story, list(order), KEYS, len(order) == 1)}

        old, new = export(before, "true"), export(now, "false")
        without = [{k: v for k, v in source.items() if k != key} for source, key in ((new, "id"), (now, "key_photos"))]
        for name, story, exports, truth, stale, unverified in (
                ("unchanged", before, ([old],), {"captioned:template": 1}, [], 0),
                ("written again since", now, ([old],), {}, ["u|k"], 0),
                ("a page of the model's version alone", now, ([export(now, "true", ["captioned"])],),
                 {"captioned:model": 1}, [], 0),
                ("judged again since", now, ([old], [new]), {"captioned:model": 0}, [], 0),
                ("an old recheck replaces nothing", now, ([new], [old]), {"captioned:model": 0}, [], 0),
                ("an export from before ids", now, ([without[0]],), {"captioned:model": 0}, [], 1),
                ("results from before key_photos", without[1], ([new],), {"captioned:model": 0}, [], 1)):
            with self.subTest(name):
                result = judge.score([story], *exports)
                self.assertEqual(({version: v["true"] for version, v in result["truth"].items()}, result["stale"],
                                  result["unverified"]),
                                 (truth, stale, unverified))


if __name__ == "__main__":
    unittest.main()
