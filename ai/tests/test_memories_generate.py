"""Stage 5's driver on synthetic stories, with a fake model."""

import contextlib
import io
import json
import os
import tempfile
import unittest
from datetime import datetime
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_generate as gen

DALI = {"place": 2, "name": "大理", "days": 2}


def context():
    """A library at home in 白鹭 (May 2020) with a trip to 大理 in July 2021."""
    table = {f"camroll:u1/{i}": {"library": "u1", "taken_at": f"2020-05-{1 + i // 2:02d} 1{i % 10}:00:00",
                                 "place_name": "白鹭", "place": 1}
             for i in range(30)}
    for i, day in ((90, "2021-07-01 09:00:00"), (91, "2021-07-02 10:00:00")):
        table[f"camroll:u1/{i}"] = {"library": "u1", "taken_at": day, "place_name": "大理", "place": 2}
    trip = {"key": "trip:2021-07-01", "start": "2021-07-01 09:00:00", "end": "2021-07-03 18:00:00", "days": 3,
            "destinations": [DALI]}
    return gen.Context(table, {("u1", trip["key"]): trip}, gen.home_names(table))


def event(first=0):
    return {"kind": "event", "key": "event:2020-05-01T10:00", "user": "u1", "day": "2021-05-01",
            "picks": [f"camroll:u1/{i}" for i in range(first, first + 3)], "cover": f"camroll:u1/{first + 1}"}


TRIP = {"kind": "trip", "key": "trip:2021-07-01", "user": "u1", "day": "2022-07-01",
        "picks": ["camroll:u1/90", "camroll:u1/91"], "cover": "camroll:u1/90"}


class FakeClient:
    """Answers titles in turn; the captions it gives are "seen", or an error."""

    def __init__(self, *answers, seen="两个人在湖边散步"):
        self.answers, self.seen, self.prompts = list(answers), seen, []

    def chat(self, prompt, _tokens, _schema=None):
        self.prompts.append(prompt)
        segments = [{"photos": ["p1"], "line": "", "weight": 5}]
        return json.dumps({"title": self.answers.pop(0), "subtitle": "", "segments": segments}, ensure_ascii=False)

    def caption(self, _jpeg, prompt=None):
        if isinstance(self.seen, Exception):
            raise self.seen
        self.prompts.append(prompt)
        return "两个人站在湖边" if prompt == gen.memories_titles.CAPTION_PROMPT_VISIBLE else self.seen


class SampleTest(unittest.TestCase):
    def test_a_sample_repeats_leaves_out_judged_stories_and_fills_from_other_kinds(self):
        def stories(**counts):
            return [{"kind": kind, "user": "u1", "key": f"{kind}:{i}"} for kind, count in counts.items()
                    for i in range(count)]

        def kinds(sampled):
            return [s["kind"] for s in sampled]

        first = gen.sample(stories(event=10, trip=2), 2)
        self.assertEqual(kinds(first), ["event"] * 2 + ["trip"] * 2)
        self.assertEqual(gen.sample(stories(event=10, trip=2)[::-1], 2), first)
        fresh = gen.sample(stories(event=10, trip=2), 2, {f"u1|{s['key']}" for s in first})
        self.assertEqual(kinds(fresh), ["event"] * 4)  # no trip is left: event fills all four places
        self.assertFalse([s for s in fresh if s in first])
        self.assertEqual(len(gen.sample(stories(event=3, trip=2), 4)), 5)  # all there are


class ResumeTest(unittest.TestCase):
    def test_a_resumed_run_keeps_finished_stories_but_not_unreachable_ones(self):
        ok = {"source": "model", "rejected": []}
        ids = {("u1", f"event:{i}"): f"id{i}" for i in range(4)}

        def row(number, written, **changes):
            return {"user": "u1", "key": f"event:{number}", "input_id": f"id{number}", "captioned": written, **changes}

        for name, written, changes, kept in (
                ("written by the model", ok, {}, True),
                ("a real fall-back", {"source": "template", "rejected": [["出现了卡片之外的国家“梵蒂冈”"]] * 2}, {}, True),
                ("the model was down", {"source": "template", "rejected": [["模型不可用：timed out"]]}, {}, False),
                ("a photo without a description",
                 {"source": "template", "rejected": [["图片描述失败：p2"]], "caption_failed": ["p2"]}, {}, False),
                ("a photo not looked at again", {**ok, "look_failed": ["p1"]}, {}, False),
                ("other inputs under the same key", ok, {"input_id": "other"}, False),
                ("a row from before input_id", ok, {"input_id": None}, False),
                ("a story not in this sample", ok, {"key": "event:9"}, False)):
            with self.subTest(name):
                self.assertEqual(len(gen.finished(ids, [row(2, written, **changes)])), int(kept))
        stories = [{"user": "u1", "key": f"event:{i}"} for i in range(4)]
        self.assertEqual([r["key"] for r in gen.in_order(stories, [row(2, ok), row(3, ok), row(1, ok)])],
                         ["event:1", "event:2", "event:3"])

    def test_the_input_id_follows_everything_a_story_is_written_from(self):
        ctx = context()
        same = gen.input_id(event(), ctx)
        self.assertEqual(gen.input_id(event(), context()), same)
        # Stage 4 picked three other photos under the same story key (before: the old row was kept).
        self.assertNotEqual(gen.input_id(event(first=3), ctx), same)
        self.assertNotEqual(gen.input_id({**event(), "cover": "camroll:u1/2"}, ctx), same)  # key photo order
        self.assertNotEqual(gen.input_id(event(), ctx, check=True), same)
        before = ctx.table["camroll:u1/1"]
        # The place is on the card; the others are not, but G4 reads them.
        for field, value in (("place_name", "青石"), ("utc_offset", 480.0), ("lat", -33.9), ("lon", 151.2)):
            with self.subTest(field=field):
                ctx.table["camroll:u1/1"] = {**before, field: value}
                self.assertNotEqual(gen.input_id(event(), ctx), same)


class FactsTest(unittest.TestCase):
    def test_a_trip_s_facts_are_its_own_bounds_destinations_and_visit(self):
        ctx = context()
        self.assertEqual(ctx.homes["u1"][2020 * 12 + 4], frozenset({"白鹭"}))
        facts = gen.facts_for(TRIP, ctx)
        self.assertEqual((facts.start, facts.end, facts.days), (datetime(2021, 7, 1, 9), datetime(2021, 7, 3, 18), 3))
        self.assertEqual((facts.destinations, facts.destination_days, facts.cities, facts.located),
                         (["大理"], [2], [("大理", 2)], 2))
        self.assertEqual((facts.visit, facts.previous_visit), (None, None))
        # The third of this library's trips to 大理; another library's trip does not count, nor a later one.
        for user, day in (("u1", "2018-12-25"), ("u1", "2019-01-07"), ("u2", "2015-01-01"), ("u1", "2022-01-01")):
            ctx.trips[(user, f"trip:{day}")] = {"key": f"trip:{day}", "start": f"{day} 09:00:00",
                                                "destinations": [DALI]}
        facts = gen.facts_for(TRIP, ctx)
        self.assertEqual((facts.visit, facts.previous_visit), (3, datetime(2019, 1, 7, 9)))

    def test_a_main_destination_without_a_chinese_name_lists_none(self):
        ctx = context()
        places = [{"name": "Haad Rin", "days": 3}, {"name": "曼诺", "days": 1}, {"name": "西安", "days": 1}]
        ctx.trips[("u1", TRIP["key"])]["destinations"] = places
        facts = gen.facts_for(TRIP, ctx)
        self.assertEqual((facts.destinations, facts.destination_days, facts.visit), ([], [], None))
        places[0].update(name="帕岸岛", level="place")
        facts = gen.facts_for(TRIP, ctx)
        self.assertEqual((facts.destinations, facts.destination_days, facts.main_level),
                         (["帕岸岛", "曼诺", "西安"], [3, 1, 1], "place"))

    def test_a_trip_s_countries_are_its_own_or_else_its_photos_by_days(self):
        table = {f"camroll:u1/{day}": {"country": code, "taken_at": f"2007-03-0{day} 10:00:00"}
                 for day, code in enumerate(("ZA", "ZA", "ZA", "NA", "XX"), start=1)}
        ctx = gen.Context(table, {}, {})
        self.assertEqual(gen.trip_countries({"photos": list(table)}, ctx), ["南非", "纳米比亚"])  # an older trips file
        # R5's own, its places corrected; XX is a code the card has no name for.
        countries = [{"country": "NA", "days": 3}, {"country": "XX", "days": 2}, {"country": "ZA", "days": 1}]
        self.assertEqual(gen.trip_countries({"photos": list(table), "countries": countries}, ctx), ["纳米比亚", "南非"])


class WriteTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "captions.json")
        patch = mock.patch.object(gen, "thumbnail", return_value=b"jpeg")
        patch.start()
        self.addCleanup(patch.stop)

    def generate(self, ctx, client):
        captions = gen.Captions(self.path, client)
        with contextlib.redirect_stdout(io.StringIO()):
            (result,) = gen.generate([event()], ctx, client, captions)
        return result, gen.summary([result], captions)

    def test_a_caption_is_asked_again_when_it_failed_and_once_when_it_guesses(self):
        cached = {"camroll:u1/failed": None, "camroll:u1/empty": "", "camroll:u1/good": "工作人员在停机坪旁作业",
                  "camroll:u1/guess": "傍晚桥上，有人扶着栏杆远眺"}
        with open(self.path, "w", encoding="utf-8") as file:
            json.dump({key: {"caption": text, "seconds": 1.0} for key, text in cached.items()}, file)
        client = FakeClient()
        for _ in range(2):  # the second run reads what the first one saved
            captions = gen.Captions(self.path, client)
            self.assertEqual([captions.get(key) for key in cached],
                             ["两个人在湖边散步", "两个人在湖边散步", "工作人员在停机坪旁作业", "两个人站在湖边"])
        self.assertEqual(captions.cache["camroll:u1/guess"]["first"], "傍晚桥上，有人扶着栏杆远眺")
        self.assertEqual(client.prompts, [None, None, gen.memories_titles.CAPTION_PROMPT_VISIBLE])

    def test_a_rejected_answer_is_asked_for_once_more(self):
        ctx = context()
        ctx.place_names.add("青石")
        result, summary = self.generate(ctx, FakeClient("青石一日", "湖边散步"))  # a made-up place first, then a good title
        written = result["captioned"]
        self.assertEqual((written["title"], written["source"], len(written["rejected"])), ("湖边散步", "model", 1))
        self.assertIn("两个人在湖边散步", written["card"])
        self.assertEqual({k: summary["captioned"][k] for k in ("first_pass", "after_retry", "template")},
                         {"first_pass": 0, "after_retry": 1, "template": 0})
        self.assertEqual({k: result[k] for k in ("key", "kind", "user", "day", "picks")},
                         {k: event()[k] for k in ("key", "kind", "user", "day", "picks")})
        self.assertEqual((result["key_photos"], result["input_id"]),
                         (["camroll:u1/1", "camroll:u1/0", "camroll:u1/2"], gen.input_id(event(), ctx)))

    def test_a_key_photo_without_a_caption_sends_the_story_to_the_template(self):
        client = FakeClient(seen=OSError("vision down"))
        result, summary = self.generate(context(), client)
        written = result["captioned"]
        self.assertEqual((written["source"], written["title"], written["caption_failed"], written["rejected"]),
                         ("template", result["template_title"], ["p1", "p2", "p3"], [["图片描述失败：p1、p2、p3"]]))
        self.assertEqual(client.prompts, [])  # no title is asked for
        self.assertEqual((summary["captioned"]["template"], summary["captioned"]["caption_failed"],
                          summary["captions"]["failed"]), (1, 1, 3))

    def test_the_summary_counts_stories_not_looked_at_and_problems_by_kind(self):
        rejected = [["出现了卡片之外的国家“波兰”", "“五地”和卡片对不上：卡片上目的地是 3 个"], ["出现了卡片之外的国家“捷克”"]]
        results = [{"kind": "event",
                    "captioned": {"source": "model", "rejected": [], "seconds": 1.0, "look_failed": ["p1"]}},
                   {"kind": "event", "captioned": {"source": "template", "rejected": rejected, "seconds": 1.0}}]
        counts = gen.summary(results, gen.Captions(self.path, None))["captioned"]
        self.assertEqual((counts["first_pass"], counts["template"], counts["look_failed"]), (1, 1, 1))
        self.assertEqual(counts["problems"], {"出现了卡片之外的国家": 2, "和卡片对不上": 1})


if __name__ == "__main__":
    unittest.main()
