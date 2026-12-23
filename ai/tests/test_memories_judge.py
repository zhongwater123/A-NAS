"""Stage 5's judging page: blind order and the scores read back."""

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


def row(key, captioned_source="model"):
    card = "类型：event\n- p1；5 月 3 日上午；孩子放风筝\n- p2；5 月 3 日上午；草地野餐"
    return {"key": key, "user": "u", "kind": "event", "template_title": "模板", "template_subtitle": "",
            "captioned": {"title": "加描述", "subtitle": "", "segments": [], "source": captioned_source, "card": card},
            "structured": {"title": "不加描述", "subtitle": "", "segments": [], "source": "model", "card": ""}}


class JudgeTest(unittest.TestCase):
    def test_order_is_a_fixed_permutation(self):
        for key in ("a", "b", "c"):
            self.assertEqual(sorted(judge.order(key)), sorted(judge.VERSIONS))
            self.assertEqual(judge.order(key), judge.order(key))

    def test_key_photos_read_from_the_card(self):
        self.assertEqual(judge.key_photos(row("k")), [("p1", "5 月 3 日上午；孩子放风筝"), ("p2", "5 月 3 日上午；草地野餐")])

    def test_card_facts_are_what_the_model_was_told_besides_the_photos(self):
        trip = row("trip:2021-05-02")
        trip["captioned"]["card"] = ("类型：trip\n日期：2021 年 5 月 2 日 到 2021 年 5 月 5 日\n目的地：大理 3 天、雪川 1 天，共 4 天\n"
                                     "到访：第 2 次到大理（上一次：2020 年 10 月）\n- p1；大理；洱海边\n参考标题（至少要比它好）：大理之旅")
        self.assertEqual(judge.card_facts(trip), ["类型：trip", "日期：2021 年 5 月 2 日 到 2021 年 5 月 5 日",
                                                  "目的地：大理 3 天、雪川 1 天，共 4 天", "到访：第 2 次到大理（上一次：2020 年 10 月）"])

    def test_key_photos_come_from_the_captions_not_from_stage_4(self):
        captions = {"camroll:u/1": {"caption": "孩子放风筝"}, "camroll:u/2": {"caption": "草地野餐"},
                    "camroll:other/9": {"caption": "草地野餐"}}  # another library's photo with the same words
        self.assertEqual(judge.recover_key_photos(row("k"), captions), ["camroll:u/1", "camroll:u/2"])
        stored = {**row("k"), "key_photos": ["camroll:u/2", "camroll:u/1"]}  # stored, but in the wrong order
        with self.assertRaises(ValueError):
            judge.recover_key_photos(stored, captions)
        with self.assertRaises(ValueError):
            judge.recover_key_photos(row("k"), {"camroll:u/1": {"caption": "孩子放风筝"}})

    def test_cached_captions_match_the_masked_card(self):
        masked = row("k")
        masked["captioned"]["card"] = "类型：event\n- p1；5 月 3 日上午；一人坐在房间的电脑前\n- p2；5 月 3 日上午；草地野餐"
        captions = {"camroll:u/1": {"caption": "一人坐在会议室的电脑前"}, "camroll:u/2": {"caption": "草地野餐"}}
        self.assertEqual(judge.recover_key_photos(masked, captions), ["camroll:u/1", "camroll:u/2"])
        stored = {**masked, "key_photos": ["camroll:u/1", "camroll:u/2"]}
        self.assertEqual(judge.recover_key_photos(stored, captions), ["camroll:u/1", "camroll:u/2"])

    def test_the_blocked_check_sees_recovered_photos(self):
        captions = {"camroll:u/1": {"caption": "孩子放风筝"}, "camroll:u/2": {"caption": "草地野餐"}}
        legacy = row("k")  # no key_photos: the page recovers them from the captions
        self.assertEqual(judge.page_photos([legacy], captions), {"camroll:u/1", "camroll:u/2"})
        self.assertEqual(judge.page_photos([legacy], captions, {"u|k": ["camroll:u/9"]}),
                         {"camroll:u/1", "camroll:u/2", "camroll:u/9"})

    def test_a_page_of_some_stories_does_not_need_the_others(self):
        captions = {"camroll:u/1": {"caption": "孩子放风筝"}, "camroll:u/2": {"caption": "草地野餐"}}
        lost = row("lost")  # from before key_photos was stored, and its captions are in no cache
        lost["captioned"]["card"] = "类型：event\n- p1；5 月 3 日上午；没有缓存的描述"
        results, picks = [row("k"), lost], {"u|k": ["camroll:u/3"], "u|lost": ["camroll:u/4"]}
        with tempfile.TemporaryDirectory() as out, \
                mock.patch.object(judge, "thumbnails", side_effect=lambda keys, _size: dict.fromkeys(keys, "data:,")) as thumbnails:
            _path, count = judge.write_page(results, captions, out, only={"u|k"}, picks=picks)
            with self.assertRaises(ValueError):
                judge.write_page(results, captions, out, picks=picks)
        self.assertEqual(count, 1)
        self.assertEqual([call.args[0] for call in thumbnails.call_args_list], [{"camroll:u/1", "camroll:u/2"}, {"camroll:u/3"}])
        self.assertEqual(judge.page_photos(results, captions, picks, {"u|k"}), {"camroll:u/1", "camroll:u/2", "camroll:u/3"})

    def test_score_maps_labels_back_to_versions(self):
        results = [row("k1"), row("k2", captioned_source="template")]
        judged = []
        for r in results:
            order = judge.order(f"u|{r['key']}")
            truth = {label: ("false" if version == "structured" else "true") for label, version in zip("甲乙丙", order, strict=False)}
            best = "甲乙丙"[order.index("captioned")]
            judged.append({"key": f"u|{r['key']}", "order": order,
                           "answers": {"captions": {"p1": "right", "p2": "wrong"}, "truth": truth, "best": best}})
        result = judge.score(results, judged)
        self.assertEqual((result["captions"]["right"], result["captions"]["judged"]), (2, 4))
        self.assertFalse(result["captions"]["passes"])
        self.assertEqual(result["truth"]["structured:model"], {"true": 0, "judged": 2, "lower": 0.0})
        self.assertEqual(result["truth"]["captioned:model"]["judged"], 1)
        self.assertEqual(result["truth"]["captioned:template"]["judged"], 1)  # fell back: judged apart
        self.assertEqual(result["best"], {"captioned": 2})

    def test_spread_shuffles_with_a_seed_and_any_first_part_holds_every_kind(self):
        rows = [{**row(f"{kind}{i}"), "kind": kind} for kind, count in (("event", 33), ("on_this_day", 33), ("trip", 24))
                for i in range(count)]
        page = judge.spread(rows, "v3")
        self.assertEqual(page, judge.spread(list(reversed(rows)), "v3"))
        self.assertNotEqual(page, judge.spread(rows, "other"))
        self.assertEqual(sorted(r["key"] for r in page), sorted(r["key"] for r in rows))
        # The user may stop after 60: the first 60 hold each kind in proportion (22, 22, 16).
        first = [r["kind"] for r in page[:60]]
        for kind, share in (("event", 22), ("on_this_day", 22), ("trip", 16)):
            self.assertLessEqual(abs(first.count(kind) - share), 1)
        # Within a kind the order is shuffled, not the input's.
        events = [r["key"] for r in page if r["kind"] == "event"]
        self.assertNotEqual(events, sorted(events))

    def test_why_untrue_is_asked_with_every_reason_and_a_note(self):
        block = judge.why_block("u|k1", "甲")
        self.assertIn('data-k="u|k1" data-i="甲" hidden', block)  # shown by the page's script once 有不实
        for code, text in judge.REASONS:
            self.assertIn(f'data-g="why" data-i="甲" data-v="{code}">{text}</button>', block)
        self.assertIn("<input", block)
        self.assertEqual(len({code for code, _ in judge.REASONS}), len(judge.REASONS))

    def test_score_counts_why_the_untrue_were_untrue(self):
        results = [{k: v for k, v in row(f"k{i}").items() if k != "structured"} for i in range(4)]
        judged = [{"key": "u|k0", "order": ["captioned"],
                   "answers": {"truth": {"甲": "false"}, "why": {"甲": ["relation", "time"]}, "notes": {"甲": " 第二句 "}}},
                  {"key": "u|k1", "order": ["captioned"], "answers": {"truth": {"甲": "false"}, "why": {"甲": ["relation"]}}},
                  {"key": "u|k2", "order": ["captioned"], "answers": {"truth": {"甲": "false"}}},  # judged before the page asked
                  {"key": "u|k3", "order": ["captioned"],  # back to 属实: its old reason is not counted
                   "answers": {"truth": {"甲": "true"}, "why": {"甲": ["place"]}}}]
        result = judge.score(results, judged)
        self.assertEqual(result["truth"]["captioned:model"]["judged"], 4)
        self.assertEqual(result["why"], {"captioned:model": {"relation": 2, "time": 1, "unexplained": 1}})
        self.assertEqual(result["notes"], {"captioned:model": [{"key": "u|k0", "note": "第二句"}]})

    def test_a_run_of_the_structured_version_alone_opens_on_the_page(self):
        # memories_generate --variants structured: rows hold no captioned version (KeyError before).
        card = "类型：event\n照片：共 8 张\n- p1；5 月 3 日上午；白鹭\n- p2；5 月 3 日上午；白鹭"
        alone = {"key": "k", "user": "u", "kind": "event", "template_title": "模板", "template_subtitle": "",
                 "key_photos": ["camroll:u/1", "camroll:u/2"],
                 "structured": {"title": "不加描述", "subtitle": "", "segments": [], "source": "model", "card": card}}
        captions = {"camroll:u/1": {"caption": "孩子放风筝"}}  # captions of another run: not on this card
        self.assertEqual(judge.recover_key_photos(alone, captions), ["camroll:u/1", "camroll:u/2"])
        self.assertEqual(judge.photo_count(alone), 8)
        self.assertEqual(judge.card_facts(alone), ["类型：event", "照片：共 8 张"])
        with tempfile.TemporaryDirectory() as out, mock.patch.object(judge, "thumbnails", return_value={}):
            for truth_only in (True, False):
                path, count = judge.write_page([alone], captions, out, truth_only=truth_only)
                self.assertEqual(count, 1)
                with open(path, encoding="utf-8") as file:
                    page = file.read()
                self.assertIn("不加描述", page)
        self.assertEqual(judge.score([alone], [{"key": "u|k", "order": ["structured"], "answers": {"truth": {"甲": "true"}}}])
                         ["truth"], {"structured:model": {"true": 1, "judged": 1, "lower": judge.wilson_lower(1, 1)}})

    def test_a_photo_whose_caption_failed_is_not_held_to_a_later_one(self):
        # p2's caption failed in this story's run; another story's run described the photo since.
        failed = {**row("k", "template"), "key_photos": ["camroll:u/1", "camroll:u/2"]}
        failed["captioned"]["card"] = "类型：event\n- p1；5 月 3 日上午；孩子放风筝\n- p2；5 月 3 日上午"
        failed["captioned"]["caption_failed"] = ["p2"]
        captions = {"camroll:u/1": {"caption": "孩子放风筝"}, "camroll:u/2": {"caption": "草地野餐"}}
        self.assertEqual(judge.recover_key_photos(failed, captions), ["camroll:u/1", "camroll:u/2"])
        captions["camroll:u/1"] = {"caption": "湖边散步"}  # p1 had one: it is still checked
        with self.assertRaises(ValueError):
            judge.recover_key_photos(failed, captions)

    def test_answers_are_kept_by_what_the_page_showed(self):
        captions = {"camroll:u/1": {"caption": "孩子放风筝"}, "camroll:u/2": {"caption": "草地野餐"}}

        def shown(story, **options):
            with tempfile.TemporaryDirectory() as out, mock.patch.object(judge, "thumbnails", return_value={}):
                path, _count = judge.write_page([story], captions, out, **options)
                with open(path, encoding="utf-8") as file:
                    page = file.read()
            (entry,) = json.loads(re.search(r"const STORIES = (.*);", page).group(1))
            self.assertEqual({entry["id"]}, set(re.findall(r'data-k="([^"]*)"', page)))  # every button saves under it
            self.assertEqual(entry["key"], "u|k")  # the export still names the story
            return entry["id"]

        first = shown(row("k"))
        self.assertEqual(shown(row("k")), first)  # built again unchanged: the answers come back
        retitled = row("k")
        retitled["structured"]["title"] = "另一个标题"
        self.assertNotEqual(shown(retitled), first)
        with mock.patch.object(judge, "order", return_value=judge.order("u|k")[::-1]):  # 甲 is another version
            self.assertNotEqual(shown(row("k")), first)
        self.assertNotEqual(shown(row("k"), truth_only=True), first)

    def test_a_page_of_one_version_scores(self):
        results = [{k: v for k, v in row("k1").items() if k != "structured"}]
        judged = [{"key": "u|k1", "order": ["captioned"], "answers": {"truth": {"甲": "false"}}},
                  {"key": "u|k1", "order": ["captioned"], "answers": None}]
        self.assertEqual(judge.score(results, judged)["truth"], {"captioned:model": {"true": 0, "judged": 1, "lower": 0.0}})


if __name__ == "__main__":
    unittest.main()
