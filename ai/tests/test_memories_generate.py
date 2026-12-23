"""Stage 5's driver on synthetic stories, with a fake model."""

import csv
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

from eval import memories_generate as gen


def row(key, when, city=None, place=None, library="u1"):
    return {"library": library, "taken_at": when, "place_name": city, "place": place}


def context():
    table = {f"camroll:u1/{i}": row(f"camroll:u1/{i}", f"2020-05-{1 + i // 2:02d} 1{i % 10}:00:00", "白鹭", 1)
             for i in range(30)}
    table["camroll:u1/90"] = row("camroll:u1/90", "2021-07-01 09:00:00", "大理", 2)
    table["camroll:u1/91"] = row("camroll:u1/91", "2021-07-02 10:00:00", "大理", 2)
    trips = {("u1", "trip:2021-07-01"): {"key": "trip:2021-07-01", "start": "2021-07-01 09:00:00",
                                         "end": "2021-07-03 18:00:00", "days": 3,
                                         "destinations": [{"place": 2, "name": "大理", "days": 2}]}}
    return gen.Context(table, trips, gen.home_names(table))


class FakeClient:
    def __init__(self, answers):
        self.answers = list(answers)
        self.prompts = []

    def chat(self, prompt, _tokens, _schema=None):
        self.prompts.append(prompt)
        return self.answers.pop(0)

    def caption(self, _jpeg, prompt=None):
        self.prompts.append(prompt)
        return "两个人站在湖边" if prompt == gen.memories_titles.CAPTION_PROMPT_VISIBLE else "两个人在湖边散步"


def plan(title, subtitle="", line="", photos=("p1",)):
    return json.dumps({"title": title, "subtitle": subtitle,
                       "segments": [{"photos": list(photos), "line": line, "weight": 5}]}, ensure_ascii=False)


class GenerateTest(unittest.TestCase):
    def test_sample_takes_the_same_stories_per_kind(self):
        stories = [{"kind": k, "user": "u1", "key": f"{k}:{i}"} for k in ("event", "trip") for i in range(10)]
        first = gen.sample(stories, 3)
        self.assertEqual([s["kind"] for s in first], ["event"] * 3 + ["trip"] * 3)
        self.assertEqual(first, gen.sample(list(reversed(stories)), 3))

    def test_sample_leaves_out_judged_stories_and_fills_from_other_kinds(self):
        stories = [{"kind": "event", "user": "u1", "key": f"event:{i}"} for i in range(10)]
        stories += [{"kind": "trip", "user": "u1", "key": f"trip:{i}"} for i in range(2)]
        judged = {f"u1|{s['key']}" for s in gen.sample(stories, 3)}
        fresh = gen.sample(stories, 3, frozenset(judged))
        self.assertFalse(judged & {f"u1|{s['key']}" for s in fresh})
        # No trip is left: event fills all six places.
        self.assertEqual([s["kind"] for s in fresh], ["event"] * 6)
        self.assertEqual(len(gen.sample(stories, 4)), 8)  # two trips, six events

    def test_a_resumed_run_keeps_finished_stories_but_not_unreachable_ones(self):
        stories = [{"user": "u1", "key": f"event:{i}", "kind": "event"} for i in range(4)]
        ids = {("u1", s["key"]): f"id{i}" for i, s in enumerate(stories)}
        ok = {"source": "model", "rejected": []}
        down = {"source": "template", "rejected": [["模型不可用：timed out"]]}
        rejected = {"source": "template", "rejected": [["出现了卡片之外的国家“梵蒂冈”"]] * 2}
        no_caption = {"source": "template", "rejected": [["图片描述失败：p2"]], "caption_failed": ["p2"]}
        rows = [{"user": "u1", "key": "event:2", "input_id": "id2", "captioned": ok},
                {"user": "u1", "key": "event:0", "input_id": "id0", "captioned": down},
                {"user": "u1", "key": "event:3", "input_id": "id3", "captioned": rejected},
                {"user": "u1", "key": "event:1", "input_id": "id1", "captioned": no_caption},
                {"user": "u1", "key": "event:9", "input_id": "id9", "captioned": ok}]
        unchecked = {"user": "u1", "key": "event:2", "input_id": "id2", "captioned": {**ok, "look_failed": ["p1"]}}
        self.assertEqual(gen.finished(ids, [unchecked]), [])
        kept = gen.finished(ids, rows)
        self.assertEqual([r["key"] for r in kept], ["event:2", "event:3"])  # a real fall-back stays; event:9 is not sampled
        self.assertEqual([r["key"] for r in gen.in_order(stories, [*kept, {"user": "u1", "key": "event:1"}])],
                         ["event:1", "event:2", "event:3"])
        # Other inputs under the same key, or a row from before input_id: written again.
        self.assertEqual(gen.finished({**ids, ("u1", "event:2"): "other"}, rows[:1]), [])
        self.assertEqual(gen.finished(ids, [{k: v for k, v in rows[0].items() if k != "input_id"}]), [])

    def test_the_input_id_follows_the_picked_photos_and_the_versions(self):
        ctx = context()
        story = {"kind": "event", "key": "event:2020-05-01T10:00", "user": "u1", "day": "2021-05-01",
                 "picks": [f"camroll:u1/{i}" for i in range(3)], "cover": "camroll:u1/1"}
        same = gen.input_id(dict(story), ctx)
        self.assertEqual(gen.input_id(story, ctx), same)
        # Stage 4 picked three other photos under the same story key (before: the old row was kept).
        other = {**story, "picks": [f"camroll:u1/{i}" for i in range(3, 6)], "cover": "camroll:u1/3"}
        self.assertNotEqual(gen.input_id(other, ctx), same)
        self.assertNotEqual(gen.input_id({**story, "cover": "camroll:u1/2"}, ctx), same)  # key photo order
        self.assertNotEqual(gen.input_id(story, ctx, ("structured",)), same)
        self.assertNotEqual(gen.input_id(story, ctx, check=True), same)
        before = ctx.table["camroll:u1/1"]
        ctx.table["camroll:u1/1"] = {**before, "place_name": "青石"}  # the card changed
        self.assertNotEqual(gen.input_id(story, ctx), same)
        for field, value in (("utc_offset", 480.0), ("lat", -33.9), ("lon", 151.2)):  # not on the card, but G4 reads them
            with self.subTest(field=field):
                ctx.table["camroll:u1/1"] = {**before, field: value}
                self.assertNotEqual(gen.input_id(story, ctx), same)

    def test_a_key_photo_without_a_caption_sends_the_captioned_version_to_the_template(self):
        ctx = context()
        story = {"kind": "event", "key": "event:2020-05-01T10:00", "user": "u1", "day": "2021-05-01",
                 "picks": [f"camroll:u1/{i}" for i in range(3)], "cover": "camroll:u1/1"}

        class Blind(FakeClient):
            def caption(self, _jpeg, prompt=None):
                raise OSError("vision down")

        client = Blind([plan("湖边的长椅")])  # one answer: structured only
        captions = gen.Captions(os.path.join(tempfile.mkdtemp(), "c.json"), client)
        with mock.patch.object(gen, "thumbnail", return_value=b""):
            (result,) = gen.generate([story], ctx, client, captions)
        self.assertEqual(result["structured"]["source"], "model")
        written = result["captioned"]
        self.assertEqual((written["source"], written["caption_failed"]), ("template", ["p1", "p2", "p3"]))
        self.assertEqual(written["title"], result["template_title"])
        self.assertEqual(written["rejected"], [["图片描述失败：p1、p2、p3"]])
        self.assertEqual(len(client.prompts), 1)  # no model call for the captioned version
        summary = gen.summary([result], captions)
        self.assertEqual((summary["captioned"]["template"], summary["captioned"]["caption_failed"]), (1, 1))
        self.assertEqual(summary["captions"]["failed"], 3)
        # Left for --resume to ask again.
        self.assertEqual(gen.finished({("u1", story["key"]): result["input_id"]}, [result]), [])
        self.assertEqual(result["input_id"], gen.input_id(story, ctx))

    def test_the_summary_counts_the_stories_not_looked_at(self):
        written = {"source": "model", "rejected": [], "seconds": 1.0}
        results = [{"kind": "event", "captioned": {**written, "look_failed": ["p1"]}}, {"kind": "event", "captioned": written}]
        captions = gen.Captions(os.path.join(tempfile.mkdtemp(), "c.json"), None)
        self.assertEqual(gen.summary(results, captions, ("captioned",))["captioned"]["look_failed"], 1)

    def test_problem_kinds_drop_the_quoted_words(self):
        self.assertEqual(gen.problem_kind("出现了卡片之外的国家“波兰”"), "出现了卡片之外的国家")
        self.assertEqual(gen.problem_kind("“五地”和卡片对不上：卡片上目的地是 3 个"), "和卡片对不上")
        self.assertEqual(gen.problem_kind("模型不可用：timed out"), "模型不可用")

    def test_key_order_puts_the_cover_first(self):
        story = {"picks": ["a", "b", "c", "d"], "cover": "c"}
        self.assertEqual(gen.key_order(story, 3), ["c", "a", "b"])
        self.assertEqual(gen.key_order({"picks": ["a"], "cover": None}, 3), ["a"])

    def test_facts_take_trip_bounds_and_home_cities(self):
        ctx = context()
        self.assertEqual(ctx.homes["u1"][2020 * 12 + 4], frozenset({"白鹭"}))
        trip = {"kind": "trip", "key": "trip:2021-07-01", "user": "u1", "day": "2022-07-01",
                "picks": ["camroll:u1/90", "camroll:u1/91"], "cover": "camroll:u1/90"}
        facts = gen.facts_for(trip, ctx)
        self.assertEqual((facts.start, facts.end.date(), facts.days), (datetime(2021, 7, 1, 9), date(2021, 7, 3), 3))
        self.assertEqual(facts.destinations, ["大理"])
        self.assertEqual((facts.cities, facts.located), ([("大理", 2)], 2))

    def test_a_trip_to_a_main_destination_seen_before_carries_its_visit(self):
        ctx = context()
        self.assertEqual(gen.facts_for({"kind": "trip", "key": "trip:2021-07-01", "user": "u1", "day": "2022-07-01",
                                        "picks": ["camroll:u1/90"], "cover": "camroll:u1/90"}, ctx).visit, None)
        for start in ("2018-12-25 09:00:00", "2019-01-07 09:00:00"):
            ctx.trips[("u1", f"trip:{start[:10]}")] = {"key": f"trip:{start[:10]}", "start": start, "end": start,
                                                       "days": 2, "destinations": [{"place": 2, "name": "大理"}]}
        ctx.trips[("u2", "trip:2015-01-01")] = {"key": "trip:2015-01-01", "start": "2015-01-01 09:00:00",
                                                "end": "2015-01-02 09:00:00", "destinations": [{"name": "大理"}]}
        facts = gen.facts_for({"kind": "trip", "key": "trip:2021-07-01", "user": "u1", "day": "2022-07-01",
                               "picks": ["camroll:u1/90"], "cover": "camroll:u1/90"}, ctx)
        # The third of this library's trips to 大理; another library's trip does not count.
        self.assertEqual((facts.visit, facts.previous_visit), (3, datetime(2019, 1, 7, 9)))

    def test_a_main_destination_without_a_chinese_name_lists_none(self):
        ctx = context()
        ctx.trips[("u1", "trip:2021-07-01")]["destinations"] = [
            {"place": 9, "name": "Haad Rin", "days": 3}, {"place": 2, "name": "曼诺", "days": 1},
            {"place": 3, "name": "西安", "days": 1}]
        story = {"kind": "trip", "key": "trip:2021-07-01", "user": "u1", "day": "2022-07-01",
                 "picks": ["camroll:u1/90"], "cover": "camroll:u1/90"}
        facts = gen.facts_for(story, ctx)
        self.assertEqual((facts.destinations, facts.destination_days, facts.visit), ([], [], None))
        ctx.trips[("u1", "trip:2021-07-01")]["destinations"][0].update(name="帕岸岛", level="place")
        facts = gen.facts_for(story, ctx)
        self.assertEqual((facts.destinations, facts.destination_days, facts.main_level),
                         (["帕岸岛", "曼诺", "西安"], [3, 1, 1], "place"))

    def test_photobench_photos_are_read_from_the_extracted_originals(self):
        import tempfile
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "photobench", "raw", "album1"))
        with open(os.path.join(base, "photobench", "raw", "album1", "IMG 1.JPG"), "wb") as file:
            file.write(b"jpeg bytes")
        self.assertEqual(gen.photo_bytes("photobench:album1/IMG 1.JPG", base), b"jpeg bytes")

    def test_team_library_photos_are_read_from_the_copy(self):
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "teamlib", "P3", "旅行"))
        with open(os.path.join(base, "teamlib", "P3", "旅行", "IMG 2.JPG"), "wb") as file:
            file.write(b"team bytes")
        self.assertEqual(gen.photo_bytes("teamlib:P3/旅行/IMG 2.JPG", base), b"team bytes")

    def test_trip_countries_by_days(self):
        table = {"camroll:u1/1": {"country": "NA", "taken_at": "2007-03-10 10:00:00"},
                 "camroll:u1/2": {"country": "NA", "taken_at": "2007-03-11 10:00:00"},
                 "camroll:u1/3": {"country": "ZA", "taken_at": "2007-03-02 10:00:00"},
                 "camroll:u1/4": {"country": "XX", "taken_at": "2007-03-03 10:00:00"}}
        ctx = gen.Context(table, {}, {})
        self.assertEqual(gen.trip_countries({"photos": list(table)}, ctx), ["纳米比亚", "南非"])

    def test_trip_countries_come_from_the_trips_own_countries_when_it_has_them(self):
        # Photos say 3 days in ZA and 1 in NA; R5's countries, with its places corrected,
        # say NA for 3 days, then a code the card has no name for, then ZA.
        table = {f"camroll:u1/{i}": {"country": code, "taken_at": f"2007-03-0{day} 10:00:00"}
                 for i, (code, day) in enumerate([("ZA", 1), ("ZA", 2), ("ZA", 3), ("NA", 4)])}
        trip = {"photos": list(table), "destinations": [{"name": "温得和克", "days": 3, "country": "NA"}],
                "countries": [{"country": "NA", "days": 3}, {"country": "XX", "days": 2}, {"country": "ZA", "days": 1}]}
        ctx = gen.Context(table, {}, {})
        self.assertEqual(gen.trip_countries(trip, ctx), ["纳米比亚", "南非"])
        # An older trips file without the field still counts the photos.
        del trip["countries"]
        self.assertEqual(gen.trip_countries(trip, ctx), ["南非", "纳米比亚"])

    def test_a_caption_that_failed_is_asked_for_again(self):
        directory = tempfile.mkdtemp()
        captions = gen.Captions(os.path.join(directory, "c.json"), FakeClient([]))
        captions.cache = {"camroll:u1/1": {"caption": None, "seconds": 5.0},
                          "camroll:u1/2": {"caption": "旧描述", "seconds": 1.0},
                          "camroll:u1/3": {"caption": "", "seconds": 1.0}}
        old = gen.thumbnail
        gen.thumbnail = lambda _key: b"jpeg"
        try:
            self.assertEqual(captions.get("camroll:u1/1"), "两个人在湖边散步")
            self.assertEqual(captions.get("camroll:u1/2"), "旧描述")
            self.assertEqual(captions.get("camroll:u1/3"), "两个人在湖边散步")
        finally:
            gen.thumbnail = old

    def test_a_caption_that_guesses_is_asked_again_with_the_visible_prompt(self):
        directory = tempfile.mkdtemp()
        client = FakeClient([])
        captions = gen.Captions(os.path.join(directory, "c.json"), client)
        captions.cache = {"camroll:u1/1": {"caption": "傍晚桥上，有人扶着栏杆远眺", "seconds": 1.0},
                          "camroll:u1/2": {"caption": "工作人员在停机坪旁作业", "seconds": 1.0}}
        old = gen.thumbnail
        gen.thumbnail = lambda _key: b"jpeg"
        try:
            self.assertEqual(captions.get("camroll:u1/1"), "两个人站在湖边")
            self.assertEqual(captions.cache["camroll:u1/1"]["first"], "傍晚桥上，有人扶着栏杆远眺")
            self.assertEqual(captions.get("camroll:u1/1"), "两个人站在湖边")  # asked once only
            self.assertEqual(captions.get("camroll:u1/2"), "工作人员在停机坪旁作业")
            self.assertEqual(client.prompts, [gen.memories_titles.CAPTION_PROMPT_VISIBLE])
        finally:
            gen.thumbnail = old

    def test_both_versions_are_written_and_checked(self):
        ctx = context()
        story = {"kind": "event", "key": "event:2020-05-01T10:00", "user": "u1", "day": "2021-05-01",
                 "picks": [f"camroll:u1/{i}" for i in range(3)], "cover": "camroll:u1/1"}
        # structured: passes at once; captioned: a made-up place first, then a good one.
        client = FakeClient([plan("湖边的长椅"), plan("青石一日"), plan("湖边散步")])
        directory = tempfile.mkdtemp()
        captions = gen.Captions(os.path.join(directory, "c.json"), client)
        ctx.place_names.add("青石")
        captions.cache = {f"camroll:u1/{i}": {"caption": "两个人在湖边散步", "seconds": 1.0} for i in range(3)}
        (result,) = gen.generate([story], ctx, client, captions)
        self.assertEqual((result["structured"]["title"], result["structured"]["source"]), ("湖边的长椅", "model"))
        self.assertEqual(result["captioned"]["title"], "湖边散步")
        self.assertEqual(len(result["captioned"]["rejected"]), 1)
        self.assertIn("两个人在湖边散步", result["captioned"]["card"])
        self.assertNotIn("两个人在湖边散步", result["structured"]["card"])
        summary = gen.summary([result], captions)
        self.assertEqual((summary["structured"]["first_pass"], summary["captioned"]["after_retry"]), (1, 1))
        out = os.path.join(directory, "pairs.csv")
        gen.pair_sheet([result], out, "captioned", "structured")
        with open(out, encoding="utf-8", newline="") as file:
            (sheet_row,) = list(csv.DictReader(file))
        self.assertEqual({sheet_row["A"], sheet_row["B"]}, {"湖边散步（）", "湖边的长椅（）"})
        self.assertEqual(list(sheet_row), ["story", "A", "B"])  # nothing says which is which
        with open(gen.memories_titles.key_path(out), encoding="utf-8", newline="") as file:
            (key_row,) = list(csv.DictReader(file))
        first = "captioned" if sheet_row["A"] == "湖边散步（）" else "structured"
        self.assertEqual(key_row, {"story": sheet_row["story"], "order": f"{first}-first"})

    def test_a_pair_sheet_scores_for_the_version_with_captions(self):
        directory = tempfile.mkdtemp()
        rows = [{"user": "u", "key": f"k{i}", "captioned": {"title": f"描述{i}", "subtitle": ""},
                 "structured": {"title": f"结构{i}", "subtitle": ""}} for i in range(20)]
        sheet = os.path.join(directory, "pairs.csv")
        gen.pair_sheet(rows, sheet, "captioned", "structured")
        with open(sheet, encoding="utf-8", newline="") as file:
            sides = {row["story"]: "A" if row["A"].startswith("描述") else "B" for row in csv.DictReader(file)}
        self.assertEqual(set(sides.values()), {"A", "B"})
        judged = os.path.join(directory, "judged.csv")
        for wins, choose in ((20, lambda side: side), (0, lambda side: "B" if side == "A" else "A")):
            with open(judged, "w", encoding="utf-8", newline="") as file:
                file.write("story,prefer\n" + "".join(f"{story},{choose(side)}\n" for story, side in sides.items()))
            score = gen.memories_titles.blind_score(sheet, judged)
            self.assertEqual((score["version"], score["against"], score["wins"], score["judged"]),
                             ("captioned", "structured", wins, 20))



class SheetsTest(unittest.TestCase):
    def test_only_the_generated_variants_are_exported(self):
        rows = [{"user": "u", "key": "k", "structured": {"title": "甲"}}]
        with mock.patch.object(gen.memories_titles, "blind_sheet") as blind, mock.patch.object(gen, "pair_sheet") as pair:
            gen.write_sheets(rows, "out", ("structured",))
        self.assertEqual(blind.call_args.args[0][0]["title"], "甲")
        pair.assert_not_called()
        both = [{**rows[0], "captioned": {"title": "乙"}}]
        with mock.patch.object(gen.memories_titles, "blind_sheet") as blind, mock.patch.object(gen, "pair_sheet") as pair:
            gen.write_sheets(both, "out", ("structured", "captioned"))
        self.assertEqual(blind.call_args.args[0][0]["title"], "乙")
        pair.assert_called_once()

if __name__ == "__main__":
    unittest.main()
